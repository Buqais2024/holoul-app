/* Holoul — starts the Firebase version in the page (only when firebase/config.js says so).
 *
 * Loads the Firebase SDK from Google's CDN, builds the backend (fbapi.js) and hands it to sync.js through
 * window.HoloulFBReady. It also adds the few things the Firebase version needs on screen:
 *   - "First-time setup" under the sign-in form, while the app has no supervisor yet
 *   - "Import from the old app" in Settings, for a supervisor
 *   - photos and voice notes kept in Firestore ("fbphoto:" / "fbvoice:" links) open in a viewer
 * New strings are English only (project convention).
 */
const SDK = '11.10.0';
const CDN = 'https://www.gstatic.com/firebasejs/' + SDK + '/';
const cfg = window.HOLOUL_FIREBASE;

if (cfg) start().catch(err => {
  console.error('Firebase did not start', err);
  if (window.__holoulFB) window.__holoulFB.reject(err);
});

async function start() {
  const [appSdk, authSdk, fsSdk] = await Promise.all([import(CDN + 'firebase-app.js'), import(CDN + 'firebase-auth.js'), import(CDN + 'firebase-firestore.js')]);
  const app = appSdk.initializeApp(cfg.config);
  const helper = appSdk.initializeApp(cfg.config, 'holoul-accounts');   // creates accounts without signing the supervisor out
  const auth = authSdk.getAuth(app);
  const creatorAuth = authSdk.initializeAuth(helper, { persistence: authSdk.inMemoryPersistence });
  let db;
  try {
    // the phone keeps a copy, so pages open and changes wait while offline
    db = fsSdk.initializeFirestore(app, { localCache: fsSdk.persistentLocalCache({ tabManager: fsSdk.persistentMultipleTabManager() }) });
  } catch (err) { db = fsSdk.getFirestore(app); }
  if (cfg.emulator) {
    const e = cfg.emulator, host = e.host || '127.0.0.1';
    authSdk.connectAuthEmulator(auth, 'http://' + host + ':' + (e.auth || 9099), { disableWarnings: true });
    authSdk.connectAuthEmulator(creatorAuth, 'http://' + host + ':' + (e.auth || 9099), { disableWarnings: true });
    fsSdk.connectFirestoreEmulator(db, host, e.firestore || 8080);
  }
  const fb = window.HoloulFB.create({ sdk: Object.assign({}, authSdk, fsSdk), db, auth, creatorAuth, shrink: window.HoloulFB.canvasShrink() });
  window.HoloulFBApi = fb;
  window.__holoulFB.resolve(fb);
  const ready = () => { mediaLinks(fb); firstSetup(fb); importer(fb); signOutHook(fb); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
}

const el = (tag, attrs, html) => { const x = document.createElement(tag); Object.assign(x, attrs || {}); if (html != null) x.innerHTML = html; return x; };
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- photos and voice notes kept in Firestore ---------- */
function mediaLinks(fb) {
  document.addEventListener('click', async ev => {
    const a = ev.target && ev.target.closest && ev.target.closest('a[href^="fbphoto:"], a[href^="fbvoice:"], [data-img^="fbphoto:"]');
    if (!a) return;
    ev.preventDefault(); ev.stopPropagation();
    const url = a.getAttribute('href') || a.getAttribute('data-img');
    const box = viewer();
    box.body.innerHTML = '<p style="margin:24px;text-align:center">Loading…</p>';
    const voice = url.indexOf('fbvoice:') === 0;
    const r = await fb.call({ action: voice ? 'voiceGet' : 'photoGet', url });
    if (!r || !r.ok) { box.body.innerHTML = '<p style="margin:24px;text-align:center">' + esc((r && r.error) || 'Not available offline') + '</p>'; return; }
    box.body.innerHTML = '';
    box.body.appendChild(voice ? el('audio', { controls: true, autoplay: true, src: r.data, style: 'width:100%' }) : el('img', { src: r.data, alt: '', style: 'max-width:100%;max-height:80vh;display:block;margin:auto' }));
  }, true);
}
function viewer() {
  let v = document.getElementById('fbViewer');
  if (!v) {
    v = el('div', { id: 'fbViewer', style: 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.75);display:flex;align-items:center;justify-content:center;padding:16px' });
    const card = el('div', { style: 'background:var(--panel,#fff);color:var(--text,#111);border-radius:14px;max-width:min(92vw,900px);width:100%;padding:12px;position:relative' });
    const close = el('button', { type: 'button', className: 'ghostbtn', textContent: 'Close', style: 'display:block;margin:0 0 10px auto' });
    const body = el('div', { id: 'fbViewerBody' });
    card.append(close, body); v.append(card); document.body.append(v);
    close.onclick = () => { v.remove(); };
    v.addEventListener('click', e => { if (e.target === v) v.remove(); });
  }
  return { body: v.querySelector('#fbViewerBody') };
}

/* ---------- first start: the first supervisor ---------- */
async function firstSetup(fb) {
  const form = document.getElementById('form');
  if (!form) return;
  const st = await fb.call({ action: 'setupStatus' }).catch(() => null);
  if (!st || !st.ok || !st.open) return;
  const card = el('form', { className: 'card top-accent', id: 'fbSetup', autocomplete: 'off' }, `
    <h3 style="margin:0 0 6px">First-time setup</h3>
    <p class="pendnote" style="margin:0 0 10px">This app has no supervisor yet. The person who does this becomes the supervisor; then it closes for good.</p>
    <label for="fbSetName">Full name</label><input class="field" id="fbSetName" required>
    <label for="fbSetUser">Username</label><input class="field" id="fbSetUser" autocapitalize="none" spellcheck="false" required>
    <label for="fbSetPin">PIN (4 to 8 digits)</label><input class="field" id="fbSetPin" type="password" inputmode="numeric" maxlength="8" required>
    <button class="primary" type="submit">Create the supervisor</button>
    <div class="msg" id="fbSetMsg"></div>`);
  card.style.marginTop = '14px';
  form.after(card);
  card.onsubmit = async e => {
    e.preventDefault();
    const msg = card.querySelector('#fbSetMsg');
    msg.textContent = 'Working…';
    const r = await fb.call({ action: 'setupFirst', setup: { name: card.querySelector('#fbSetName').value, username: card.querySelector('#fbSetUser').value, pin: card.querySelector('#fbSetPin').value } });
    if (!r || !r.ok) { msg.textContent = (r && r.error) || 'Something went wrong'; return; }
    await fb.call({ action: 'logout' });
    card.remove();
    const u = document.getElementById('username');
    if (u) u.value = r.user.username;
    const m = document.getElementById('msg');
    if (m) m.textContent = 'Setup done. Sign in with your new username and PIN.';
  };
}

/* ---------- supervisor: one-time import from the old app ---------- */
function importer(fb) {
  const modal = document.getElementById('settings'), anchor = document.getElementById('setAccount');
  if (!modal || !anchor) return;
  const box = el('div', { className: 'sgroup hidden', id: 'fbImport' }, `
    <label>Import from the old app</label>
    <div class="pendnote">In the old Apps Script project, run <b>exportForFirebase</b> (file export.gs), download the file it makes, then choose it here.
      People, equipment, spare parts, reading pages, checklists, limits and photos come over; anything already here is skipped.</div>
    <input type="file" id="fbImportFile" accept="application/json,.json" style="margin:8px 0">
    <button type="button" class="ghostbtn" id="fbImportGo">Import</button>
    <div class="sstate" id="fbImportState"></div>`);
  anchor.before(box);
  const show = async () => {
    const u = await fb.currentUser().catch(() => null);
    box.classList.toggle('hidden', !(u && u.manager));
  };
  new MutationObserver(show).observe(modal, { attributes: true, attributeFilter: ['aria-hidden', 'class'] });
  show();
  box.querySelector('#fbImportGo').onclick = async () => {
    const file = box.querySelector('#fbImportFile').files[0], state = box.querySelector('#fbImportState');
    if (!file) { state.textContent = 'Choose the export file first'; return; }
    let data;
    try { data = JSON.parse(await file.text()); } catch (err) { state.textContent = 'This is not a Holoul export file'; return; }
    state.textContent = 'Importing…';
    const r = await fb.call({ action: 'importBasics', data, progress: s => { state.textContent = 'Importing: ' + s; } });
    if (!r || !r.ok) { state.textContent = (r && r.error) || 'Import failed'; return; }
    const lines = ['Done.', 'People added: ' + r.users.added.length, 'Equipment: ' + r.equipment, 'Spare parts: ' + r.spares,
      'Reading pages: ' + r.pages + ' (' + r.readingDays + ' days)', 'Checklists: ' + r.checklists, 'Limits: ' + r.limits, 'Photos: ' + r.photos]
      .concat(r.users.skipped.map(s => 'Skipped: ' + s), (r.notes || []), r.photoErrors ? ['Photos not imported: ' + r.photoErrors] : []);
    state.innerHTML = lines.map(esc).join('<br>');
  };
}

/* ---------- signing out of the app also signs out of Firebase ---------- */
function signOutHook(fb) {
  const hs = window.HoloulSync;
  if (!hs || !hs.on) return;
  hs.on(msg => { if (msg && msg.type === 'session' && !msg.session) fb.call({ action: 'logout' }).catch(() => {}); });
}
