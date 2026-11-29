// The MaintainX-style screens in Chromium, on Firebase (emulators): grouped menu, work order views and fields,
// on hold, time & cost, assets, locations, categories, vendors, teams, messages, notifications, report charts.
// SHOTS=dir saves screenshots there.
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
const PORT = 8792, BASE = 'http://127.0.0.1:' + PORT;
const SHOTS = process.env.SHOTS || '';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const CONFIG = { config: { apiKey: 'demo-key', projectId: 'demo-holoul', authDomain: 'demo-holoul.firebaseapp.com' },
                 emulator: { host: '127.0.0.1', firestore: 8080, auth: 9099 } };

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
  await ctx.route('https://script.google.com/**', route => { throw new Error('no Apps Script: ' + route.request().url()); });
  const pg = await ctx.newPage(), errors = [];
  pg.on('pageerror', e => errors.push(String(e)));
  pg.on('console', m => { if (m.type() === 'error' && !/favicon|PERMISSION_DENIED|Failed to load resource|WebChannelConnection|Could not reach Cloud Firestore/i.test(m.text())) errors.push('console: ' + m.text()); });
  return { ctx, pg, errors };
}
const api = (pg, body) => pg.evaluate(b => window.HoloulFBReady.then(fb => fb.call(b)), body);
const dashLoaded = pg => pg.waitForFunction(() => /Updated/.test((document.getElementById('dash') || {}).innerText || ''), null, { timeout: 20000 });
const shot = async (pg, name) => { if (SHOTS) await pg.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); };
const go = async (pg, sec) => { await pg.click(`#dash .dside [data-sec="${sec}"]`); await pg.waitForTimeout(300); };
async function signIn(pg, u, pin) { await pg.goto(BASE + '/'); await pg.fill('#username', u); await pg.fill('#pin', pin); await pg.click('#btn'); }
const until = async (fn, ms) => { for (let i = 0; i < (ms || 10000) / 200; i++) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 200)); } return fn(); };

let S;   // the supervisor on a wide screen
await test('setup and the grouped menu: WORK / OPTIMIZE / MANAGE, folding a group, the narrow menu', async () => {
  await wipe();
  S = await phone({ viewport: { width: 1366, height: 900 } });
  const { pg, errors } = S;
  await pg.goto(BASE + '/');
  await pg.waitForSelector('#fbSetup', { timeout: 15000 });
  await pg.fill('#fbSetName', 'Muaz Bugis'); await pg.fill('#fbSetUser', 'sup'); await pg.fill('#fbSetPin', '1111');
  await pg.click('#fbSetup button[type=submit]');
  await pg.waitForFunction(() => /Setup done/.test(document.getElementById('msg').textContent), null, { timeout: 15000 });
  await pg.fill('#pin', '1111'); await pg.click('#btn');
  await pg.waitForSelector('#dash .dsh', { timeout: 20000 });
  for (const e of [{ name: 'Tom Tech', username: 'tech1', pin: '2222', role: 'Mech-Technician' }, { name: 'Eli Elec', username: 'tech2', pin: '2223', role: 'Elec-Technician' }])
    assert((await api(pg, { action: 'employeeSave', employee: e })).ok);
  assert((await api(pg, { action: 'equipmentSave', item: { name: 'Shredder', line: 'L1', no: 'SH-1', photo: PNG } })).ok);
  assert((await api(pg, { action: 'equipmentSave', item: { name: 'Conveyor', line: 'L1', no: 'BC-16', photo: PNG } })).ok);
  assert((await api(pg, { action: 'vendorSave', vendor: { name: 'Teamlease' } })).ok);
  await pg.reload(); await dashLoaded(pg);
  const groups = await pg.$$eval('#dash .dside .dgh', b => b.map(x => x.textContent.trim()));
  assert.deepStrictEqual(groups, ['Work', 'Optimize', 'Manage']);
  const items = await pg.$$eval('#dash .dside [data-sec]', b => b.map(x => x.dataset.sec));
  for (const s of ['tasks', 'messages', 'automations', 'locations', 'categories', 'vendors', 'equipment', 'team']) assert(items.indexOf(s) >= 0, s + ' in ' + items);
  await shot(pg, '01-overview');
  await pg.click('#dash .dside [data-grp="gManage"]');
  assert.strictEqual(await pg.locator('#dash .dside [data-sec="vendors"]').count(), 0, 'Manage folded');
  await pg.click('#dash .dside [data-grp="gManage"]');
  await pg.click('#dash [data-act="mini"]');
  assert(await pg.locator('#dash .dsh.mini').count() === 1);
  await shot(pg, '02-mini-menu');
  await pg.click('#dash [data-act="mini"]');
  assert.deepStrictEqual(errors, []);
});

