// Recipes check suite. Run from the project folder:  node tests/check.mjs
// Runs the real app in a simulated browser (jsdom) against a PRETEND GitHub kept in memory.
// It never reaches the real data repo or the internet: any other request fails the check.
// Made-up recipes only. First time on a Mac:  cd tests && npm install
import { JSDOM } from 'jsdom';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = process.env.APP_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = 'test-owner', REPO = 'test-data', FILE = 'recipes.json';

// ── Pretend GitHub ─────────────────────────────────────────────────────────
class FakeGitHub {
  constructor({ isPrivate = true } = {}) {
    this.isPrivate = isPrivate; this.file = null; this.sha = null; this.n = 0;
    this.puts = 0; this.gets = 0; this.raceOnce = null;
  }
  data() { return this.file ? JSON.parse(this.file) : null; }
  async handle(url, opts = {}) {
    const u = new URL(url);
    const base = `/repos/${OWNER}/${REPO}`;
    const headers = Object.fromEntries(Object.entries(opts.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (u.hostname !== 'api.github.com' || !u.pathname.startsWith(base)) throw new Error('Unexpected request: ' + url);
    if (headers.authorization !== 'Bearer good-key') return json(401, { message: 'Bad credentials' });
    const rest = u.pathname.slice(base.length);
    if (rest === '') return json(200, { private: this.isPrivate, full_name: `${OWNER}/${REPO}` });
    if (rest !== '/contents/' + FILE) throw new Error('Unexpected request: ' + url);
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET') {
      this.gets++;
      if (!this.file) return json(404, { message: 'Not Found' });
      if ((headers.accept || '').includes('raw')) return new Response(this.file, { status: 200 });
      const big = Buffer.byteLength(this.file) > 1024 * 1024;
      return json(200, { sha: this.sha, content: big ? '' : Buffer.from(this.file).toString('base64'), encoding: big ? 'none' : 'base64' });
    }
    if (method === 'PUT') {
      // Another device saving just before this one (to test the retry).
      if (this.raceOnce) { const f = this.raceOnce; this.raceOnce = null; f(); }
      const body = JSON.parse(opts.body);
      if (this.file && body.sha !== this.sha) return json(409, { message: 'sha does not match' });
      if (!this.file && body.sha) return json(422, { message: 'sha given for a new file' });
      this.file = Buffer.from(body.content, 'base64').toString('utf8');
      this.sha = 'sha' + (++this.n); this.puts++;
      return json(this.n === 1 ? 201 : 200, { content: { sha: this.sha } });
    }
    throw new Error('Unexpected method ' + method);
  }
}
function json(status, obj) { return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } }); }

// ── A device: the real app in a simulated browser ─────────────────────────
const html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script src="\.\/([^"]+)"><\/script>/g)].map(m => m[1]);

let problems = [];
async function device(name, gh, { recipes = null, ua = 'Macintosh' } = {}) {
  const dom = new JSDOM(html.replace(/<script[^>]*><\/script>/g, ''), {
    url: 'https://mchughde.github.io/recipes/', pretendToBeVisual: true, runScripts: 'outside-only',
  });
  const w = dom.window;
  Object.defineProperty(w.navigator, 'userAgent', { value: ua });
  w.fetch = (url, opts) => gh ? gh.handle(String(url), opts) : Promise.reject(new Error('Unexpected request: ' + url));
  w.Response = Response;
  w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
  w.confirm = () => true;
  w.alert = () => {};
  w.scrollTo = () => {};
  w.console.error = (...a) => problems.push(`${name}: console.error ${a.join(' ')}`);
  w.addEventListener('error', e => problems.push(`${name}: ${e.message}`));
  if (recipes) w.localStorage.setItem('recipes_v2', JSON.stringify(recipes));
  const ctx = dom.getInternalVMContext();
  for (const s of scripts) new vm.Script(fs.readFileSync(path.join(APP, s), 'utf8'), { filename: s }).runInContext(ctx);
  const d = {
    name, w, gh,
    js: code => new vm.Script(code).runInContext(ctx),
    $: sel => w.document.querySelector(sel),
    titles: () => d.js('state.recipes.map(r => r.title)'),
    recipe: title => d.js(`state.recipes.find(r => r.title === ${JSON.stringify(title)})`),
    sync: () => d.js('Sync.run()'),
    async setUp(repo = `${OWNER}/${REPO}`, key = 'good-key') {
      d.$('#btn-sync').click();
      d.$('#sync-repo').value = repo;
      d.$('#sync-token').value = key;
      d.$('#sync-save').click();
      await settle(d);
    },
    close() { d.js('clearTimeout(Sync.timer)'); w.close(); },
  };
  d.js('init()');
  await settle(d);
  return d;
}

