// Asking for an account from the sign-in screen; the supervisor approves (role and rights) or declines.
import assert from 'node:assert';
import { world, device, denied, ok, test, finish, doc, setDoc, getDoc, getDocs, collection, serverTimestamp, authSdk } from './helpers.mjs';

const ask = (d, f) => d.call('signupRequest', { request: Object.assign({ name: 'Nour Hassan', username: 'nour', pin: '4321', role: 'Elec-Technician', phone: '0500000000' }, f || {}) });

await test('a new person asks, cannot sign in yet, the supervisor approves, then they sign in', async () => {
  const { sup } = await world();
  const v = device();
  assert.strictEqual(ok(await v.call('signupStatus')).open, true, 'on unless switched off');
  ok(await ask(v));
  assert.match((await v.call('login', { username: 'nour', pin: '4321' })).error, /waiting for the supervisor/);
  assert.match((await v.call('login', { username: 'nour', pin: '9999' })).error, /Wrong username or PIN/);
  const list = ok(await sup.call('signups'));
  assert.deepStrictEqual([list.pending, list.requests[0].username, list.requests[0].role, list.requests[0].phone], [1, 'nour', 'Elec-Technician', '0500000000']);
  ok(await sup.call('signupDecide', { username: 'nour', approve: true, role: 'Mech-Technician', perms: { spares: true } }));
  const r = ok(await v.call('login', { username: 'nour', pin: '4321' }));
  assert.deepStrictEqual([r.user.username, r.user.role, r.user.name], ['nour', 'Mech-Technician', 'Nour Hassan']);
  const emp = ok(await sup.call('employees')).employees.find(e => e.username === 'nour');
  assert.deepStrictEqual([emp.active, emp.perms.spares, emp.perms.tasks], [true, true, false]);
  assert.strictEqual(ok(await sup.call('signups')).pending, 0);
  assert.match((await sup.call('signupDecide', { username: 'nour', approve: false })).error, /already answered/);
  assert.match((await ask(device(), { username: 'nour', pin: '1111' })).error, /already used/);
});
await test('declined: told why; may ask again with the same PIN; others cannot take the name', async () => {
  const { sup } = await world();
  const v = device();
  ok(await ask(v));
  ok(await sup.call('signupDecide', { username: 'nour', approve: false, reason: 'Not on our staff list' }));
  assert.match((await v.call('login', { username: 'nour', pin: '4321' })).error, /declined: Not on our staff list/);
  assert.match((await ask(device(), { pin: '5555' })).error, /already used/, 'someone else, another PIN');
  ok(await ask(device(), { note: 'I started on Sunday' }));
  const r = ok(await sup.call('signups')).requests[0];
  assert.deepStrictEqual([r.status, r.note], ['Pending', 'I started on Sunday']);
});
await test('checks: existing usernames, bad PIN / name / job, switched off, before setup', async () => {
  const { sup } = await world();
  const v = device();
  assert.match((await ask(v, { username: 'tech1' })).error, /already used/);
  assert.match((await ask(v, { pin: '12' })).error, /PIN/);
  assert.match((await ask(v, { name: 'A' })).error, /full name/);
  assert.match((await ask(v, { role: 'King' })).error, /job/);
  assert.match((await ask(v, { username: 'a b' })).error, /Username/);
  ok(await sup.call('settingsSave', { settings: { signupOpen: false } }));
  assert.strictEqual(ok(await sup.call('settings')).signupOpen, false);
  assert.strictEqual(ok(await v.call('signupStatus')).open, false);
  assert.match((await ask(v)).error, /switched off/);
  ok(await sup.call('settingsSave', { settings: { signupOpen: true } }));
  ok(await ask(v));
  const tech = device(); ok(await tech.call('login', { username: 'tech1', pin: '2222' }));
  assert.match((await tech.call('signups')).error, /Only a supervisor/);
  assert.match((await tech.call('signupDecide', { username: 'nour', approve: true })).error, /Only a supervisor/);
});
await test('raw: a request holder gets nothing else, cannot approve themself or write someone else\'s request', async () => {
  const { sup } = await world();
  const v = device();
  ok(await ask(v));
  await authSdk.signInWithEmailAndPassword(v.auth, 'nour@g1.holoul.app', 'holoul-4321');
  await denied(getDocs(collection(v.db, 'equipment')));
  await denied(getDocs(collection(v.db, 'signups')));
  const mine = (await getDoc(doc(v.db, 'signups', 'nour'))).data();
  await denied(setDoc(doc(v.db, 'signups', 'nour'), Object.assign({}, mine, { status: 'Approved' })));
  await denied(setDoc(doc(v.db, 'users', 'nour'), { id: 'U099', name: 'Nour', username: 'nour', role: 'Supervisor', equipment: '', active: true,
    perms: {}, uid: v.auth.currentUser.uid, gen: 1, updated: serverTimestamp(), updatedBy: 'nour' }));
  await denied(setDoc(doc(v.db, 'logins', 'nour'), { gen: 1 }));
  await denied(setDoc(doc(v.db, 'signups', 'other'), Object.assign({}, mine, { username: 'other', at: serverTimestamp() })));
  await authSdk.signOut(v.auth);
  // a supervisor cannot approve a request onto a different account
  const s = (await getDoc(doc(sup.db, 'signups', 'nour'))).data();
  await denied(setDoc(doc(sup.db, 'signups', 'nour'), Object.assign({}, s, { status: 'Approved', decidedBy: 'sup' })));
});

finish('account requests');