await test('work order form: work type, start date, estimated time, vendors; the card shows them', async () => {
  const { pg, errors } = S;
  await go(pg, 'tasks');
  await pg.click('#dash .dhead [data-act=new]'); await pg.waitForSelector('#dForm');
  await pg.fill('#fTitle', 'Grease the shredder bearings'); await pg.selectOption('#fWho', 'tech1');
  await pg.click('#fType [data-w="Preventive"]');
  await pg.fill('#fStart', '2026-12-01'); await pg.fill('#fEstH', '1'); await pg.fill('#fEstM', '30');
  await pg.selectOption('#fVen', ['V001']);
  await shot(pg, '03-new-work-order');
  await pg.click('#fGo');
  const t = await until(async () => ((await api(pg, { action: 'dashboard' })).tasks || []).find(x => x.title === 'Grease the shredder bearings'));
  assert.deepStrictEqual([t.workType, t.start, t.estMin, t.vendorIds], ['Preventive', '2026-12-01', 90, ['V001']]);
  await pg.waitForSelector(`.tcard[data-tid="${t.id}"]`);
  assert.match(await pg.innerText(`.tcard[data-tid="${t.id}"]`), /Preventive[\s\S]*1 h 30 min/);
  assert.deepStrictEqual(errors, []);
});

await test('views: board with an On hold column, list with the side panel, table with columns, workload', async () => {
  const { pg, errors } = S;
  assert((await api(pg, { action: 'taskCreate', task: { title: 'Fix conveyor belt', assignee: 'tech2', priority: 'High', workType: 'Reactive', due: '2020-01-01' } })).ok);
  await pg.reload(); await dashLoaded(pg); await go(pg, 'tasks');
  assert.strictEqual(await pg.locator('#dBoard .bcol').count(), 4);
  // list view: the detail opens beside the list; put it on hold there
  await pg.click('#dash [data-view="list"]');
  await pg.click('#dBoard [data-tsel="T-0002"]');
  await pg.waitForSelector('#dPanel #dHoldOn');
  assert.strictEqual(await pg.evaluate(() => document.getElementById('taskModal').classList.contains('open')), false, 'not in a window');
  await pg.fill('#dHoldNote', 'Waiting for the belt');
  await pg.click('#dHoldOn');
  await pg.waitForSelector('#dPanel .holdtag');
  assert.match(await pg.innerText('#dPanel'), /Waiting for the belt/);
  // time & cost: add another cost
  await pg.fill('#dCostD', 'Crane hire'); await pg.fill('#dCostA', '350');
  await pg.click('#dCostAdd');
  await pg.waitForFunction(() => /Crane hire/.test(document.getElementById('dPanel').innerText));
  await shot(pg, '04-list-panel');
  // the board now has it under On hold
  await pg.click('#dash [data-view="board"]');
  assert.match(await pg.innerText('#dBoard .bcol >> nth=2'), /Fix conveyor belt/);
  // filter chips: priority High shows only the conveyor job
  await pg.selectOption('#dPrio', 'High');
  assert.strictEqual(await pg.locator('#dBoard .tcard').count(), 1);
  await pg.selectOption('#dDue', 'over');
  assert.strictEqual(await pg.locator('#dBoard .tcard').count(), 1);
  // save these as My Filters, clear, apply again
  await pg.click('#dMyF'); await pg.fill('#mfN', 'Late and high'); await pg.click('#mfF button[type=submit]');
  await pg.click('#mfClr');
  assert.strictEqual(await pg.locator('#dBoard .tcard').count(), 2);
  await pg.click('#dMyF'); await pg.click('#taskBody [data-mfa="0"]');
  assert.strictEqual(await pg.locator('#dBoard .tcard').count(), 1);
  await pg.click('#dMyF'); await pg.click('#mfClr');
  // table with a column added
  await pg.click('#dash [data-view="table"]');
  await pg.click('#dCols'); await pg.check('#colF input[value="est"]'); await pg.click('#colF button[type=submit]');
  assert.match(await pg.innerText('#dBoard thead'), /ESTIMATED TIME|Estimated time/i);
  assert.match(await pg.innerText('#dBoard tbody'), /1 h 30 min/);
  await shot(pg, '05-table');
  await pg.click('#dash [data-view="workload"]');
  assert.match(await pg.innerText('#dBoard'), /Tom Tech[\s\S]*Eli Elec|Eli Elec[\s\S]*Tom Tech/);
  await shot(pg, '06-workload');
  await pg.click('#dash [data-view="board"]');
  assert.deepStrictEqual(errors, []);
});

