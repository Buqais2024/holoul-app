// Phase 1 tests for the Firebase version. Run with: npm test   (starts the Firestore + Auth emulators)
// Every check goes through the real fbapi.js and the real firestore.rules.
import assert from 'node:assert';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp } from 'firebase/app';
import * as authSdk from 'firebase/auth';
import * as fsSdk from 'firebase/firestore';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const HoloulFB = require('../fbapi.js');
const PROJECT = 'demo-holoul';
const sdk = Object.assign({}, authSdk, fsSdk);
fsSdk.setLogLevel('silent');   // refused writes are expected in these tests
const IMG = 'data:image/jpeg;base64,' + Buffer.from('fake jpeg bytes').toString('base64');

/* ---------- emulator plumbing ---------- */
async function wipe() {
  await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
  await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
}
let seq = 0;
/** One phone: its own Firebase app (and the second app used to create accounts). */
function device() {
  const n = ++seq, cfg = { apiKey: 'demo-key', projectId: PROJECT, authDomain: PROJECT + '.firebaseapp.com' };
  const app = initializeApp(cfg, 'd' + n), helper = initializeApp(cfg, 'c' + n);
  const auth = authSdk.getAuth(app), creatorAuth = authSdk.getAuth(helper);
  authSdk.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  authSdk.connectAuthEmulator(creatorAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const db = fsSdk.getFirestore(app);
  fsSdk.connectFirestoreEmulator(db, '127.0.0.1', 8080);
  const fb = HoloulFB.create({ sdk, db, auth, creatorAuth, failDelay: 0 });
  return { fb, db, auth, call: (action, body) => fb.call(Object.assign({ action }, body || {})) };
}
async function denied(p) {
  try { await p; } catch (e) { assert.match(String(e.code || e.message), /permission-denied|PERMISSION_DENIED/); return; }
  assert.fail('write was allowed');
}
const { doc, setDoc, getDoc, getDocs, collection, updateDoc, serverTimestamp } = fsSdk;

/* ---------- a small world ---------- */
async function world() {
  await wipe();
  const sup = device();
  let r = await sup.call('setupFirst', { setup: { name: 'Sam Super', username: 'sup', pin: '1111' } });
  assert(r.ok, JSON.stringify(r));
  const add = async (e) => { const x = await sup.call('employeeSave', { employee: e }); assert(x.ok, JSON.stringify(x)); return x; };
  await add({ name: 'Tom Tech', username: 'tech1', pin: '2222', role: 'Mech-Technician' });
  await add({ name: 'Eli Elec', username: 'tech2', pin: '2223', role: 'Elec-Technician' });
  await add({ name: 'Pete Perm', username: 'pete', pin: '5555', role: 'Elec-Technician', perms: { tasks: true, equipment: true, spares: true } });
  await add({ name: 'Sid Skid', username: 'skid', pin: '3333', role: 'Skid loader Operator' });
  await add({ name: 'Olga Ops', username: 'ops', pin: '4444', role: 'Operations Manager' });
  const as = async (u, pin) => { const d = device(); const x = await d.call('login', { username: u, pin }); assert(x.ok, u + ' ' + JSON.stringify(x)); return d; };
  return { sup, as };
}

let pass = 0, fail = 0; const failures = [];
async function test(name, fn) {
  try { await fn(); pass++; process.stdout.write('.'); }
  catch (e) { fail++; failures.push(name + '\n     ' + String(e && e.stack || e).split('\n').slice(0, 4).join('\n     ')); process.stdout.write('F'); }
}

/* ================= first start + sign-in ================= */
await test('first-time setup makes a supervisor once, then closes', async () => {
  await wipe();
  const a = device();
  assert.strictEqual((await a.call('setupStatus')).open, true);
  const r = await a.call('setupFirst', { setup: { name: 'Sam', username: 'Sup', pin: '1111' } });
  assert(r.ok, JSON.stringify(r)); assert.strictEqual(r.user.username, 'sup'); assert.strictEqual(r.user.manager, true);
  assert.deepStrictEqual(r.user.access, ['Dashboard', 'Tasks', 'PM', 'Amp Rec', 'Vibration Rec', 'Thermo Rec']);
  assert.strictEqual((await device().call('setupStatus')).open, false);
  const b = await device().call('setupFirst', { setup: { name: 'Mallory', username: 'mal', pin: '9999' } });
  assert(!b.ok && /already set up/.test(b.error), JSON.stringify(b));
});
await test('setup rejects bad input', async () => {
  await wipe();
  const a = device();
  assert.match((await a.call('setupFirst', { setup: { name: '', username: 'sup', pin: '1111' } })).error, /full name/);
  assert.match((await a.call('setupFirst', { setup: { name: 'S', username: 'a b', pin: '1111' } })).error, /Username/);
  assert.match((await a.call('setupFirst', { setup: { name: 'S', username: 'sup', pin: '12' } })).error, /PIN/);
});
await test('a stranger cannot sneak in a supervisor after setup (raw writes)', async () => {
  const { sup } = await world();
  const x = device();
  const cred = await authSdk.createUserWithEmailAndPassword(x.auth, 'mal@g1.holoul.app', 'holoul-9999');
  const uid = cred.user.uid;
  const u = { id: 'U999', name: 'Mal', username: 'mal', role: 'Supervisor', equipment: '', active: true,
              perms: { tasks: true, equipment: true, spares: true }, uid, gen: 1, updated: serverTimestamp(), updatedBy: 'mal' };
  await denied(setDoc(doc(x.db, 'users', 'mal'), u));
  await denied(setDoc(doc(x.db, 'meta', 'setup'), { by: 'mal', at: serverTimestamp() }));
  await denied(setDoc(doc(x.db, 'logins', 'mal'), { gen: 1 }));
  await denied(getDocs(collection(x.db, 'users')));
  await denied(getDocs(collection(x.db, 'equipment')));
  assert((await sup.call('employees')).ok);
});
await test('a stranger posing as the supervisor\'s email gets nothing', async () => {
  await world();
  const x = device();
  await authSdk.createUserWithEmailAndPassword(x.auth, 'sup@g7.holoul.app', 'holoul-0000');   // same username, other account
  await denied(getDocs(collection(x.db, 'users')));
  await denied(setDoc(doc(x.db, 'equipment', 'z'), { name: 'x', no: '', line: 'L', loc: '', cat: '', status: 'Active', auto: '', seq: 1, updated: serverTimestamp(), updatedBy: 'sup' }));
  const r = await x.call('employees');
  assert.strictEqual(r.auth, true);
});
await test('login: right PIN, wrong PIN, unknown user, logins cannot be listed', async () => {
  const { as } = await world();
  const t = await as('TECH1', '2222');
  assert.strictEqual((await t.call('me')).user.username, 'tech1');
  assert.match((await device().call('login', { username: 'tech1', pin: '9999' })).error, /Wrong username or PIN/);
  assert.match((await device().call('login', { username: 'nobody', pin: '1234' })).error, /Wrong username or PIN/);
  assert.match((await device().call('login', { username: '', pin: '' })).error, /Enter username and PIN/);
  await denied(getDocs(collection(device().db, 'logins')));
});
await test('getAll and me return the user as Code.gs did', async () => {
  const { as } = await world();
  const t = await as('skid', '3333');
  const r = await t.call('getAll');
  assert(r.ok && /^\d{4}-\d{2}-\d{2}$/.test(r.today));
  assert.deepStrictEqual(r.user.access, ['Bobcat']); assert.strictEqual(r.user.equipment, 'Bobcat');
  assert.deepStrictEqual(r.user.perms, { manager: false, tasks: false, equipment: false, spares: false });
  assert.strictEqual((await device().call('getAll')).auth, true);
  assert.strictEqual((await t.call('nope')).error, 'Unknown action');
});

/* ================= employees ================= */
await test('team list for managers only, with numbered IDs', async () => {
  const { sup, as } = await world();
  const r = await sup.call('employees');
  assert.deepStrictEqual(r.employees.map(e => e.id), ['U001', 'U002', 'U003', 'U004', 'U005', 'U006']);
  assert.deepStrictEqual(r.employees.find(e => e.username === 'pete').perms, { tasks: true, equipment: true, spares: true });
  assert(r.roles.includes('Forklift Operator'));
  const ops = await as('ops', '4444');
  assert((await ops.call('employees')).ok);
  const t = await as('tech1', '2222');
  assert.match((await t.call('employees')).error, /Only a supervisor/);
  assert.match((await t.call('employeeSave', { employee: { name: 'X', username: 'xxx', pin: '1234', role: 'Supervisor' } })).error, /Only a supervisor/);
});
await test('employee checks: duplicate username, PIN, role', async () => {
  const { sup } = await world();
  const s = e => sup.call('employeeSave', { employee: Object.assign({ name: 'New', username: 'new1', pin: '1234', role: 'Mech-Technician' }, e) });
  assert.match((await s({ username: 'TECH1' })).error, /already used/);
  assert.match((await s({ pin: '12a4' })).error, /PIN must be 4 to 8 digits/);
  assert.match((await s({ role: 'King' })).error, /valid role/);
  assert.match((await s({ name: ' ' })).error, /full name/);
  assert.match((await s({ username: 'no spaces' })).error, /Username/);
});
await test('technician cannot raise their own rights (raw writes)', async () => {
  const { as } = await world();
  const t = await as('tech1', '2222');
  const me = (await getDoc(doc(t.db, 'users', 'tech1'))).data();
  await denied(setDoc(doc(t.db, 'users', 'tech1'), Object.assign({}, me, { role: 'Supervisor', updated: serverTimestamp(), updatedBy: 'tech1' })));
  await denied(setDoc(doc(t.db, 'users', 'tech1'), Object.assign({}, me, { perms: { tasks: true, equipment: true, spares: true }, updated: serverTimestamp(), updatedBy: 'tech1' })));
  await denied(setDoc(doc(t.db, 'logins', 'tech2'), { gen: 9 }));
  await denied(setDoc(doc(t.db, 'meta', 'counters'), { user: 0 }));
});
await test('PIN reset: new PIN works, old PIN and the old phone stop working', async () => {
  const { sup, as } = await world();
  const old = await as('tech1', '2222');
  const id = (await sup.call('employees')).employees.find(e => e.username === 'tech1').id;
  const r = await sup.call('employeeSave', { employee: { id, name: 'Tom Tech', username: 'tech1', pin: '7777', role: 'Mech-Technician' } });
  assert(r.ok, JSON.stringify(r));
  assert.match((await device().call('login', { username: 'tech1', pin: '2222' })).error, /Wrong/);
  await as('tech1', '7777');
  await denied(getDocs(collection(old.db, 'equipment')));
  const o = await old.call('getAll');
  assert.strictEqual(o.auth, true);
  assert((await sup.call('me')).ok, 'supervisor stays signed in after creating an account');
});
await test('blank PIN on edit keeps the PIN; name / role / rights change', async () => {
  const { sup, as } = await world();
  const id = (await sup.call('employees')).employees.find(e => e.username === 'tech2').id;
  const r = await sup.call('employeeSave', { employee: { id, name: 'Eli Electric', username: 'tech2', pin: '', role: 'Forklift Operator', perms: { spares: true } } });
  assert(r.ok, JSON.stringify(r));
  const t = await as('tech2', '2223');
  const u = (await t.call('me')).user;
  assert.strictEqual(u.name, 'Eli Electric'); assert.strictEqual(u.equipment, 'Forklift'); assert.deepStrictEqual(u.access, ['Forklift']);
  assert.strictEqual(u.perms.spares, true); assert.strictEqual(u.perms.equipment, false);
});
await test('deactivated: open session ends, sign-in says inactive', async () => {
  const { sup, as } = await world();
  const t = await as('tech1', '2222');
  const id = (await sup.call('employees')).employees.find(e => e.username === 'tech1').id;
  assert((await sup.call('employeeSave', { employee: { id, name: 'Tom Tech', username: 'tech1', role: 'Mech-Technician', active: false } })).ok);
  await denied(getDocs(collection(t.db, 'users')));   // the rules refuse even without the app's own check
  assert.strictEqual((await t.call('equipment')).auth, true);
  assert.match((await device().call('login', { username: 'tech1', pin: '2222' })).error, /inactive/);
});
await test('supervisor cannot deactivate self or change own role; can change own PIN', async () => {
  const { sup } = await world();
  const me = (await sup.call('employees')).employees.find(e => e.username === 'sup');
  const s = e => sup.call('employeeSave', { employee: Object.assign({ id: me.id, name: me.name, username: 'sup', role: 'Supervisor' }, e) });
  assert.match((await s({ active: false })).error, /cannot deactivate yourself/);
  assert.match((await s({ role: 'Mech-Technician' })).error, /cannot deactivate yourself or change your own role/);
  assert.match((await s({ username: 'boss', pin: '1212' })).error, /own username/);
  assert((await s({ pin: '8888' })).ok);
  await device().call('login', { username: 'sup', pin: '8888' }).then(r => assert(r.ok, JSON.stringify(r)));
  assert((await sup.call('employees')).ok, 'still signed in');
  // raw: even through the database a manager cannot switch their own account off
  const raw = (await getDoc(doc(sup.db, 'users', 'sup'))).data();
  await denied(setDoc(doc(sup.db, 'users', 'sup'), Object.assign({}, raw, { active: false, updated: serverTimestamp(), updatedBy: 'sup' })));
});
await test('rename: needs a PIN; new name signs in, old one does not; not listed twice', async () => {
  const { sup, as } = await world();
  const id = (await sup.call('employees')).employees.find(e => e.username === 'tech1').id;
  const base = { id, name: 'Tom Tech', username: 'tom', role: 'Mech-Technician' };
  assert.match((await sup.call('employeeSave', { employee: base })).error, /new PIN/);
  assert((await sup.call('employeeSave', { employee: Object.assign({ pin: '2468' }, base) })).ok);
  await as('tom', '2468');
  assert.match((await device().call('login', { username: 'tech1', pin: '2222' })).error, /inactive|Wrong/);
  const list = (await sup.call('employees')).employees;
  assert.strictEqual(list.filter(e => e.id === id).length, 1); assert.strictEqual(list.find(e => e.id === id).username, 'tom');
  // the old name can be given to someone new later
  assert((await sup.call('employeeSave', { employee: { name: 'New Tom', username: 'tech1', pin: '1357', role: 'Mech-Technician' } })).ok);
  await as('tech1', '1357');
});
await test('people: needs the tasks right, lists only assignable roles', async () => {
  const { sup, as } = await world();
  const r = await sup.call('people');
  assert.deepStrictEqual(r.assignable.map(p => p.username), ['tech1', 'tech2', 'pete', 'skid']);
  assert((await (await as('pete', '5555')).call('people')).ok);
  assert.match((await (await as('tech1', '2222')).call('people')).error, /permission to create tasks/);
});

/* ================= equipment ================= */
await test('equipment: add needs a photo and a line, list keeps order, deleted hidden', async () => {
  const { sup } = await world();
  const s = item => sup.call('equipmentSave', { item });
  assert.match((await s({ name: 'Shredder', line: 'L1', no: 'SH-1' })).error, /main photo/);
  assert.match((await s({ name: 'Shredder', photo: IMG })).error, /line/);
  assert.match((await s({ name: 'Shredder', line: 'L1', photo: 'data:text/plain;base64,aGk=' })).error, /Not an image/);
  const a = await s({ name: 'Shredder', line: 'L1', no: 'SH-1', location: 'Hall A', category: 'Shredder', photo: IMG });
  assert(a.ok, JSON.stringify(a)); assert.strictEqual(a.key, 'SH-1');
  const b = await s({ name: 'Conveyor', line: 'L1', no: '---', photo: IMG });
  assert.strictEqual(b.key, 'Conveyor');
  let l = (await sup.call('equipment')).equipment;
  assert.deepStrictEqual(l.map(e => e.name), ['Shredder', 'Conveyor']);
  assert.deepStrictEqual(Object.keys(l[0]).sort(), ['auto', 'cat', 'crit', 'deleted', 'desc', 'line', 'loc', 'locId', 'maker', 'model', 'name', 'no', 'parent', 'row', 'serial', 'team', 'type', 'vendorIds']);
  assert.strictEqual(l[0].loc, 'Hall A'); assert.strictEqual(l[1].no, '');
  assert((await sup.call('equipmentStatus', { row: b.row, status: 'Deleted' })).ok);
  assert.deepStrictEqual((await sup.call('equipment')).equipment.map(e => e.name), ['Shredder']);
  l = (await sup.call('equipment', { all: true })).equipment;
  assert.strictEqual(l.find(e => e.row === b.row).deleted, true);
  assert.match((await sup.call('equipmentStatus', { row: b.row, status: 'Gone' })).error, /Unknown status/);
  assert.match((await sup.call('equipmentStatus', { row: 'nope', status: 'Active' })).error, /Row not found/);
});
await test('equipment rights: plain technician no, technician with the right yes, automation only managers', async () => {
  const { sup, as } = await world();
  const t = await as('tech1', '2222'), p = await as('pete', '5555');
  assert.match((await t.call('equipment')).error, /access to equipment/);
  assert.match((await t.call('equipmentSave', { item: { name: 'X', line: 'L', photo: IMG } })).error, /permission/);
  const a = await p.call('equipmentSave', { item: { name: 'Pump', line: 'L2', no: 'P-1', photo: IMG } });
  assert(a.ok, JSON.stringify(a));
  assert.match((await p.call('equipmentSave', { item: { row: a.row, name: 'Pump', line: 'L2', auto: { reading: 'Amp Rec', period: 'monthly', assignees: ['tech2'] } } })).error, /Only a supervisor/);
  // raw write of the automation field by the technician with the right
  const raw = (await getDoc(doc(p.db, 'equipment', a.row))).data();
  await denied(setDoc(doc(p.db, 'equipment', a.row), Object.assign({}, raw, { auto: 'Amp Rec | Weekly | tech2', updated: serverTimestamp(), updatedBy: 'pete' })));
  await denied(setDoc(doc(t.db, 'equipment', a.row), Object.assign({}, raw, { name: 'Hacked', updated: serverTimestamp(), updatedBy: 'tech1' })));
  // supervisor sets it; invalid people / periods are refused
  const s = auto => sup.call('equipmentSave', { item: { row: a.row, name: 'Pump', line: 'L2', no: 'P-1', auto } });
  assert.match((await s({ reading: 'Amp Rec', period: 'monthly', assignees: ['skid'] })).error, /technicians who record/);
  assert.match((await s({ reading: 'Amp Rec', period: 'daily', assignees: ['tech1'] })).error, /how often/);
  assert.match((await s({ reading: 'Amp Rec', basis: 'hours', hours: 0, assignees: ['tech1'] })).error, /running hours/);
  assert.strictEqual((await s({ reading: 'Amp Rec', period: 'monthly', assignees: ['tech1', 'TECH2', 'tech1'] })).auto, 'Amp Rec | Monthly | tech1, tech2');
  assert.strictEqual((await s({ reading: 'Thermo Rec', basis: 'hours', hours: 500, assignees: ['tech1'] })).auto, 'Thermo Rec | 500 h | tech1');
  // a later edit by the technician leaves the rule alone
  assert((await p.call('equipmentSave', { item: { row: a.row, name: 'Pump 1', line: 'L2', no: 'P-1' } })).ok);
  assert.strictEqual((await sup.call('equipment')).equipment[0].auto, 'Thermo Rec | 500 h | tech1');
  assert.strictEqual((await s(null)).auto, '');
});

/* ================= photos ================= */
await test('photos: saved on add, listed by key, follow a renumbered item, need the right', async () => {
  const { sup, as } = await world();
  const a = await sup.call('equipmentSave', { item: { name: 'Shredder', line: 'L1', no: 'SH-1', photo: IMG } });
  let ph = await sup.call('itemPhotos', { kind: 'equipment', key: 'SH-1' });
  assert.deepStrictEqual(Object.keys(ph.photos), ['main']); assert.strictEqual(ph.photos.main.url, IMG);
  assert((await sup.call('itemPhotoSave', { kind: 'equipment', key: 'SH-1', slot: 'extra2', data: IMG })).ok);
  assert.match((await sup.call('itemPhotoSave', { kind: 'equipment', key: 'SH-1', slot: 'side', data: IMG })).error, /slot/);
  assert.match((await sup.call('itemPhotoSave', { kind: 'equipment', key: 'SH-1', slot: 'main', data: 'hello' })).error, /Not an image/);
  assert((await sup.call('equipmentSave', { item: { row: a.row, name: 'Shredder', line: 'L1', no: 'SH-2' } })).ok);
  assert.deepStrictEqual(Object.keys((await sup.call('itemPhotos', { kind: 'equipment', key: 'SH-1' })).photos), []);
  assert.deepStrictEqual(Object.keys((await sup.call('itemPhotos', { kind: 'equipment', key: 'SH-2' })).photos).sort(), ['extra2', 'main']);
  const t = await as('tech1', '2222');
  assert.match((await t.call('itemPhotoSave', { kind: 'equipment', key: 'SH-2', slot: 'main', data: IMG })).error, /permission/);
  const sp = await as('tech2', '2223');
  await denied(setDoc(doc(sp.db, 'photos', 'equipment__SH-2__main'), { kind: 'equipment', key: 'SH-2', slot: 'main', data: IMG, thumb: '', updated: serverTimestamp(), updatedBy: 'tech2' }));
});
await test('photos: the rules refuse oversize, mislabelled or non-image documents', async () => {
  const { sup } = await world();
  const ph = (id, d) => setDoc(doc(sup.db, 'photos', id), Object.assign({ kind: 'equipment', key: 'K', slot: 'main', data: IMG, thumb: '', updated: serverTimestamp(), updatedBy: 'sup' }, d));
  await ph('equipment__K__main', {});
  await denied(ph('equipment__K__main', { data: 'data:image/jpeg;base64,' + 'A'.repeat(1000001) }));
  await denied(ph('equipment__OTHER__main', {}));
  await denied(ph('equipment__K__main', { data: 'javascript:alert(1)' }));
  await denied(ph('equipment__K__main', { updatedBy: 'someoneelse' }));
});

/* ================= spare parts ================= */
await test('spare parts: both kinds, numbers checked, remaining and status worked out', async () => {
  const { sup, as } = await world();
  const s = item => sup.call('spareSave', { item });
  assert.match((await s({ kind: 'electrical', no: 'E-1', desc: 'Relay' })).error, /main photo/);
  assert.match((await s({ kind: 'electrical', no: '', desc: 'Relay', photo: IMG })).error, /part number/);
  assert.match((await s({ kind: 'electrical', no: 'E-1', desc: 'Relay', qty: 'five', photo: IMG })).error, /Quantity must be a number/);
  const e = await s({ kind: 'electrical', no: 'E-1', brand: 'ABB', desc: 'Relay', qty: '1,200', photo: IMG });
  assert(e.ok, JSON.stringify(e)); assert.strictEqual(e.key, 'E-E-1');
  const m = await s({ kind: 'mechanical', no: 'M-7', name: 'Blade', required: '5', available: '6', used: '2', machine: 'Shredder', photo: IMG });
  assert.strictEqual(m.key, 'M-M-7');
  let l = (await sup.call('spares')).spares;
  assert.deepStrictEqual(l.electrical[0], { row: e.row, no: 'E-1', brand: 'ABB', desc: 'Relay', qty: '1200', deleted: false });
  assert.deepStrictEqual(l.mechanical[0], { row: m.row, no: 'M-7', name: 'Blade', required: '5', available: '6', used: '2', remaining: '4', status: 'LOW STOCK', machine: 'Shredder', deleted: false });
  assert((await s({ row: m.row, kind: 'mechanical', no: 'M-7', name: 'Blade', required: '5', available: '9', used: '2' })).ok);
  assert.strictEqual((await sup.call('spares')).spares.mechanical[0].status, 'OK');
  assert.match((await s({ row: e.row, kind: 'mechanical', no: 'E-1', name: 'x' })).error, /Row not found/);
  assert((await sup.call('spareStatus', { kind: 'electrical', row: e.row, status: 'Deleted' })).ok);
  assert.strictEqual((await sup.call('spares')).spares.electrical.length, 0);
  assert.strictEqual((await sup.call('spares', { all: true })).spares.electrical[0].deleted, true);
  const t = await as('tech1', '2222');
  assert.match((await t.call('spares')).error, /access to spare parts/);
  await denied(updateDoc(doc(t.db, 'spares', m.row), { used: 0, updated: serverTimestamp(), updatedBy: 'tech1' }));
  const p = await as('pete', '5555');
  assert((await p.call('spareSave', { item: { row: m.row, kind: 'mechanical', no: 'M-7', name: 'Blade', used: '3' } })).ok);
  // the kind of a part cannot be switched through the database
  const raw = (await getDoc(doc(p.db, 'spares', m.row))).data();
  await denied(setDoc(doc(p.db, 'spares', m.row), Object.assign({}, raw, { kind: 'electrical', updated: serverTimestamp(), updatedBy: 'pete' })));
});

/* ================= moving the basics from the old app ================= */
function exportFromOldApp() {
  // the real Code.gs + export.gs inside the Apps Script mock from ../../test
  const { makeRuntime } = require(path.join(ROOT, 'test', 'gas_mock.js'));
  const tmp = path.join(HERE, '.export-run.gs');
  fs.writeFileSync(tmp, fs.readFileSync(path.join(ROOT, 'Code.gs'), 'utf8') + '\n' + fs.readFileSync(path.join(ROOT, 'firebase', 'export.gs'), 'utf8')
    + '\n;DriveApp.createFile = (n, c) => { globalThis.__file = c; return { getUrl: () => "https://drive/" + n }; };'
    + '\n;globalThis.__exportNow = () => { exportForFirebase(); return globalThis.__file; };');
  const rt = makeRuntime(tmp);
  fs.unlinkSync(tmp);
  const us = rt.addBook('1ohP2VDJitA_ZxiY3Sk6V22Z6yGHZjvgsBg58pMwac_4', 'Users').sheets[0]; us.setName('Users');
  [['User ID', 'Full Name', 'Username', 'PIN', 'Active', 'Role', 'Assigned Equipment', 'Create tasks', 'Edit equipment', 'Edit spare parts'],
   ['U001', 'Muaz', 'muaz', '1111', 'Yes', 'Supervisor', '', 'Yes', 'Yes', 'Yes'],
   ['U002', 'Tom Tech', 'tech1', '2222', 'Yes', 'Mech-Technician', '', 'No', 'No', 'No'],
   ['U003', 'Sparky', 'sparky', '5555', 'Yes', 'Elec-Technician', '', 'No', 'No', 'Yes'],
   ['U004', 'Old Guy', 'old', '6666', 'No', 'Forklift Operator', 'Forklift', 'No', 'No', 'No'],
   ['U005', 'Short Pin', 'short', '12', 'Yes', 'Mech-Technician', '', 'No', 'No', 'No'],
   ['U012', 'Odd Role', 'odd', '7777', 'Yes', 'Cleaner', '', 'No', 'No', 'No']].forEach(r => us.appendRow(r));
  const es = rt.addBook('1sI07XLIaK3yQ2f199dVGX0IvQuRdzMG7L6WYOnXC9k8', 'Equipment').sheets[0];
  [['Equipment Name', 'Equipment Number', 'Line', 'Location', 'Category', 'Record Status', 'Automation task'],
   ['Shredder', 'SH-1', 'L1', 'Hall A', 'Shredder', '', 'Amp Rec | Monthly | tech1'], ['', '', 'Split AC', 'Office', 'AC', '', ''],
   ['Old press', 'OP-1', 'L2', '', '', 'Deleted', '']].forEach(r => es.appendRow(r));
  const sp = rt.addBook('1XtqChR5bn9b0MwW4N3Q85oF8WAxLhIJYJkPhdn5vNzw', 'Inventory');
  const el = sp.sheets[0]; el.id = 816261843; el.setName('Inventory Elct-Spare parts');
  [['#', 'Part/Item No.', 'Brand', 'Description', '# Quantity'], ['1', 'E-100', 'ABB', 'Contactor 24V', '5'], ['2', 'E-200', 'Siemens', 'Relay', '']].forEach(r => el.appendRow(r));
  const me = sp.insertSheet('Mechanical'); me.id = 1717920569;
  [['Part No.', 'Part Name', 'Required Qty', 'Available Qty', 'Used Qty', 'Remaining Qty', 'Status', 'Machine'], ['M-7', 'Shredder blade', '5', '20', '2', '18', 'OK', 'Shredder']].forEach(r => me.appendRow(r));
  // the Amp reading page as the old app keeps it: row 1 dates, row 2 who, readings from row 3, one column per day
  const amp = rt.addBook('1G4j3H4b95Ou12arlp9u9H9Qa_0iaeevcqu1yYINIORQ', 'Instrument Reading').sheets[0]; amp.setName('Amp Rec');
  [['#', 'Cable ID', 'Description', 'Ref Value', '26Nov', '27Nov'], ['', '', '', '', 'tech1', 'tech1'],
   ['S1000 Shredder', '', '', '', '', ''], ['1', 'C-1', 'Main motor', '40 A', '40', '41.5'], ['2', 'C-2', 'Fan', '8 A', '', '8']].forEach(r => amp.appendRow(r));
  const text = rt.api ? vmEval(rt) : null;
  return JSON.parse(text);
}
function vmEval(rt) {
  // makeRuntime exposes doPost only; reach the context through a doPost-free door: the sandbox's globalThis
  return rt.api.doPost.constructor('return globalThis.__exportNow()')();
}

await test('export.gs (real Code.gs in the mock) writes the basics with PINs and computed names', async () => {
  const data = exportFromOldApp();
  assert.strictEqual(data.format, 'holoul-export'); assert.strictEqual(data.version, 1);
  assert.deepStrictEqual(data.users.map(u => u.username), ['muaz', 'tech1', 'sparky', 'old', 'short', 'odd']);
  assert.strictEqual(data.users[0].pin, '1111'); assert.strictEqual(data.users[2].perms.spares, true);
  assert.deepStrictEqual(data.equipment.map(e => e.name), ['Shredder', 'Split AC #1', 'Old press']);
  assert.strictEqual(data.equipment[2].deleted, true);
  assert.strictEqual(data.spares.electrical.length, 2); assert.strictEqual(data.spares.mechanical[0].no, 'M-7');
  assert.deepStrictEqual(data.pages.map(p => p.page), ['Amp Rec']);
  assert.deepStrictEqual(data.pages[0].rows, [{ section: 'S1000 Shredder' }, { row: 4, id: 'C-1', desc: 'Main motor', ref: '40 A' }, { row: 5, id: 'C-2', desc: 'Fan', ref: '8 A' }]);
  assert.strictEqual(data.pages[0].refHeader, 'Ref Value');
  assert.deepStrictEqual(data.pages[0].days, [{ iso: '2026-11-26', values: { 4: '40' } }, { iso: '2026-11-27', values: { 4: '41.5', 5: '8' } }]);
});
await test('import: people sign in with their old PINs, items arrive once, bad rows reported', async () => {
  const data = exportFromOldApp();
  await wipe();
  const sup = device();
  assert((await sup.call('setupFirst', { setup: { name: 'Muaz', username: 'muaz', pin: '1111' } })).ok);
  const steps = [];
  const r = await sup.call('importBasics', { data, progress: s => steps.push(s) });
  assert(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(r.users.added, ['tech1', 'sparky', 'old']);
  assert.deepStrictEqual(r.users.skipped, ['muaz: already here', 'short: PIN is not 4 to 8 digits — add them by hand', 'odd: unknown role "Cleaner"']);
  assert.strictEqual(r.equipment, 3); assert.strictEqual(r.spares, 3); assert(steps.length > 3);
  const t = device();
  assert((await t.call('login', { username: 'tech1', pin: '2222' })).ok);
  assert.match((await device().call('login', { username: 'old', pin: '6666' })).error, /inactive/);
  const s = device(); assert((await s.call('login', { username: 'sparky', pin: '5555' })).ok);
  assert.strictEqual((await s.call('spares')).spares.electrical[1].qty, '');
  const eq = (await sup.call('equipment', { all: true })).equipment;
  assert.deepStrictEqual(eq.map(e => [e.name, e.deleted]), [['Shredder', false], ['Split AC #1', false], ['Old press', true]]);
  assert.strictEqual(eq[0].auto, 'Amp Rec | Monthly | tech1');
  // a new employee continues the numbering after the imported ones
  const n = await sup.call('employeeSave', { employee: { name: 'Next', username: 'next', pin: '1234', role: 'Mech-Technician' } });
  assert.strictEqual(n.id, 'U013');
  // running it again adds nothing
  const again = await sup.call('importBasics', { data });
  assert.deepStrictEqual([again.users.added.length, again.equipment, again.spares], [0, 0, 0]);
  assert.match((await sup.call('importBasics', { data: { format: 'x' } })).error, /not a Holoul export/);
  assert.match((await t.call('importBasics', { data })).error, /Only a supervisor/);
});

console.log(`\n${pass} passed, ${fail} failed`);
failures.forEach(f => console.log(' ✗ ' + f));
process.exit(fail ? 1 : 0);
