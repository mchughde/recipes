'use strict';
// Keeps the recipes the same on every device, through one file in a private GitHub repo.
// Adapted from Book Collection's sync. Each device keeps its own full copy (so the app works
// offline); a sync fetches the shared file, merges it with this device's copy recipe by recipe
// (the newer edit wins), and saves the result back if anything changed.

const SYNC_KEY      = 'recipes_sync_v1';       // { owner, repo, token } — this device only
const LAST_SYNC_KEY = 'recipes_last_sync_v1';
const DATA_FILE     = 'recipes.json';

function syncRecall(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function syncStore(key, value) {
  if (value === undefined || value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(value));
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
}

// ── The shared file and the merge ──────────────────────────────────────────

// This device's recipes in the shared file's shape.
function localData() {
  const recipes = {};
  for (const r of state.recipes) recipes[r.id] = r;
  const photos = getCatPhotos(), times = getCatPhotoTimes();
  const catPhotos = {};
  for (const id of Object.keys(photos)) catPhotos[id] = { url: photos[id], at: times[id] || 0 };
  return { version: 1, recipes, deleted: getDeleted(), catPhotos };
}

function editTime(r) { return r.updatedAt || r.createdAt || 0; }

// A stable text form, so two copies with the same content compare equal.
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}

// Newer edit wins. On an exact tie, both devices pick the same copy, so they settle.
function newer(a, b, timeOf) {
  if (!a) return b;
  if (!b) return a;
  const ta = timeOf(a), tb = timeOf(b);
  if (ta !== tb) return ta > tb ? a : b;
  return canon(a) >= canon(b) ? a : b;
}

function mergeData(here, there) {
  const out = { version: 1, recipes: {}, deleted: {}, catPhotos: {} };
  for (const id of new Set([...Object.keys(here.deleted || {}), ...Object.keys(there.deleted || {})])) {
    out.deleted[id] = Math.max((here.deleted || {})[id] || 0, (there.deleted || {})[id] || 0);
  }
  for (const id of new Set([...Object.keys(here.recipes || {}), ...Object.keys(there.recipes || {})])) {
    const r = newer((here.recipes || {})[id], (there.recipes || {})[id], editTime);
    // A recipe stays only if it was edited after it was deleted (e.g. brought back from a backup).
    if (!(out.deleted[id] && out.deleted[id] >= editTime(r))) out.recipes[id] = r;
  }
  for (const id of new Set([...Object.keys(here.catPhotos || {}), ...Object.keys(there.catPhotos || {})])) {
    out.catPhotos[id] = newer((here.catPhotos || {})[id], (there.catPhotos || {})[id], p => p.at || 0);
  }
  return out;
}

// The sample recipe a new device starts with must not spread to a collection that doesn't have it.
function dropUntouchedSeeds(here, there) {
  if (typeof SEED_RECIPES === 'undefined') return;
  for (const seed of SEED_RECIPES) {
    const mine = here.recipes[seed.id];
    if (mine && !there.recipes[seed.id] && editTime(mine) === editTime(seed)) delete here.recipes[seed.id];
  }
}