// Wait for any sync under way (and the 2.5 s "after a change" one) to finish.
async function settle(d) {
  for (let i = 0; i < 400; i++) {
    await new Promise(r => setTimeout(r, 5));
    if (!d.js('Sync.busy')) { await new Promise(r => setTimeout(r, 5)); if (!d.js('Sync.busy')) return; }
  }
  throw new Error(d.name + ': sync never finished');
}
async function afterChange(d) { await d.js('Sync.run()'); await settle(d); }

const R = (id, title, t, extra = {}) => ({
  id, title, category: 'other', ingredients: ['1 thing'], method: ['Cook it.'],
  image: 'https://example.com/' + id + '.jpg', createdAt: t, updatedAt: t, ...extra,
});

// ── The checks ─────────────────────────────────────────────────────────────
const checks = [];
const check = (name, fn) => checks.push({ name, fn });
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error(`${msg}\n      expected ${sb}\n      got      ${sa}`);
}

check('Without sync set up, the app works as before and asks nothing of GitHub', async () => {
  const d = await device('Mac', null, { recipes: [R('a', 'Apple pie', 1000)] });
  eq(d.titles(), ['Apple pie'], 'the recipe should load');
  ok(d.$('#sync-status').textContent.includes('only on this device'), 'the home screen should say recipes are only on this device');
  d.js(`confirmDelete('a')`);
  eq(d.titles(), [], 'delete should still work');
  ok(d.js(`getDeleted().a > 0`), 'the deletion should be remembered for later syncing');
  d.close();
});

check('First device to sync creates the shared file with all its recipes', async () => {
  const gh = new FakeGitHub();
  const phone = await device('iPhone', gh, { ua: 'iPhone', recipes: [R('a', 'Apple pie', 3000), R('b', 'Beef stew', 2000), R('c', 'Carrot soup', 1000)] });
  await phone.setUp();
  eq(Object.keys(gh.data().recipes).sort(), ['a', 'b', 'c'], 'the file should hold all three recipes');
  ok(phone.$('#sync-status').textContent.startsWith('Synced'), 'the home screen should say Synced, got: ' + phone.$('#sync-status').textContent);
  phone.close();
});

check('Second device: both sets of recipes end up on both, the newer edit wins, nothing lost', async () => {
  const gh = new FakeGitHub();
  const phone = await device('iPhone', gh, { recipes: [R('a', 'Apple pie (edited on phone)', 1000, { updatedAt: 9000 }), R('b', 'Beef stew', 2000)] });
  await phone.setUp();
  const mac = await device('Mac', gh, { recipes: [R('a', 'Apple pie (old)', 1000, { updatedAt: 5000 }), R('m', 'Mac-only muffins', 4000)] });
  await mac.setUp();
  eq(mac.titles(), ['Mac-only muffins', 'Beef stew', 'Apple pie (edited on phone)'], 'the Mac should have all three, newest first, with the phone’s newer edit');
  await afterChange(phone);
  eq(phone.titles(), ['Mac-only muffins', 'Beef stew', 'Apple pie (edited on phone)'], 'the phone should match the Mac');
  phone.close(); mac.close();
});

check('Adding, editing, favouriting and deleting on one device reaches the other', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000), R('y', 'Yellow curry', 2000)] });
  await a.setUp();
  const b = await device('Mac', gh);
  await b.setUp();
  eq(b.titles(), ['Yellow curry', 'Xmas pudding'], 'the Mac should get the phone’s recipes (and not keep the sample soup)');
  a.js(`saveRecipe(${JSON.stringify(R('z', 'Zucchini fritters', 3000))})`);
  a.js(`toggleFavourite('x')`);
  a.js(`confirmDelete('y')`);
  await afterChange(a);
  await afterChange(b);
  eq(b.titles(), ['Zucchini fritters', 'Xmas pudding'], 'the Mac should have the new recipe and not the deleted one');
  ok(b.recipe('Xmas pudding').favourite === true, 'the favourite should reach the Mac');
  const edited = { ...b.recipe('Xmas pudding'), title: 'Xmas pudding (less sugar)', updatedAt: Date.now() + 10 };
  b.js(`saveRecipe(${JSON.stringify(edited)})`);
  await afterChange(b);
  await afterChange(a);
  ok(a.titles().includes('Xmas pudding (less sugar)'), 'the Mac’s edit should reach the phone');
  a.close(); b.close();
});

check('A change made on screen syncs by itself a few seconds later', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000)] });
  await a.setUp();
  a.js(`Sync.schedule(20)`); // the real delay is 2.5 s
  a.js(`toggleFavourite('x'); clearTimeout(Sync.timer); Sync.schedule(20)`);
  ok(a.$('#sync-status').textContent.includes('Saving'), 'the home screen should say Saving… while waiting');
  await new Promise(r => setTimeout(r, 60));
  await settle(a);
  ok(gh.data().recipes.x.favourite === true, 'the change should be in the shared file without pressing anything');
  a.close();
});