await test('copy a work order and export it', async () => {
  const { pg, errors } = S;
  await pg.click('.tcard[data-tid="T-0001"]'); await pg.waitForSelector('#dCopy');
  await pg.click('#dCopy'); await pg.waitForSelector('#dForm');
  assert.strictEqual(await pg.inputValue('#fTitle'), 'Grease the shredder bearings');
  assert.strictEqual(await pg.inputValue('#fEstM'), '30');
  await pg.click('#fGo');
  await until(async () => ((await api(pg, { action: 'dashboard' })).tasks || []).filter(x => x.title === 'Grease the shredder bearings').length === 2);
  assert.deepStrictEqual(errors, []);
});

await test('assets: criticality, maker, model, parent; the missing-details banner; sub-assets', async () => {
  const { pg, errors } = S;
  await go(pg, 'equipment');
  await pg.waitForSelector('#eqTbody tr.clickrow');
  assert.match(await pg.innerText('#dBody'), /2 assets without a Manufacturer or Model/);
  await pg.click('#eqTbody tr.clickrow:has-text("Conveyor")');
  await pg.click('[data-eqact="edit"]'); await pg.waitForSelector('#eqF');
  await pg.click('#eqCr [data-c="High"]'); await pg.fill('#eqMk', 'Siemens'); await pg.fill('#eqMo', 'S7-1200'); await pg.fill('#eqSe', 'SN-77');
  await pg.selectOption('#eqPa', { label: 'Shredder (SH-1)' });
  await shot(pg, '07-asset-form');
  await pg.click('#eqGo');
  await pg.waitForFunction(() => /Siemens/.test(document.getElementById('dBody').innerText), null, { timeout: 15000 });
  assert.match(await pg.innerText('#dBody'), /High[\s\S]*Siemens[\s\S]*S7-1200[\s\S]*SN-77[\s\S]*Shredder/);
  await shot(pg, '08-asset-detail');
  await pg.click('[data-eqback]');
  assert.match(await pg.innerText('#dBody'), /1 assets without a Manufacturer or Model/);
  await pg.click('[data-eqkids]');
  assert.strictEqual(await pg.locator('#eqTbody tr.clickrow').count(), 1);
  assert.deepStrictEqual(errors, []);
});