// Puts merged data into this device's copy: newest recipes first, as the app shows them.
function applyData(data) {
  const order = new Map(state.recipes.map((r, i) => [r.id, i]));
  state.recipes = Object.values(data.recipes).sort((a, b) =>
    (b.createdAt || 0) - (a.createdAt || 0) || (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
  writeRecipes();
  setDeleted(data.deleted);
  const photos = {}, times = {};
  for (const [id, p] of Object.entries(data.catPhotos)) { photos[id] = p.url; times[id] = p.at; }
  setCatPhotos(photos, times);
}

// ── Talking to GitHub ──────────────────────────────────────────────────────

const Sync = {
  timer: null, busy: false, again: false, waiters: [],
  state: 'off', message: '', last: syncRecall(LAST_SYNC_KEY),

  cfg() { return syncRecall(SYNC_KEY); },
  setState(s, message = '') { this.state = s; this.message = message; renderSyncStatus(); },

  // Called after every change: sync a moment later, so several quick changes go up together.
  schedule(delay = 2500) {
    if (!this.cfg()) return;
    this.setState('pending');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), delay);
  },

  async api(path, opts = {}, cfg = this.cfg()) {
    return fetch(`https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}${path}`, {
      ...opts,
      cache: 'no-store',
      headers: {
        Authorization: 'Bearer ' + cfg.token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(opts.headers || {}),
      },
    });
  },

  async fail(res) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch {}
    const plain = {
      401: 'GitHub didn’t accept the access key. It may have expired: make a new one and paste it in Sync.',
      403: 'GitHub refused. The access key may not have “Contents: read and write” for this repo.',
      404: 'GitHub can’t find that repo with this access key. Check the repo name and that the key covers it.',
    }[res.status];
    return new Error(plain || `GitHub said ${res.status} ${detail}`.trim());
  },

  async pull() {
    const res = await this.api('/contents/' + DATA_FILE);
    if (res.status === 404) {
      // Either "no recipes file yet" or "can't see the repo". Tell them apart.
      const repo = await this.api('');
      if (!repo.ok) throw await this.fail(repo);
      return { data: null, sha: null };
    }
    if (!res.ok) throw await this.fail(res);
    const meta = await res.json();
    let text;
    if (meta.content) text = b64decode(meta.content);
    else {
      // Files over 1 MB (recipes with their own photos) come without content: ask for the raw file.
      const raw = await this.api('/contents/' + DATA_FILE, { headers: { Accept: 'application/vnd.github.raw+json' } });
      if (!raw.ok) throw await this.fail(raw);
      text = await raw.text();
    }
    const data = JSON.parse(text);
    return { data: { version: 1, recipes: {}, deleted: {}, catPhotos: {}, ...data }, sha: meta.sha };
  },

  // One sync at a time. A request made meanwhile waits, then one more pass runs.
  async run() {
    if (!this.cfg()) return;
    if (this.busy) { this.again = true; return new Promise(done => this.waiters.push(done)); }
    this.busy = true;
    clearTimeout(this.timer);
    do { this.again = false; await this.once(); } while (this.again);
    this.busy = false;
    this.waiters.splice(0).forEach(done => done());
  },

  async once() {
    if (!navigator.onLine) { this.setState('offline'); return; }
    this.setState('syncing');
    try {
      for (let attempt = 0; ; attempt++) {
        const { data, sha } = await this.pull();
        const here = localData();
        if (data) dropUntouchedSeeds(here, data);
        const merged = data ? mergeData(here, data) : here;
        if (canon(merged) !== canon(localData())) { applyData(merged); refreshAfterSync(); }
        if (data && canon(merged) === canon(data)) break; // GitHub already has everything
        const body = { message: 'Update from ' + deviceName(), content: b64encode(JSON.stringify(merged)) };
        if (sha) body.sha = sha;
        const res = await this.api('/contents/' + DATA_FILE, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        if (res.ok) break;
        // 409/422: another device saved in between. Fetch again and re-merge.
        if ((res.status === 409 || res.status === 422) && attempt < 3) { await new Promise(r => setTimeout(r, 800)); continue; }
        throw await this.fail(res);
      }
      this.last = Date.now();
      syncStore(LAST_SYNC_KEY, this.last);
      this.setState('ok');
    } catch (e) {
      this.setState(navigator.onLine ? 'error' : 'offline', e.message);
    }
  },
};

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Macintosh/.test(ua)) return 'Mac';
  return 'a device';
}

// Redraw with the merged recipes, unless that would wipe out something being typed.
let renderPending = false;
function refreshAfterSync() {
  if (state.view === 'recipe' && !getRecipe(state.currentRecipeId)) { goHome(); return; }
  const el = document.activeElement;
  if (state.view === 'add' || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) { renderPending = true; return; }
  renderView(state.view);
}
document.addEventListener('focusout', () => {
  if (!renderPending) return;
  setTimeout(() => {
    const el = document.activeElement;
    if (state.view === 'add' || (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    renderPending = false;
    renderView(state.view);
  }, 300);
});

function startSync() {
  renderSyncStatus();
  if (!Sync.cfg()) return;
  Sync.run();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') Sync.run(); });
  window.addEventListener('online', () => Sync.run());
  setInterval(() => { if (document.visibilityState === 'visible') Sync.run(); }, 5 * 60 * 1000);
}

// ── What she sees ──────────────────────────────────────────────────────────

function syncStatusText() {
  if (!Sync.cfg()) return { dot: '', text: 'Recipes are only on this device' };
  const time = Sync.last ? new Date(Sync.last).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' }) : '';
  return {
    ok:      { dot: 'ok',   text: 'Synced' + (time ? ' ' + time : '') },
    syncing: { dot: 'busy', text: 'Syncing…' },
    pending: { dot: 'busy', text: 'Saving…' },
    offline: { dot: '',     text: 'Offline. Will sync later' },
    error:   { dot: 'err',  text: 'Sync problem: tap for details' },
    off:     { dot: '',     text: 'Sync set up' },
  }[Sync.state];
}

function renderSyncStatus() {
  const el = document.getElementById('sync-status');
  if (!el) return;
  const { dot, text } = syncStatusText();
  el.innerHTML = `<span class="sync-dot ${dot}"></span>${escHtml(text)}`;
  const msg = document.getElementById('sync-message');
  if (msg) msg.textContent = Sync.state === 'error' ? Sync.message : '';
  const st = document.getElementById('sync-sheet-status');
  if (st) st.innerHTML = `<span class="sync-dot ${dot}"></span>${escHtml(text)}`;
}

function defaultRepo() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/);
  return m ? `${m[1]}/recipes-data` : '';
}