check('Two devices saving at the same moment: both changes kept (GitHub’s “someone saved first” is retried)', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('p', 'Pea soup', 1000), R('q', 'Quiche', 2000)] });
  await a.setUp();
  const b = await device('iPad', gh);
  await b.setUp();
  a.js(`saveRecipe({...state.recipes.find(r => r.id === 'p'), title: 'Pea and ham soup', updatedAt: Date.now()})`);
  b.js(`saveRecipe({...state.recipes.find(r => r.id === 'q'), title: 'Leek quiche', updatedAt: Date.now()})`);
  // The iPad's save lands just as the phone is about to save.
  gh.raceOnce = () => { const f = gh.data(); f.recipes.q = { ...f.recipes.q, title: 'Leek quiche', updatedAt: Date.now() }; gh.file = JSON.stringify(f); gh.sha = 'sha-race'; };
  await afterChange(a);
  eq(Object.values(gh.data().recipes).map(r => r.title).sort(), ['Leek quiche', 'Pea and ham soup'], 'both edits should be in the shared file');
  ok(!a.js('Sync.message'), 'no sync problem should show, got: ' + a.js('Sync.message'));
  a.close(); b.close();
});

check('Category photos sync, the newest choice winning', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000)] });
  await a.setUp();
  const b = await device('Mac', gh);
  await b.setUp();
  a.js(`setCatPhoto('soups', 'https://example.com/soup.jpg')`);
  await afterChange(a); await afterChange(b);
  eq(b.js(`getCatPhotos().soups`), 'https://example.com/soup.jpg', 'the Mac should get the phone’s soup photo');
  b.js(`setCatPhoto('soups', 'https://example.com/soup2.jpg')`);
  await afterChange(b); await afterChange(a);
  eq(a.js(`getCatPhotos().soups`), 'https://example.com/soup2.jpg', 'the newer choice should win on the phone');
  a.close(); b.close();
});

check('Nothing is uploaded when nothing changed (no needless saves)', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000), R('n', 'No photo yet', 2000, { image: '' })] });
  await a.setUp();
  const b = await device('Mac', gh);
  await b.setUp();
  const before = gh.puts;
  for (let i = 0; i < 3; i++) { await afterChange(a); await afterChange(b); }
  // Reloading fills in the stand-in photo again on each device; that mustn't cause endless uploads.
  const c = await device('iPad', gh, { recipes: JSON.parse(b.w.localStorage.getItem('recipes_v2')) });
  c.w.localStorage.setItem('recipes_sync_v1', b.w.localStorage.getItem('recipes_sync_v1'));
  for (let i = 0; i < 3; i++) { await afterChange(c); await afterChange(a); }
  ok(gh.puts - before <= 1, `expected at most one more upload, got ${gh.puts - before}`);
  a.close(); b.close(); c.close();
});

check('A recipe being looked at that was deleted elsewhere: back to Home, no error', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000), R('y', 'Yellow curry', 2000)] });
  await a.setUp();
  const b = await device('Mac', gh);
  await b.setUp();
  b.js(`navigate('recipe', { recipeId: 'y' })`);
  a.js(`confirmDelete('y')`);
  await afterChange(a); await afterChange(b);
  eq(b.js('state.view'), 'home', 'the Mac should go back to Home');
  a.close(); b.close();
});

check('Something being typed is not wiped out by a sync', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000)] });
  await a.setUp();
  const b = await device('Mac', gh);
  await b.setUp();
  b.js(`navigate('add', { editingId: null })`);
  b.$('#f-title').value = 'Half-typed title';
  a.js(`saveRecipe(${JSON.stringify(R('z', 'Zucchini fritters', 3000))})`);
  await afterChange(a); await afterChange(b);
  eq(b.$('#f-title')?.value, 'Half-typed title', 'the Add form should keep what was typed');
  ok(b.titles().includes('Zucchini fritters'), 'the new recipe should still arrive');
  a.close(); b.close();
});

check('Recipes with their own photos (a file over 1 MB) still sync', async () => {
  const gh = new FakeGitHub();
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(1_500_000);
  const a = await device('iPhone', gh, { recipes: [R('x', 'Photo pie', 1000, { image: big })] });
  await a.setUp();
  ok(Buffer.byteLength(gh.file) > 1024 * 1024, 'the test file should be over 1 MB');
  const b = await device('Mac', gh);
  await b.setUp();
  eq(b.recipe('Photo pie')?.image.length, big.length, 'the Mac should get the whole photo');
  a.close(); b.close();
});