await test('locations, categories, teams, vendors with contacts', async () => {
  const { pg, errors } = S;
  await go(pg, 'locations');
  await pg.click('#dash [data-hnew="locations"]'); await pg.fill('#lcN', 'Saudi Arabia'); await pg.click('#lcGo');
  await pg.waitForSelector('#dash [data-loc]');
  await pg.click('#dash [data-loc]'); await pg.click('[data-mxact="locSub"]');
  await pg.fill('#lcN', 'J3'); await pg.click('#lcGo');
  await pg.waitForSelector('#dash .subchip[data-locin]');
  await shot(pg, '09-locations');
  await go(pg, 'categories');
  await pg.click('#dash [data-hnew="categories"]'); await pg.fill('#ctN', 'Lubrication'); await pg.click('#ctI [data-e="🛢"]'); await pg.click('#ctGo');
  await pg.waitForSelector('#dash [data-cate]');
  await shot(pg, '10-categories');
  await go(pg, 'team');
  await pg.click('[data-ttab="teams"]'); await pg.click('[data-mxact="newTeam"]'); await pg.waitForSelector('#tgF');
  await pg.fill('#tgN', 'Mechanical crew'); await pg.check('#tgF input[value="tech1"]'); await pg.click('#tgGo');
  await pg.waitForSelector('#dash [data-grpe]');
  assert.match(await pg.innerText('#dBody'), /Mechanical crew[\s\S]*1 members/);
  await go(pg, 'vendors');
  await pg.click('#dash [data-ven="V001"]');
  await pg.click('[data-mxact="venContact"]'); await pg.waitForSelector('#cnF');
  await pg.fill('#ctRows [data-cf="name"]', 'Sayyed'); await pg.fill('#ctRows [data-cf="role"]', 'Sales'); await pg.fill('#ctRows [data-cf="email"]', 'sales@teamlease.net');
  await pg.click('#cnGo');
  await pg.waitForFunction(() => /sales@teamlease\.net/.test(document.getElementById('dBody').innerText), null, { timeout: 15000 });
  await shot(pg, '11-vendors');
  // the new category is offered on the work order form
  await go(pg, 'tasks');
  await pg.click('#dash .dhead [data-act=new]'); await pg.waitForSelector('#dForm');
  assert(await pg.locator('#fCat option[value="Lubrication"]').count() === 1);
  await pg.keyboard.press('Escape'); await pg.evaluate(() => { const m = document.getElementById('taskModal'); m.classList.remove('open'); });
  assert.deepStrictEqual(errors, []);
});

await test('messages: the supervisor writes to a technician; the technician answers in All Team; badges', async () => {
  const { pg, errors } = S;
  await go(pg, 'messages');
  await pg.click('#dash [data-hnew="messages"]'); await pg.waitForSelector('#ncF');
  await pg.check('#ncF input[value="tech1"]'); await pg.click('#ncGo');
  await pg.waitForFunction(() => /Tom Tech/.test((document.querySelector('#dash .dethd') || {}).innerText || '') && document.getElementById('msText'));
  await pg.fill('#msText', 'Please check BC-16 today'); await pg.click('#msSend');
  await pg.waitForFunction(() => /Please check BC-16 today/.test(document.getElementById('msBox').innerText), null, { timeout: 8000 })
    .catch(async e => { throw new Error('msBox: ' + await pg.evaluate(() => [document.getElementById('msBox') && document.getElementById('msBox').innerText, (document.getElementById('toast') || {}).textContent, document.querySelector('#dash .dethd') && document.querySelector('#dash .dethd').innerText].join(' | '))); });
  await shot(pg, '12-messages');
  const T = await phone({ viewport: { width: 1280, height: 900 } });
  assert((await (async () => { await signIn(T.pg, 'tech1', '2222'); await T.pg.waitForFunction(() => window.HoloulFBReady, null, { timeout: 15000 }); return true; })()));
  await T.pg.waitForTimeout(1500);
  const chats = await api(T.pg, { action: 'chats' });
  assert.deepStrictEqual(chats.chats.map(c => c.id), ['all', 'dm_sup__tech1']);
  assert((await api(T.pg, { action: 'chatSend', id: 'all', text: 'Good morning team' })).ok);
  // the technician opens messages from the app
  await T.pg.evaluate(() => loadDash().then(D => D.open('messages')));
  await T.pg.waitForSelector('#dash [data-chat="dm_sup__tech1"]', { timeout: 15000 });
  await T.pg.click('#dash [data-chat="dm_sup__tech1"]');
  await T.pg.waitForFunction(() => /Please check BC-16 today/.test((document.getElementById('msBox') || {}).innerText || ''), null, { timeout: 15000 });
  assert.deepStrictEqual(T.errors, []);
  await T.ctx.close();
  // the supervisor's All Team shows it after a refresh
  await pg.click('#dash [data-chat="all"]');
  await pg.click('#dRefresh');
  await pg.waitForFunction(() => /Good morning team/.test((document.getElementById('msBox') || {}).innerText || ''), null, { timeout: 15000 });
  assert.deepStrictEqual(errors, []);
});

