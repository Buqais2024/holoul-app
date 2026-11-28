// Phase 6: the real app (index.html, dash.js, sync.js) in Chromium, switched to Firebase, against the emulators.
// The Firebase SDK is served from node_modules (the same files as on gstatic), the app from a small local server.
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { wipe, test, finish } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SDK = path.join(HERE, 'node_modules', 'firebase');
const PORT = 8791, BASE = 'http://127.0.0.1:' + PORT;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const CONFIG = { config: { apiKey: 'demo-key', projectId: 'demo-holoul', authDomain: 'demo-holoul.firebaseapp.com' },
                 emulator: { host: '127.0.0.1', firestore: 8080, auth: 9099 } };

/* ---------- the app, served from the repo ---------- */
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, BASE).pathname);
  if (p === '/') p = '/index.html';
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));
const browser = await chromium.launch();

async function phone(opts) {
  const ctx = await browser.newContext(Object.assign({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', locale: 'en-US' }, opts || {}));
  await ctx.addInitScript(cfg => { window.HOLOUL_FIREBASE = cfg; try { localStorage.setItem('lang', 'en'); } catch (e) {} }, CONFIG);
  await ctx.route('https://www.gstatic.com/firebasejs/**', route => {
    const file = path.join(SDK, path.basename(new URL(route.request().url()).pathname));
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    route.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(file) });
  });
  await ctx.route('https://script.google.com/**', route => { throw new Error('the Firebase version must never call Apps Script: ' + route.request().url()); });
  const pg = await ctx.newPage(), errors = [];
  pg.on('pageerror', e => errors.push(String(e)));
  pg.on('console', m => { if (m.type() === 'error' && !/favicon|PERMISSION_DENIED|Failed to load resource|WebChannelConnection|Could not reach Cloud Firestore/i.test(m.text())) errors.push('console: ' + m.text()); });
  return { ctx, pg, errors };
}
const api = (pg, body) => pg.evaluate(b => window.HoloulFBReady.then(fb => fb.call(b)), body);
/** The dashboard has its data (it shows "Updated …"). */
const dashLoaded = pg => pg.waitForFunction(() => /Updated/.test((document.getElementById('dash') || {}).innerText || ''), null, { timeout: 20000 });
async function signIn(pg, u, pin) {
  await pg.goto(BASE + '/');
  await pg.fill('#username', u); await pg.fill('#pin', pin); await pg.click('#btn');
}

let supPhone;
await test('first start: setup under the sign-in form, then the supervisor signs in to the dashboard', async () => {
  await wipe();
  const { ctx, pg, errors } = await phone({ viewport: { width: 1280, height: 900 } });
  await pg.goto(BASE + '/');
  await pg.waitForSelector('#fbSetup', { timeout: 15000 });
  await pg.fill('#fbSetName', 'Sam Super'); await pg.fill('#fbSetUser', 'sup'); await pg.fill('#fbSetPin', '1111');
  await pg.click('#fbSetup button[type=submit]');
  await pg.waitForFunction(() => /Setup done/.test(document.getElementById('msg').textContent), null, { timeout: 15000 });
  assert.strictEqual(await pg.inputValue('#username'), 'sup');
  assert.strictEqual(await pg.locator('#fbSetup').count(), 0);
  await pg.fill('#pin', '1111'); await pg.click('#btn');
  await pg.waitForSelector('#dash .dsh', { timeout: 20000 });
  // seed the rest through the same backend the page uses
  for (const e of [{ name: 'Tom Tech', username: 'tech1', pin: '2222', role: 'Mech-Technician' }, { name: 'Sid Skid', username: 'skid', pin: '3333', role: 'Skid loader Operator' }]) {
    assert((await api(pg, { action: 'employeeSave', employee: e })).ok);
  }
  assert((await api(pg, { action: 'equipmentSave', item: { name: 'Shredder', line: 'L1', no: 'SH-1', photo: PNG } })).ok, 'a real photo goes through the canvas shrink');
  assert((await api(pg, { action: 'pageSave', page: { page: 'Amp Rec', rows: [{ section: 'Shredder' }, { row: 4, id: 'C-1', desc: 'Main motor', ref: '40 A' }] } })).ok);
  assert.deepStrictEqual(errors, []);
  supPhone = { ctx, pg, errors };
});
await test('supervisor makes a work order on the dashboard form', async () => {
  const { pg, errors } = supPhone;
  await pg.reload(); await dashLoaded(pg);
  await pg.click('#dash .dhead [data-act=new]'); await pg.waitForSelector('#dForm');
  await pg.fill('#fTitle', 'Replace belt'); await pg.selectOption('#fWho', 'tech1');
  await pg.click('#fGo');
  let t = null;
  for (let i = 0; i < 40 && !t; i++) { t = ((await api(pg, { action: 'dashboard' })).tasks || []).find(x => x.title === 'Replace belt'); if (!t) await pg.waitForTimeout(250); }
  assert(t, 'the work order is in Firestore'); assert.deepStrictEqual([t.id, t.assignee, t.status], ['T-0001', 'tech1', 'Open']);
  assert.deepStrictEqual(errors, []);
});
await test('technician on a phone: sees the job, starts it, finishes it with a note', async () => {
  const { ctx, pg, errors } = await phone();
  await signIn(pg, 'tech1', '2222');
  await pg.waitForSelector('#taskBox:not(.hidden) [data-task="T-0001"]', { timeout: 20000 });
  await pg.click('[data-task="T-0001"]'); await pg.click('#taskStart');
  await pg.waitForSelector('#taskDoneOpen'); await pg.click('#taskDoneOpen'); await pg.waitForSelector('#taskNote');
  await pg.fill('#taskNote', 'New belt fitted'); await pg.click('#taskDoneOk');
  let t = null;
  for (let i = 0; i < 60 && !(t && t.status === 'Done'); i++) { t = (await api(supPhone.pg, { action: 'dashboard' })).tasks.find(x => x.id === 'T-0001'); if (t.status !== 'Done') await pg.waitForTimeout(250); }
  assert.deepStrictEqual([t.status, t.doneNote], ['Done', 'New belt fitted']);
  assert.deepStrictEqual(errors, []);
  await ctx.close();
});
await test('readings on a phone: saved online; offline they wait on the phone and arrive later', async () => {
  const { ctx, pg, errors } = await phone();
  await signIn(pg, 'tech1', '2222');
  await pg.waitForSelector('#tiles .tile[data-ft="readings"]', { timeout: 20000 });
  await pg.click('#tiles .tile[data-ft="readings"]'); await pg.waitForSelector('#xBody .tile');
  await pg.click('#xBody .tile >> nth=0'); await pg.waitForSelector('#rec:not(.hidden) .rin', { timeout: 15000 });
  await pg.fill('#rec .rin >> nth=0', '41'); await pg.press('#rec .rin >> nth=0', 'Tab');
  const value = async () => (await api(supPhone.pg, { action: 'getSheet', sheet: 'Amp Rec' })).rows.find(r => r.row === 4).value;
  for (let i = 0; i < 60 && (await value()) !== '41'; i++) await pg.waitForTimeout(250);
  assert.strictEqual(await value(), '41');
  await ctx.setOffline(true);
  await pg.fill('#rec .rin >> nth=0', '43'); await pg.press('#rec .rin >> nth=0', 'Tab');
  await pg.waitForTimeout(1500);
  const pending = await pg.evaluate(() => window.HoloulSync.kv.get('session').then(s => window.HoloulSync.stats(s.user.username)).then(x => x.pending));
  assert(pending >= 1, 'the reading waits in the outbox');
  assert.strictEqual(await value(), '41', 'not on the server yet');
  await ctx.setOffline(false);
  await pg.evaluate(() => window.HoloulSync.flush());
  for (let i = 0; i < 60 && (await value()) !== '43'; i++) await pg.waitForTimeout(250);
  assert.strictEqual(await value(), '43');
  assert.deepStrictEqual(errors, []);
  await ctx.close();
});
await test('a photo kept in Firestore opens in the viewer from the work order', async () => {
  const { ctx, pg, errors } = await phone();
  await signIn(pg, 'tech1', '2222');
  await pg.waitForSelector('#taskBox', { state: 'attached', timeout: 20000 });
  const sup = supPhone.pg;
  assert((await api(sup, { action: 'taskCreate', task: { title: 'Photo job', assignee: 'tech1' } })).ok);
  const up = await api(pg, { action: 'uploadPhoto', type: 'Tasks', unit: 'T-0002', kind: 'done', data: PNG });
  assert((await api(pg, { action: 'taskUpdate', id: 'T-0002', status: 'Done', photo: up.url })).ok);
  await ctx.close();
  await sup.reload(); await dashLoaded(sup);
  await sup.click('#dash [data-sec=tasks]'); await sup.waitForSelector('.tcard[data-tid="T-0002"]', { timeout: 15000 });
  await sup.click('.tcard[data-tid="T-0002"]');
  await sup.waitForSelector('a[href^="fbphoto:"]', { timeout: 15000 });
  await sup.click('a[href^="fbphoto:"]');
  await sup.waitForSelector('#fbViewer img', { timeout: 15000 });
  assert.match(await sup.getAttribute('#fbViewer img', 'src'), /^data:image\//);
  await sup.click('#fbViewer button');
  assert.deepStrictEqual(supPhone.errors, []);
  assert.deepStrictEqual(errors, []);
});
await test('settings: the supervisor sees "Import from the old app"; a technician does not', async () => {
  const sup = supPhone.pg;
  await sup.evaluate(() => document.getElementById('openSettings').click()); await sup.waitForSelector('#settings.open');
  await sup.waitForSelector('#fbImport:not(.hidden)', { timeout: 10000 });
  const exportFile = JSON.stringify({ format: 'holoul-export', version: 1, users: [{ id: 'U007', name: 'Eli Elec', username: 'tech2', pin: '2223', active: true, role: 'Elec-Technician', perms: {} }],
    equipment: [{ name: 'Conveyor', no: 'BC-16', line: 'L1', row: 3 }], spares: { electrical: [], mechanical: [] }, photos: [] });
  await sup.setInputFiles('#fbImportFile', { name: 'holoul-export.json', mimeType: 'application/json', buffer: Buffer.from(exportFile) });
  await sup.evaluate(() => document.getElementById('fbImportGo').click());
  await sup.waitForFunction(() => /Done\.|failed|not a Holoul/i.test(document.getElementById('fbImportState').textContent), null, { timeout: 25000 })
    .catch(async () => { throw new Error('import still says: ' + await sup.innerText('#fbImportState')); });
  assert.match(await sup.innerText('#fbImportState'), /People added: 1/);
});
await test('the imported person signs in with their old PIN and sees no import', async () => {
  const { ctx, pg } = await phone();
  await signIn(pg, 'tech2', '2223');                 // the imported person signs in with the old PIN
  await pg.waitForSelector('#openSettings', { timeout: 20000 });
  await pg.click('#openSettings'); await pg.waitForSelector('#settings.open');
  await pg.waitForTimeout(500);
  assert.strictEqual(await pg.locator('#fbImport.hidden').count(), 1);
  await ctx.close();
});
await test('the public fault form: a visitor without an account reports a fault by QR link', async () => {
  assert((await api(supPhone.pg, { action: 'settingsSave', settings: { publicForm: true } })).ok);
  const { ctx, pg, errors } = await phone();
  await pg.goto(BASE + '/#report=SH-1');
  await pg.waitForSelector('#pub:not(.hidden) #pubMach:not(.hidden)', { timeout: 20000 });
  assert.match(await pg.innerText('#pubMach'), /Shredder/);
  await pg.fill('#pubTitleIn', 'Loud noise from the gearbox'); await pg.fill('#pubNameIn', 'Driver Ali');
  await pg.click('#pubGo');
  await pg.waitForSelector('#pubDone:not(.hidden)', { timeout: 20000 });
  const r = (await api(supPhone.pg, { action: 'requestList' })).requests.find(x => x.by === '(public)');
  assert.deepStrictEqual([r.title, r.name, r.assetNo], ['Loud noise from the gearbox', 'Driver Ali', 'SH-1']);
  assert.deepStrictEqual(errors, []);
  await ctx.close();
});
await test('signing out of the app signs out of Firebase too', async () => {
  const sup = supPhone.pg;
  sup.on('dialog', d => d.accept());
  await sup.evaluate(() => document.getElementById('openSettings').click()); await sup.waitForSelector('#settings.open');
  await sup.evaluate(() => document.getElementById('logout').click());
  await sup.waitForSelector('#login:not(.hidden)', { timeout: 15000 });
  await sup.waitForFunction(() => window.HoloulFBReady.then(fb => fb.currentUser()).then(u => !u), null, { timeout: 10000 });
  await supPhone.ctx.close();
});

await browser.close();
server.close();
finish('the app in the browser');
