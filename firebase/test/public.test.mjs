// Phase 6: the public fault form (reachable by QR, no account) and the push actions on Spark.
import assert from 'node:assert';
import { world, device, denied, ok, test, finish, IMG, doc, setDoc, getDoc, getDocs, collection, serverTimestamp, fsSdk } from './helpers.mjs';

const report = (d, f) => d.call('publicReport', Object.assign({ assetNo: 'SH-1', title: 'Smoke from the motor' }, f || {}));
const on = sup => sup.call('settingsSave', { settings: { publicForm: true } });
const H = () => Math.floor(Date.now() / 3600000), hour = () => 'h' + H();

await test('switched off: the form answers nothing', async () => {
  await world();
  const v = device();   // a phone that is not signed in
  assert.match((await v.call('publicAsset', { no: 'SH-1' })).error, /switched off/);
  assert.match((await report(v)).error, /switched off/);
});
await test('switched on: a visitor finds a machine by its number and reports a fault', async () => {
  const { sup } = await world();
  ok(await on(sup));
  const v = device();
  assert.deepStrictEqual(ok(await v.call('publicAsset', { no: 'SH-1' })).asset, { no: 'SH-1', name: 'Shredder', line: 'L1' });
  assert.match((await v.call('publicAsset', { no: 'NOPE' })).error, /Machine not found/);
  assert.match((await report(v, { title: 'hi' })).error, /few words/);
  assert.match((await report(v, { assetNo: '', asset: 'x' })).error, /which machine/);
  const r = ok(await report(v, { urgency: 'Urgent', name: 'Driver Ali', details: 'black smoke' }));
  assert.strictEqual(r.id, 'R-0001');
  const req = ok(await sup.call('requestList')).requests[0];
  assert.deepStrictEqual([req.id, req.by, req.name, req.asset, req.assetNo, req.urgency, req.status], ['R-0001', '(public)', 'Driver Ali', 'Shredder', 'SH-1', 'Normal', 'Pending']);
  assert.strictEqual(ok(await sup.call('settings')).publicPending, 1);
  // a machine typed by name (no number) works too
  assert.strictEqual(ok(await report(v, { assetNo: '', asset: 'Forklift 2' })).id, 'R-0002');
  // the bot trap: looks fine, stores nothing
  assert.strictEqual(ok(await report(v, { website: 'http://spam' })).id, 'R-0000');
  assert.strictEqual(ok(await sup.call('requestList')).requests.length, 2);
  // the supervisor answers it like any request
  ok(await sup.call('requestDecide', { id: 'R-0001', decision: 'approve', assignee: 'tech1' }));
});
await test('the public machine list follows the equipment: renumbered, deleted, restored', async () => {
  const { sup } = await world();
  ok(await on(sup));
  const v = device();
  const eq = ok(await sup.call('equipment')).equipment.find(e => e.no === 'SH-1');
  ok(await sup.call('equipmentSave', { item: { row: eq.row, name: 'Shredder', line: 'L1', no: 'SH-9' } }));
  assert.match((await v.call('publicAsset', { no: 'SH-1' })).error, /not found/);
  ok(await v.call('publicAsset', { no: 'SH-9' }));
  ok(await sup.call('equipmentStatus', { row: eq.row, status: 'Deleted' }));
  assert.match((await v.call('publicAsset', { no: 'SH-9' })).error, /not found/);
  ok(await sup.call('equipmentStatus', { row: eq.row, status: 'Active' }));
  ok(await v.call('publicAsset', { no: 'SH-9' }));
  await denied(getDocs(collection(v.db, 'publicAssets')));          // one at a time, never the whole list
});
await test('limits: 4 an hour per machine, then a polite refusal', async () => {
  const { sup } = await world();
  ok(await on(sup));
  const v = device();
  for (let i = 0; i < 4; i++) ok(await report(v, { title: 'Report number ' + i }));
  assert.match((await report(v)).error, /Too many reports right now/);
  // straight to the database: a 5th for the same machine is refused by the rules too
  const H = Math.floor(Date.now() / 3600000), b = fsSdk.writeBatch(v.db);
  b.set(doc(v.db, 'counters', 'requests'), { n: 5 });
  b.set(doc(v.db, 'requests', 'R-0005'), { id: 'R-0005', created: 'x', by: '(public)', name: 'X', title: 'Fifth report', details: '', assetNo: 'SH-1', asset: 'Shredder',
    urgency: 'Normal', photo: '', status: 'Pending', decidedBy: '', decided: '', note: '', order: '', assetKey: 'SH-1', hour: H, createdAt: serverTimestamp() });
  b.set(doc(v.db, 'publicRate', 'h' + H), { n: 5, hour: H });
  b.set(doc(v.db, 'publicRate', 'h' + H + '_SH-1'), { n: 5, hour: H });
  await denied(b.commit());
  ok(await report(v, { assetNo: 'BC-16' }));                        // another machine is still fine
  assert.strictEqual(ok(await sup.call('requestList')).requests.length, 5);
});
await test('limits: 20 an hour in all', async () => {
  const { sup } = await world();
  ok(await on(sup));
  const v = device();
  for (let i = 0; i < 20; i++) ok(await report(v, { assetNo: '', asset: 'Machine ' + i }));
  assert.match((await report(v, { assetNo: '', asset: 'Machine 99' })).error, /Too many reports/);
  // and straight to the database: the 21st is refused by the rules too
  const H = Math.floor(Date.now() / 3600000), b = fsSdk.writeBatch(v.db);
  b.set(doc(v.db, 'counters', 'requests'), { n: 21 });
  b.set(doc(v.db, 'requests', 'R-0021'), { id: 'R-0021', created: 'x', by: '(public)', name: 'X', title: 'One more report', details: '', assetNo: '', asset: 'Machine 99',
    urgency: 'Normal', photo: '', status: 'Pending', decidedBy: '', decided: '', note: '', order: '', assetKey: 'machine 99', hour: H, createdAt: serverTimestamp() });
  b.set(doc(v.db, 'publicRate', 'h' + H), { n: 21, hour: H });
  b.set(doc(v.db, 'publicRate', 'h' + H + '_machine 99'), { n: 1, hour: H });
  await denied(b.commit());
  await denied(setDoc(doc(v.db, 'publicRate', 'h' + H), { n: 0, hour: H }));   // nor can the hour's counter be set back
});
await test('form (raw): no Urgent, no skipped counters, no hiding a report from the limits, nothing while off', async () => {
  const { sup } = await world();
  ok(await on(sup));
  const v = device();
  const req = (id, o) => Object.assign({ id, created: 'x', by: '(public)', name: 'X', title: 'Broken belt', details: '', assetNo: '', asset: 'Belt', urgency: 'Normal',
    photo: '', status: 'Pending', decidedBy: '', decided: '', note: '', order: '', assetKey: 'belt', hour: H(), createdAt: serverTimestamp() }, o || {});
  const send = (n, o, rate) => {
    const b = fsSdk.writeBatch(v.db), id = 'R-' + String(n).padStart(4, '0');
    b.set(doc(v.db, 'counters', 'requests'), { n });
    b.set(doc(v.db, 'requests', id), req(id, o));
    if (rate !== false) { b.set(doc(v.db, 'publicRate', hour()), { n: 1, hour: H() }); b.set(doc(v.db, 'publicRate', hour() + '_' + ((o && o.assetKey) || 'belt')), { n: 1, hour: H() }); }
    return b.commit();
  };
  await denied(send(1, { urgency: 'Urgent' }));
  await denied(send(1, { status: 'Approved' }));
  await denied(send(1, { by: 'sup' }));
  await denied(send(1, {}, false));                                 // not counted
  await denied(send(5, {}));                                        // counter jumps
  {                                                                 // counter right, but the report has another number
    const b = fsSdk.writeBatch(v.db);
    b.set(doc(v.db, 'counters', 'requests'), { n: 1 });
    b.set(doc(v.db, 'requests', 'R-0009'), req('R-0009'));
    b.set(doc(v.db, 'publicRate', hour()), { n: 1, hour: H() }); b.set(doc(v.db, 'publicRate', hour() + '_belt'), { n: 1, hour: H() });
    await denied(b.commit());
  }
  await denied(send(1, { photo: 'https://x' }));
  // another hour (to start the limits from zero) is refused: the hour must be the server's
  {
    const old = H() - 3, b = fsSdk.writeBatch(v.db);
    b.set(doc(v.db, 'counters', 'requests'), { n: 1 });
    b.set(doc(v.db, 'requests', 'R-0001'), req('R-0001', { hour: old }));
    b.set(doc(v.db, 'publicRate', 'h' + old), { n: 1, hour: old });
    b.set(doc(v.db, 'publicRate', 'h' + old + '_belt'), { n: 1, hour: old });
    await denied(b.commit());
  }
  await send(1, {});                                                // the honest one passes
  await denied(getDoc(doc(v.db, 'settings', 'app')));               // the rates stay private
  await denied(getDocs(collection(v.db, 'requests')));              // a visitor reads no requests
  await denied(setDoc(doc(v.db, 'public', 'form'), { on: false }));
  const tech = device(); ok(await tech.call('login', { username: 'tech1', pin: '2222' }));
  await denied(setDoc(doc(tech.db, 'public', 'form'), { on: false }));   // nor a signed-in technician
  // switched off: nothing, even with a perfect write
  ok(await sup.call('settingsSave', { settings: { publicForm: false } }));
  await denied(send(2, {}));
  await denied(setDoc(doc(v.db, 'counters', 'requests'), { n: 2 }));   // not even the numbering moves
});
await test('push actions answer politely on Spark', async () => {
  const { as } = await world();
  const t = await as('tech1', '2222');
  assert.match((await t.call('pushSubscribe', { sub: {} })).error, /not available in this version/);
  assert.deepStrictEqual(ok(await t.call('pushTest')), { ok: true, devices: 0, sent: 0 });
  ok(await t.call('pushUnsubscribe', { endpoint: 'x' }));
  assert.strictEqual(ok(await t.call('getAll')).pushKey, '', 'no push key: the app hides the notifications switch');
});

finish('public form');