await test('notifications: the bell shows the hold alert; settings switch a kind off', async () => {
  const { pg, errors } = S;
  const tok = await phone();
  await signIn(tok.pg, 'tech1', '2222'); await tok.pg.waitForTimeout(2500);
  assert((await api(tok.pg, { action: 'taskHold', id: 'T-0001', hold: true, note: 'Need a shutdown' })).ok);
  await tok.ctx.close();
  await pg.reload(); await dashLoaded(pg);
  await pg.waitForSelector('#dash .bellbtn .bdot', { timeout: 15000 });
  await pg.click('#dash [data-act="bell"]');
  assert.match(await pg.innerText('#taskBody'), /Work order on hold[\s\S]*Need a shutdown/);
  await shot(pg, '13-notifications');
  await pg.click('#alSet'); await pg.waitForSelector('#apF');
  await pg.uncheck('#apF input[value="hold"]'); await pg.click('#apGo');
  await until(async () => (await api(pg, { action: 'alerts' })).alerts.length === 0);
  assert.deepStrictEqual(errors, []);
});

await test('reporting: created vs completed chart, by work type, recent activity', async () => {
  const { pg, errors } = S;
  await go(pg, 'reports');
  await pg.waitForSelector('#dBody svg.chart', { timeout: 20000 });
  assert.match(await pg.innerText('#dBody'), /Created vs\. Completed[\s\S]*Work orders by type[\s\S]*Preventive[\s\S]*Recent activity/);
  await shot(pg, '14-reporting');
  assert.deepStrictEqual(errors, []);
});

await test('a phone: the menu tabs still work and the list shows its detail full screen', async () => {
  const P = await phone();
  await signIn(P.pg, 'sup', '1111');
  await P.pg.waitForSelector('#dash .dsh', { timeout: 20000 }).catch(() => {});
  await P.pg.evaluate(() => loadDash().then(D => D.open('locations')));
  await P.pg.waitForSelector('#dash [data-loc]', { timeout: 15000 });
  await P.pg.click('#dash [data-loc]');
  await P.pg.waitForSelector('#dash .split.picked [data-sback]');
  await shot(P.pg, '15-phone-location');
  await P.pg.click('#dash [data-sback]');
  assert.strictEqual(await P.pg.locator('#dash .split.picked').count(), 0);
  assert.deepStrictEqual(P.errors, []);
  await P.ctx.close();
});

await test('create an account: asked from the sign-in screen, approved on Teams / Users, then signed in', async () => {
  const P = await phone();
  await P.pg.goto(BASE + '/');
  await P.pg.waitForSelector('#fbSignupBtn', { timeout: 15000 });
  await P.pg.click('#fbSignupBtn');
  await P.pg.fill('#fbSuName', 'Nour Hassan'); await P.pg.fill('#fbSuUser', 'Nour'); await P.pg.fill('#fbSuPin', '4321'); await P.pg.fill('#fbSuPin2', '4321');
  await P.pg.selectOption('#fbSuRole', 'Elec-Technician'); await P.pg.fill('#fbSuPhone', '0500000000');
  await shot(P.pg, '16-create-account');
  await P.pg.click('#fbSuGo');
  await P.pg.waitForFunction(() => /Request sent/.test(document.getElementById('msg').textContent), null, { timeout: 15000 });
  assert.strictEqual(await P.pg.inputValue('#username'), 'nour');
  await P.pg.fill('#pin', '4321'); await P.pg.click('#btn');
  await P.pg.waitForFunction(() => /waiting for the supervisor/.test(document.getElementById('msg').textContent), null, { timeout: 15000 });
  // the supervisor sees it on Teams / Users with a badge, and approves it
  const { pg, errors } = S;
  await pg.reload(); await dashLoaded(pg);
  await pg.waitForSelector('#dash .dside [data-sec="team"] .cnt', { timeout: 15000 });
  await go(pg, 'team');
  await pg.click('[data-ttab="users"]').catch(() => {});
  await pg.waitForSelector('[data-suok="nour"]', { timeout: 15000 });
  await shot(pg, '17-account-requests');
  await pg.click('[data-suok="nour"]'); await pg.waitForSelector('#suF');
  await pg.check('#suPS'); await pg.click('#suGo');
  await pg.waitForFunction(() => !document.querySelector('[data-suok="nour"]'), null, { timeout: 15000 });
  await P.pg.fill('#pin', '4321'); await P.pg.click('#btn');
  await P.pg.waitForSelector('#tiles .tile', { timeout: 20000 });
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(P.errors, []);
  await P.ctx.close();
});

await browser.close();
server.close();
finish('MaintainX screens');