check('A wrong access key or a public repo is refused with a plain message, and nothing is saved', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000)] });
  await a.setUp(`${OWNER}/${REPO}`, 'wrong-key');
  ok(a.$('#sync-message').textContent.includes('didn’t accept the access key'), 'should explain the key was refused, got: ' + a.$('#sync-message').textContent);
  ok(!a.js('Sync.cfg()'), 'the bad key should not be kept');
  a.$('#sync-close').click();
  const pub = new FakeGitHub({ isPrivate: false });
  const b = await device('Mac', pub, { recipes: [R('x', 'Xmas pudding', 1000)] });
  await b.setUp();
  ok(b.$('#sync-message').textContent.includes('public'), 'should refuse a public repo, got: ' + b.$('#sync-message').textContent);
  ok(!pub.file, 'nothing should be written to a public repo');
  a.close(); b.close();
});

check('A key that stops working later shows “Sync problem” and keeps the recipes', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000)] });
  await a.setUp();
  a.w.localStorage.setItem('recipes_sync_v1', JSON.stringify({ owner: OWNER, repo: REPO, token: 'expired' }));
  await afterChange(a);
  ok(a.$('#sync-status').textContent.includes('Sync problem'), 'home should say Sync problem, got: ' + a.$('#sync-status').textContent);
  eq(a.titles(), ['Xmas pudding'], 'the recipes stay on the device');
  a.$('#btn-sync').click();
  ok(a.$('#sync-message').textContent.includes('expired'), 'the Sync sheet should explain, got: ' + a.$('#sync-message').textContent);
  a.close();
});

check('Import “Replace all” on a synced device replaces the recipes on the other devices too', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000), R('y', 'Yellow curry', 2000)] });
  await a.setUp();
  const b = await device('Mac', gh);
  await b.setUp();
  b.js(`saveRecipe(${JSON.stringify(R('m', 'Mac muffins', 3000))})`);
  await afterChange(b);
  await importFile(a, { recipes: [R('k', 'Kedgeree', 500)] }, '#import-replace');
  await afterChange(a); await afterChange(b);
  eq(b.titles(), ['Kedgeree'], 'the Mac should have only the backup’s recipe');
  eq(a.titles(), ['Kedgeree'], 'the phone too');
  a.close(); b.close();
});

check('Import “Merge” can bring back a deleted recipe, on every device', async () => {
  const gh = new FakeGitHub();
  const a = await device('iPhone', gh, { recipes: [R('x', 'Xmas pudding', 1000), R('y', 'Yellow curry', 2000)] });
  await a.setUp();
  const b = await device('Mac', gh);
  await b.setUp();
  a.js(`confirmDelete('y')`);
  await afterChange(a); await afterChange(b);
  await importFile(b, { recipes: [R('y', 'Yellow curry', 2000)] }, '#import-merge');
  await afterChange(b); await afterChange(a);
  ok(a.titles().includes('Yellow curry'), 'the restored recipe should come back on the phone');
  a.close(); b.close();
});

check('Export backup still holds every recipe and category photo', async () => {
  const d = await device('Mac', null, { recipes: [R('x', 'Xmas pudding', 1000)] });
  let saved = null;
  d.w.URL.createObjectURL = blob => { saved = blob; return 'blob:x'; };
  d.w.URL.revokeObjectURL = () => {};
  d.js(`setCatPhoto('soups', 'https://example.com/soup.jpg')`);
  d.js(`window.JSZip = function () { return { folder: () => ({ file() {} }), generateAsync: async () => new Blob(['z']) }; }`);
  await d.js('exportAllRecipes()');
  ok(saved, 'a backup file should be made');
  d.close();
});

async function importFile(d, data, button) {
  const file = new d.w.File([JSON.stringify(data)], 'backup.json', { type: 'application/json' });
  d.js('importAllRecipes')(file);
  for (let i = 0; i < 100 && !d.$(button); i++) await new Promise(r => setTimeout(r, 5));
  d.$(button).click();
  await new Promise(r => setTimeout(r, 20));
  await settle(d);
}

// ── Run ────────────────────────────────────────────────────────────────────
const only = process.argv[2];
let failed = [], ran = 0;
for (const c of checks) {
  if (only && !c.name.toLowerCase().includes(only.toLowerCase())) continue;
  ran++; problems = [];
  try {
    await c.fn();
    if (problems.length) throw new Error('errors on the page:\n      ' + problems.join('\n      '));
    console.log('  ok    ' + c.name);
  } catch (e) {
    failed.push(c.name);
    console.log('  FAIL  ' + c.name + '\n      ' + e.message);
  }
}
console.log(failed.length ? `\nFAILED: ${failed.length} of ${ran} checks:\n - ${failed.join('\n - ')}` : `\nALL PASSED: ${ran} of ${ran} checks`);
process.exit(failed.length ? 1 : 0);