function showSyncSheet() {
  document.getElementById('sync-sheet')?.remove();
  const cfg = Sync.cfg();
  const el = document.createElement('div');
  el.id = 'sync-sheet';
  el.innerHTML = `
    <div class="cat-editor-backdrop"></div>
    <div class="cat-editor-sheet">
      <div class="cat-editor-handle"></div>
      <h3 class="cat-editor-title">Sync between devices</h3>
      <p class="sync-status-line" id="sync-sheet-status"></p>
      <p class="sync-error" id="sync-message"></p>
      ${cfg ? `
        <p class="sync-help">Your recipes are kept the same on every device set up here, through
          <b>${escHtml(cfg.owner)}/${escHtml(cfg.repo)}</b>. Changes go up a few seconds after you make them.</p>
        <button class="btn btn-primary btn-full" id="sync-now">Sync now</button>
        <button class="btn btn-secondary btn-full" id="sync-change" style="margin-top:10px">Change access key</button>
        <button class="btn btn-secondary btn-full" id="sync-off" style="margin-top:10px">Stop syncing on this device</button>
      ` : `
        <p class="sync-help">Set this up once on each device (iPhone, iPad, Mac). Your recipes on this
          device are added to the others: nothing is lost.</p>
      `}
      <div id="sync-form" ${cfg ? 'hidden' : ''}>
        <label class="form-label" for="sync-repo">Private GitHub repo</label>
        <input class="form-input" id="sync-repo" value="${escHtml(cfg ? cfg.owner + '/' + cfg.repo : defaultRepo())}"
               autocomplete="off" autocapitalize="off" spellcheck="false">
        <label class="form-label" for="sync-token" style="margin-top:12px">Access key</label>
        <input class="form-input" id="sync-token" type="password" placeholder="github_pat_…"
               autocomplete="off" autocapitalize="off" spellcheck="false">
        <button class="btn btn-primary btn-full" id="sync-save" style="margin-top:16px">Start syncing</button>
      </div>
      <button class="btn btn-secondary btn-full" id="sync-close" style="margin-top:10px">Close</button>
    </div>`;
  document.getElementById('app').appendChild(el);
  requestAnimationFrame(() => el.querySelector('.cat-editor-sheet').classList.add('open'));
  renderSyncStatus();

  const close = () => {
    el.querySelector('.cat-editor-sheet').classList.remove('open');
    setTimeout(() => el.remove(), 280);
  };
  el.querySelector('.cat-editor-backdrop').addEventListener('click', close);
  el.querySelector('#sync-close').addEventListener('click', close);
  el.querySelector('#sync-now')?.addEventListener('click', () => Sync.run());
  el.querySelector('#sync-change')?.addEventListener('click', () => { el.querySelector('#sync-form').hidden = false; });
  el.querySelector('#sync-off')?.addEventListener('click', () => {
    if (!confirm('Stop syncing on this device? Its recipes stay here; changes just won’t reach your other devices.')) return;
    syncStore(SYNC_KEY, null);
    Sync.setState('off');
    close();
    renderSyncStatus();
  });
  el.querySelector('#sync-save').addEventListener('click', async () => {
    const msg = el.querySelector('#sync-message');
    const [owner, repo, extra] = el.querySelector('#sync-repo').value.trim().split('/');
    const token = el.querySelector('#sync-token').value.trim();
    if (!owner || !repo || extra !== undefined) { msg.textContent = 'Type the repo as owner/name, e.g. ' + (defaultRepo() || 'me/recipes-data') + '.'; return; }
    if (!token) { msg.textContent = 'Paste the access key first.'; return; }
    const cfg = { owner, repo, token };
    msg.textContent = 'Checking…';
    try {
      const res = await Sync.api('', {}, cfg);
      if (!res.ok) throw await Sync.fail(res);
      const info = await res.json();
      // Never sync recipes into a public repo: anyone could read them, and the key would be exposed to no purpose.
      if (!info.private) throw new Error('That repo is public. Recipes only sync to a private repo.');
    } catch (e) {
      msg.textContent = e.message === 'Failed to fetch' ? 'Couldn’t reach GitHub. Check the internet connection.' : e.message;
      return;
    }
    const first = !Sync.cfg();
    syncStore(SYNC_KEY, cfg);
    msg.textContent = '';
    close();
    if (first) startSync(); else Sync.run();
    showToast('Sync set up ✓');
  });
}
