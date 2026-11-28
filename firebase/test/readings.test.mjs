// Phase 3: reading pages, daily checks, meters, failure causes, downtime, reading limits.
import assert from 'node:assert';
import { world, device, denied, ok, test, finish, IMG, doc, setDoc, getDoc, getDocs, collection, updateDoc, serverTimestamp, fsSdk } from './helpers.mjs';

const TZ = 'Asia/Riyadh';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const back = n => new Date(new Date(today() + 'T09:00:00Z').getTime() - n * 864e5).toISOString().slice(0, 10);

const AMP_ROWS = [{ section: 'S1000 Shredder' }, { row: 4, id: 'C-1', desc: 'Main motor', ref: '40 A' }, { row: 5, id: 'C-2', desc: 'Fan', ref: '8 A' },
                  { section: 'S2000 Conveyor' }, { row: 7, id: 'C-3', desc: 'Belt motor', ref: '12 A' }];
const BOBCAT = { type: 'Bobcat', units: ['BC1', 'BC2'], items: [
  { section: 'Engine', item: 'Oil level', input: 'check' }, { section: 'Engine', item: 'Hour Meter Reading', input: 'reading', photo: 'optional' },
  { section: 'Safety', item: 'Fire extinguisher', input: 'check', weekly: true }] };

/** The world, plus an Amp page, a Bobcat checklist, and a BC1 asset. */
async function plant() {
  const W = await world();
  ok(await W.sup.call('pageSave', { page: { page: 'Amp Rec', refHeader: 'Ref A', rows: AMP_ROWS } }));
  ok(await W.sup.call('checklistSave', { checklist: BOBCAT }));
  ok(await W.sup.call('equipmentSave', { item: { name: 'Bobcat 1', line: 'Yard', no: 'BC1', photo: IMG } }));
  return W;
}
const read = (d, row, value, date) => d.call('saveReading', { sheet: 'Amp Rec', row, value, date });
const goodCheck = (extra) => ({ answers: Object.assign({ 'Oil level': { v: 'ok' }, 'Hour Meter Reading': { value: '1520' } }, extra || {}) });

/* ---------- reading pages ---------- */
await test('page: supervisor sets the rows; the page opens empty for the day', async () => {
  const { sup, as } = await plant();
  const t = await as('tech1', '2222');
  assert.match((await t.call('pageSave', { page: { page: 'Amp Rec', rows: AMP_ROWS } })).error, /Only a supervisor/);
  assert.match((await sup.call('pageSave', { page: { page: 'Amp Rec', rows: [{ row: 4 }, { row: 4 }] } })).error, /used twice/);
  assert.match((await sup.call('pageSave', { page: { page: 'Amp Rec', rows: [{ id: 'x' }] } })).error, /row number/);
  assert.match((await sup.call('pageSave', { page: { page: 'Oil Rec', rows: AMP_ROWS } })).error, /reading page/);
  const p = ok(await t.call('getSheet', { sheet: 'Amp Rec' }));
  assert.deepStrictEqual([p.sheet, p.layout, p.iso, p.refHeader, p.column, p.checkedBy, p.completed], ['Amp Rec', 'list', today(), 'Ref A', null, '', null]);
  assert.match(p.date, /^[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2} \d{4}$/);
  assert.deepStrictEqual(p.rows.map(r => r.section || r.id + '=' + r.value), ['S1000 Shredder', 'C-1=', 'C-2=', 'S2000 Conveyor', 'C-3=']);
  assert.match((await t.call('getSheet', { sheet: 'Thermo Rec' })).error, /not set up yet/);
  const skid = await as('skid', '3333');
  assert.match((await skid.call('getSheet', { sheet: 'Amp Rec' })).error, /access to Amp Rec/);
});
await test('readings: saved into the day, two people on one day, dates checked', async () => {
  const { as } = await plant();
  const t1 = await as('tech1', '2222'), t2 = await as('tech2', '2223');
  const r = ok(await read(t1, 4, ' 41,5 '));
  assert.deepStrictEqual([r.row, r.value, r.date], [4, '41,5', today()]);
  ok(await read(t2, 7, '12'));
  ok(await read(t1, 5, '8.1'));
  const p = ok(await t2.call('getSheet', { sheet: 'Amp Rec' }));
  assert.deepStrictEqual(p.rows.filter(x => x.row).map(x => x.value), ['41,5', '8.1', '12']);
  assert.strictEqual(p.checkedBy, 'tech1, tech2'); assert.strictEqual(p.column, today());
  assert.match((await read(t1, 6, '1')).error, /Invalid row/);
  assert.match((await read(t1, 4, '1', back(8))).error, /more than 7 days old/);
  assert.strictEqual(ok(await read(t1, 4, '40', '2099-01-01')).date, today(), 'a day in the future is today');
  ok(await read(t1, 4, '39', back(2)));
  assert.strictEqual(ok(await t1.call('getSheet', { sheet: 'Amp Rec', date: back(2) })).rows[1].value, '39');
  ok(await read(t1, 4, ''));   // clearing a value
  assert.strictEqual(ok(await t1.call('getSheet', { sheet: 'Amp Rec' })).rows[1].value, '');
});
await test('readings (raw): no access, rows that are not on the page, other names, old days are refused', async () => {
  const { as } = await plant();
  const t1 = await as('tech1', '2222'), skid = await as('skid', '3333');
  const day = (iso, values, by) => ({ page: 'Amp Rec', iso, values, by, updatedAt: serverTimestamp() });
  await setDoc(doc(t1.db, 'readings', 'Amp Rec__' + today()), day(today(), { 4: '40' }, ['tech1']));
  await denied(setDoc(doc(skid.db, 'readings', 'Amp Rec__' + today()), day(today(), { 4: '1' }, ['skid'])));
  await denied(setDoc(doc(skid.db, 'readings', 'Amp Rec__' + back(3)), day(back(3), { 4: '1' }, ['skid'])));   // a new day: still not theirs
  await denied(setDoc(doc(t1.db, 'readings', 'Amp Rec__' + today()), day(today(), { 4: '40', 99: '1' }, ['tech1'])));
  await denied(setDoc(doc(t1.db, 'readings', 'Amp Rec__' + today()), day(today(), { 4: '40' }, ['tech2'])));
  await denied(setDoc(doc(t1.db, 'readings', 'Amp Rec__' + back(1)), day(back(1), { 4: '40' }, ['tech2'])));   // a new day, someone else's name
  await denied(setDoc(doc(t1.db, 'readings', 'Amp Rec__' + back(20)), day(back(20), { 4: '40' }, ['tech1'])));
  await denied(setDoc(doc(t1.db, 'readings', 'Amp Rec__x'), day(today(), { 4: '40' }, ['tech1'])));
  await denied(getDocs(collection(skid.db, 'readings')));
  await denied(setDoc(doc(t1.db, 'pages', 'Amp Rec'), { page: 'Amp Rec', layout: 'list', refHeader: '', rows: [], rowIds: [], updated: serverTimestamp(), updatedBy: 'tech1' }));
});
await test('odd readings: the last days give the usual range; limits come with the page', async () => {
  const { sup, as } = await plant();
  const t = await as('tech1', '2222');
  ok(await read(t, 4, '40', back(3))); ok(await read(t, 4, '42', back(2)));
  let p = ok(await t.call('getSheet', { sheet: 'Amp Rec' }));
  assert.strictEqual(p.rows[1].usual, undefined, 'two days are not enough');
  ok(await read(t, 4, '41', back(1))); ok(await read(t, 5, '8', back(1)));
  ok(await sup.call('limitSave', { limit: { page: 'Amp Rec', row: 4, label: 'Main motor', max: '45', assignee: 'tech2' } }));
  p = ok(await t.call('getSheet', { sheet: 'Amp Rec' }));
  assert.deepStrictEqual(p.rows[1].usual, { lo: 40, hi: 42, med: 41, n: 3 });
  assert.deepStrictEqual(p.rows[1].limit, { min: null, max: 45 });
  assert.strictEqual(p.rows[2].usual, undefined, 'one reading is not a pattern');
});
await test('complete: counts what was filled; sending again updates it', async () => {
  const { as } = await plant();
  const t = await as('tech1', '2222');
  ok(await read(t, 4, '40'));
  let c = ok(await t.call('complete', { sheet: 'Amp Rec' }));
  assert.deepStrictEqual([c.filled, c.total, c.completed.by, c.completed.filled], [1, 3, 'Tom Tech', '1']);
  ok(await read(t, 7, '12'));
  c = ok(await t.call('complete', { sheet: 'Amp Rec' }));
  assert.strictEqual(c.filled, 2);
  assert.deepStrictEqual(ok(await (await as('tech2', '2223')).call('getSheet', { sheet: 'Amp Rec' })).completed.filled, '2');
});

/* ---------- limits ---------- */
await test('limits: supervisor sets them; a reading outside makes one work order until it is finished', async () => {
  const { sup, as } = await plant();
  const L = l => sup.call('limitSave', { limit: Object.assign({ page: 'Amp Rec', row: 4, label: 'Main motor', assignee: 'tech2' }, l) });
  assert.match((await L({})).error, /minimum, a maximum/);
  assert.match((await L({ min: '9', max: '3' })).error, /higher than the maximum/);
  assert.match((await L({ max: 'lots' })).error, /must be numbers/);
  assert.match((await L({ max: '45', assignee: 'ops' })).error, /who gets the work order/);
  const a = ok(await L({ min: '30', max: '45', priority: 'Urgent' }));
  assert.strictEqual(a.limit.id, 'LM-001');
  assert.match((await L({ max: '50' })).error, /already has a limit/);
  const t1 = await as('tech1', '2222'), t2 = await as('tech2', '2223');
  assert.match((await t1.call('limits')).error, /Only a supervisor/);
  assert.strictEqual(ok(await read(t1, 4, '44')).limitTask, '');
  const hi = ok(await read(t1, 4, '47.5'));
  assert.strictEqual(hi.limitTask, 'T-0001');
  const task = ok(await t2.call('myTasks')).tasks[0];
  assert.deepStrictEqual([task.title, task.source, task.priority, task.creatorName, task.link], ['Amp Rec: Main motor = 47.5', 'Limit', 'Urgent', 'Automation', 'Amp Rec']);
  assert.match(task.details, /above the maximum 45/);
  assert.strictEqual(ok(await read(t1, 4, '20')).limitTask, 'T-0001', 'still open: no second work order');
  const pete = await as('pete', '5555');   // another technician, who neither made nor holds it, sees it is open
  assert.strictEqual(ok(await read(pete, 4, '21')).limitTask, 'T-0001');
  assert.strictEqual(ok(await sup.call('limits')).limits[0].openTask, 'T-0001');
  ok(await t2.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'cleaned the fan' }));
  assert.strictEqual(ok(await read(t1, 4, '10')).limitTask, 'T-0002');
  assert.match((await (await as('tech2', '2223')).call('myTasks')).tasks.map(x => x.details).join('|'), /below the minimum 30/);
  // switched off: no more work orders
  ok(await L({ id: 'LM-001', min: '30', max: '45', active: false }));
  ok(await sup.call('taskEdit', { task: { id: 'T-0002', status: 'Cancelled' } }));
  assert.strictEqual(ok(await read(t1, 4, '99')).limitTask, '');
  ok(await sup.call('limitSave', { limit: { id: 'LM-001', remove: true } }));
  assert.strictEqual(ok(await sup.call('limits')).limits.length, 0);
});
await test('limits (raw): nobody makes a "limit" work order or relinks a limit by hand', async () => {
  const { sup, as } = await plant();
  ok(await sup.call('limitSave', { limit: { page: 'Amp Rec', row: 4, label: 'Main motor', max: '45', assignee: 'tech2' } }));
  const t1 = await as('tech1', '2222');
  ok(await read(t1, 4, '50'));
  const base = (await getDoc(doc(t1.db, 'tasks', 'T-0001'))).data();
  const fake = Object.assign({}, base, { id: 'T-0050', title: 'Anything I like', updatedAt: serverTimestamp(), updatedBy: 'tech1', createdBy: 'tech1' });
  await denied(setDoc(doc(t1.db, 'tasks', 'T-0050'), fake));                                  // the limit does not name it
  await denied(updateDoc(doc(t1.db, 'limits', 'LM-001'), { openTask: '' }));                  // the open one is not finished
  // a second, properly linked work order while the first one is still open
  const b = fsSdk.writeBatch(t1.db);
  b.set(doc(t1.db, 'tasks', 'T-0060'), Object.assign({}, fake, { id: 'T-0060', title: base.title }));
  b.update(doc(t1.db, 'limits', 'LM-001'), { openTask: 'T-0060' });
  await denied(b.commit());
  await denied(updateDoc(doc(t1.db, 'limits', 'LM-001'), { max: '999' }));
  const skid = await as('skid', '3333');
  await denied(getDoc(doc(skid.db, 'tasks', 'T-0001')));                                      // operators do not take readings
});

/* ---------- daily checks ---------- */
await test('checklist: supervisor sets items and units; unit names are checked', async () => {
  const { sup, as } = await plant();
  assert.match((await sup.call('checklistSave', { checklist: Object.assign({}, BOBCAT, { units: ['A/1'] }) })).error, /cannot contain/);
  assert.match((await sup.call('checklistSave', { checklist: { type: 'Crane', items: BOBCAT.items, units: ['x'] } })).error, /Forklift or Bobcat/);
  assert.match((await sup.call('checklistSave', { checklist: { type: 'Bobcat', items: [{ item: 'a' }, { item: 'A' }], units: ['x'] } })).error, /twice/);
  assert.match((await (await as('skid', '3333')).call('checklistSave', { checklist: BOBCAT })).error, /Only a supervisor/);
  const skid = await as('skid', '3333');
  const c = ok(await skid.call('getChecklist', { type: 'Bobcat' }));
  assert.deepStrictEqual([c.unit, c.units, c.items.length, c.todayEntry], ['BC1', ['BC1', 'BC2'], 3, null]);
  assert.deepStrictEqual(c.items[2], { section: 'Safety', item: 'Fire extinguisher', input: 'check', weekly: true, photo: 'no' });
  assert.strictEqual(ok(await skid.call('getChecklist', { type: 'Bobcat', unit: 'BC2' })).unit, 'BC2');
  assert.match((await skid.call('getChecklist', { type: 'Forklift' })).error, /access to Forklift/);
  assert.match((await (await as('tech1', '2222')).call('getChecklist', { type: 'Bobcat' })).error, /access to Bobcat/);
});
await test('daily check: everything asked for, saved once per unit and day, readings and weekly items remembered', async () => {
  const { as } = await plant();
  const skid = await as('skid', '3333');
  const s = (data, extra) => skid.call('submitCheck', Object.assign({ type: 'Bobcat', unit: 'BC1', data }, extra || {}));
  assert.match((await s({ answers: {} })).error, /Please complete: Oil level, Hour Meter Reading/);
  assert.match((await s(goodCheck({ 'Oil level': { v: 'fault' } }))).error, /Oil level \(describe the fault\)/);
  assert.match((await s(goodCheck(), { unit: 'BC9' })).error, /Unknown unit/);
  ok(await s(goodCheck({ 'Fire extinguisher': { v: 'ok' } }), { date: back(2) }));
  ok(await s(goodCheck({ 'Hour Meter Reading': { value: '1530' } }), { date: back(1) }));
  const r = ok(await s(goodCheck({ 'Hour Meter Reading': { value: '1541' } })));
  assert.deepStrictEqual([r.status, r.faults, r.faultTask, r.by, r.date], ['OK', 0, '', 'Sid Skid', today()]);
  ok(await s(goodCheck({ 'Hour Meter Reading': { value: '1542' } })));   // the same day again: one entry
  const c = ok(await skid.call('getChecklist', { type: 'Bobcat', unit: 'BC1' }));
  assert.deepStrictEqual(c.todayEntry.values, { 'Oil level': '✓', 'Hour Meter Reading': '1542', 'Fire extinguisher': '' });
  assert.deepStrictEqual(c.last['Hour Meter Reading'], { value: '1530', date: back(1), by: 'Sid Skid' });
  assert.strictEqual(c.weeklyLast['Fire extinguisher'], back(2));
  const sup = device(); ok(await sup.call('login', { username: 'sup', pin: '1111' }));
  assert.strictEqual((await getDocs(collection(sup.db, 'checks'))).size, 3);
});
await test('daily check with a fault: one work order for the supervisor, kept when the check is sent again', async () => {
  const { sup, as } = await plant();
  const skid = await as('skid', '3333');
  const ph = ok(await skid.call('uploadPhoto', { type: 'Bobcat', unit: 'BC1', kind: 'Oil level', data: IMG }));
  const r = ok(await skid.call('submitCheck', { type: 'Bobcat', unit: 'BC1', data: goodCheck({ 'Oil level': { v: 'fault', note: 'leaking', photo: ph.url } }) }));
  assert.deepStrictEqual([r.status, r.faults, r.faultTask], ['Action required (1)', 1, 'T-0001']);
  const t = ok(await sup.call('myTasks')).tasks[0];
  assert.deepStrictEqual([t.title, t.assignee, t.priority, t.source, t.link, t.category], ['Fault: Bobcat BC1 · ' + today(), 'sup', 'High', 'Check', 'Bobcat', 'Other']);
  assert.match(t.details, /^Oil level: leaking \(photo: fbphoto:.*\)\n\(Found by Sid Skid\)$/);
  assert.deepStrictEqual(ok(await sup.call('pushInbox')).messages.map(m => [m.kind, m.id]), [['assigned', 'T-0001']]);
  const again = ok(await skid.call('submitCheck', { type: 'Bobcat', unit: 'BC1', data: goodCheck({ 'Oil level': { v: 'fault', note: 'leaking more' } }) }));
  assert.strictEqual(again.faultTask, 'T-0001');
  assert.strictEqual(ok(await sup.call('myTasks')).tasks.length, 1);
});
await test('daily checks (raw): only the operator of that equipment, only listed units, only their own name', async () => {
  const { sup, as } = await plant();
  ok(await sup.call('checklistSave', { checklist: { type: 'Forklift', items: BOBCAT.items, units: ['F1'] } }));   // a real unit, not his
  const skid = await as('skid', '3333'), t1 = await as('tech1', '2222');
  const c = (unit, by, type) => ({ type: type || 'Bobcat', unit, iso: today(), at: 'x', by, userId: '4', operator: 'S', status: 'OK', faults: '',
                                    values: {}, answers: {}, faultTask: '', updatedAt: serverTimestamp() });
  await setDoc(doc(skid.db, 'checks', 'Bobcat__BC2__' + today()), c('BC2', 'skid'));
  await denied(setDoc(doc(skid.db, 'checks', 'Bobcat__BC9__' + today()), c('BC9', 'skid')));
  await denied(setDoc(doc(skid.db, 'checks', 'Bobcat__BC2__' + today()), c('BC2', 'tech1')));
  await denied(setDoc(doc(t1.db, 'checks', 'Bobcat__BC2__' + today()), c('BC2', 'tech1')));
  await denied(setDoc(doc(skid.db, 'checks', 'Forklift__F1__' + today()), c('F1', 'skid', 'Forklift')));
  await denied(getDocs(collection(t1.db, 'checks')));
  // an operator's fault work order can only go to a supervisor, about their own equipment
  const base = { id: 'T-0077', created: 'x', createdBy: 'skid', creatorName: 'S', assignee: 'tech1', assigneeName: 'T', title: 'Fault: Bobcat BC1', details: '',
    equipment: 'BC1', priority: 'High', due: '', link: 'Bobcat', status: 'Open', started: '', done: '', doneNote: '', donePhoto: '', equipmentNo: '', line: '',
    location: '', category: 'Other', needNote: false, needPhoto: false, approval: '', approvalBy: '', hours: '', source: 'Check', assets: [], assetNos: [],
    needSignature: false, signed: false, signedName: '', procedure: '', mentioned: [], limitId: '', updated: 'x', updatedAt: serverTimestamp(), updatedBy: 'skid' };
  await denied(setDoc(doc(skid.db, 'tasks', 'T-0077'), base));
  await denied(setDoc(doc(skid.db, 'tasks', 'T-0077'), Object.assign({}, base, { assignee: 'sup', title: 'Do my homework' })));
  await denied(setDoc(doc(skid.db, 'tasks', 'T-0077'), Object.assign({}, base, { assignee: 'sup', link: 'Forklift', title: 'Fault: Forklift' })));
  await setDoc(doc(skid.db, 'tasks', 'T-0077'), Object.assign({}, base, { assignee: 'sup' }));
  assert(ok(await sup.call('myTasks')).tasks.some(t => t.id === 'T-0077'));
});

/* ---------- getAll and queued changes ---------- */
await test('getAll gives every page the person can open', async () => {
  const { as } = await plant();
  const t = ok(await (await as('tech1', '2222')).call('getAll'));
  assert.deepStrictEqual(Object.keys(t.pages), ['Amp Rec', 'Vibration Rec', 'Thermo Rec']);
  assert.strictEqual(t.pages['Amp Rec'].ok, true); assert.match(t.pages['Thermo Rec'].error, /not set up yet/);
  const s = ok(await (await as('skid', '3333')).call('getAll'));
  assert.deepStrictEqual([s.pages.Bobcat.checklist, s.pages.Bobcat.defaultUnit, Object.keys(s.pages.Bobcat.units)], [true, 'BC1', ['BC1', 'BC2']]);
});
await test('sync: readings, complete and checks queued on the phone arrive together', async () => {
  const { as } = await plant();
  const t = await as('tech1', '2222'), skid = await as('skid', '3333');
  const r = ok(await t.call('sync', { ops: [
    { id: 'a', action: 'saveReading', sheet: 'Amp Rec', row: 4, value: '40', date: back(1) },
    { id: 'b', action: 'saveReading', sheet: 'Amp Rec', row: 99, value: '1' },
    { id: 'c', action: 'complete', sheet: 'Amp Rec', date: back(1) }] }));
  assert.deepStrictEqual(r.results.map(x => [x.id, x.ok]), [['a', true], ['b', false], ['c', true]]);
  assert.strictEqual(r.results[2].filled, 1);
  const s = ok(await skid.call('sync', { ops: [{ id: 'd', action: 'submitCheck', type: 'Bobcat', unit: 'BC2', data: goodCheck() }] }));
  assert.strictEqual(s.results[0].status, 'OK');
});
await test('offline: a reading is kept on the phone and arrives later', async () => {
  const { as } = await plant();
  const t = await as('tech1', '2222'), t2 = await as('tech2', '2223');
  ok(await t.call('getSheet', { sheet: 'Amp Rec' }));
  await fsSdk.disableNetwork(t.db);
  let settled = false;
  const p = read(t, 7, '13').then(r => { settled = true; return r; });
  await new Promise(r => setTimeout(r, 1500));
  assert.strictEqual(settled, false);
  await fsSdk.enableNetwork(t.db);
  ok(await p);
  assert.strictEqual(ok(await t2.call('getSheet', { sheet: 'Amp Rec' })).rows[4].value, '13');
});

/* ---------- meters ---------- */
await test('meters: running hours only go up (unless replaced); other meters may go down; daily checks count too', async () => {
  const { sup, as } = await plant();
  const m = (d, f) => d.call('meterAdd', { meter: Object.assign({ no: 'SH-1' }, f) });
  assert.match((await m(await as('tech1', '2222'), { reading: '10' })).error, /access to equipment/);
  assert.match((await m(sup, { no: 'NOPE', reading: '10' })).error, /has a number/);
  assert.match((await m(sup, { reading: 'ten' })).error, /in hours/);
  assert.deepStrictEqual(ok(await m(sup, { reading: '1200' })), { ok: true, last: 1200, previous: null, meter: 'Running hours' });
  assert.match((await m(sup, { reading: '1100' })).error, /Lower than the last reading \(1200\)/);
  assert.strictEqual(ok(await m(sup, { reading: '5', replaced: true })).previous, 1200);
  ok(await m(sup, { name: 'Oil pressure', unit: 'bar', reading: '4.5' }));
  ok(await m(sup, { name: 'Oil pressure', unit: 'bar', reading: '3.9' }));
  const l = ok(await sup.call('meterList', { no: 'SH-1' }));
  assert.deepStrictEqual(l.meters.map(x => [x.name, x.unit, x.latest]), [['Oil pressure', 'bar', 3.9], ['Running hours', 'h', 5]]);
  assert.strictEqual(l.latest, 5); assert.deepStrictEqual(l.readings.map(x => x.note), ['', '', 'Meter replaced', '']);
  const pete = await as('pete', '5555');
  ok(await m(pete, { reading: '6' }));
  // the Bobcat's hour meter comes from its daily check
  const skid = await as('skid', '3333');
  ok(await skid.call('submitCheck', { type: 'Bobcat', unit: 'BC1', data: goodCheck({ 'Hour Meter Reading': { value: '1777' } }) }));
  assert.strictEqual(ok(await sup.call('meterList', { no: 'BC1' })).latest, 1777);
  assert.match((await m(sup, { no: 'BC1', reading: '1700' })).error, /Lower than the last reading \(1777\)/);
  await denied(setDoc(doc(skid.db, 'meters', 'm1'), { at: 'x', ms: 1, no: 'SH-1', equipment: 'x', reading: 1, by: 'skid', note: '', meter: '', unit: '', atServer: serverTimestamp() }));
});

/* ---------- failure causes and downtime ---------- */
await test('failure causes: a starter list; the supervisor changes it', async () => {
  const { sup, as } = await plant();
  const t = await as('tech1', '2222');
  assert.strictEqual(ok(await t.call('causes')).causes.length, 9); assert.strictEqual(ok(await t.call('causes')).all, undefined);
  assert.match((await t.call('causesSave', { causes: [{ name: 'x' }] })).error, /Only a supervisor/);
  assert.match((await sup.call('causesSave', { causes: [{ name: 'a', active: false }] })).error, /at least one active/);
  ok(await sup.call('causesSave', { causes: [{ name: 'Belt slip' }, { name: 'belt slip' }, { name: 'Old', active: false }] }));
  assert.deepStrictEqual(ok(await t.call('causes')).causes, ['Belt slip']);
  assert.deepStrictEqual(ok(await sup.call('causes')).all, [{ name: 'Belt slip', active: true }, { name: 'Old', active: false }]);
});
await test('downtime: offline once at a time; a technician on the job may switch it; summary and asset card', async () => {
  const { sup, as } = await plant();
  const t1 = await as('tech1', '2222');
  const go = (d, f) => d.call('downtimeStart', { downtime: Object.assign({ no: 'SH-1', type: 'Unplanned', cause: 'Electrical fault' }, f) });
  assert.match((await go(sup, { cause: '' })).error, /Choose the cause/);
  assert.match((await go(sup, { cause: 'Aliens' })).error, /from the list/);
  assert.match((await go(t1)).error, /permission to change the status/);
  let card = ok(await t1.call('assetCard', { no: 'SH-1' }));
  assert.deepStrictEqual([card.asset.name, card.offline, card.orders, card.canDowntime, card.canOpen], ['Shredder', null, [], false, false]);
  ok(await sup.call('taskCreate', { task: { title: 'Fix shredder', assignee: 'tech1', equipment: 'Shredder', equipmentNo: 'SH-1' } }));
  card = ok(await t1.call('assetCard', { no: 'SH-1' }));
  assert.deepStrictEqual([card.orders.map(o => o.id), card.canDowntime], [['T-0001'], true]);
  const a = ok(await go(t1, { order: 'T-0001', note: 'smoke' }));
  assert.strictEqual(a.id, 'D0001');
  assert.match((await go(sup)).error, /already offline/);
  assert.deepStrictEqual(Object.keys(ok(await sup.call('equipment')).offline), ['SH-1']);
  assert.strictEqual(ok(await t1.call('assetCard', { no: 'SH-1' })).offline.cause, 'Electrical fault');
  ok(await t1.call('downtimeEnd', { downtime: { no: 'SH-1', note: 'replaced fuse' } }));
  assert.match((await t1.call('downtimeEnd', { downtime: { no: 'SH-1' } })).error, /not offline/);
  ok(await go(sup, { type: 'Planned', cause: '' }));
  const l = ok(await sup.call('downtimeList', { no: 'SH-1' }));
  assert.deepStrictEqual(l.entries.map(e => [e.id, e.type, e.cause, e.open]), [['D0002', 'Planned', 'Planned maintenance', true], ['D0001', 'Unplanned', 'Electrical fault', false]]);
  assert.strictEqual(l.entries[1].note, 'smoke → replaced fuse'); assert.strictEqual(l.entries[1].order, 'T-0001');
  assert.deepStrictEqual([l.open.id, l.summary.count, l.summary.byCause.length], ['D0002', 2, 2]);
  assert.match((await t1.call('downtimeList', { no: 'SH-1' })).error, /access to equipment/);
});
await test('downtime (raw): no second offline marker, no switching without a right or an open job on that asset', async () => {
  const { sup, as } = await plant();
  ok(await sup.call('taskCreate', { task: { title: 'Fix conveyor', assignee: 'tech1', equipmentNo: 'BC-16' } }));
  ok(await sup.call('downtimeStart', { downtime: { no: 'SH-1', cause: 'Other' } }));
  const t1 = await as('tech1', '2222'), t2 = await as('tech2', '2223');
  const b = fsSdk.writeBatch(t1.db);
  const dt = (id, via, no) => ({ id, key: no || 'SH-1', no: no || 'SH-1', equipment: 'x', type: 'Unplanned', cause: 'Other', started: 'x', ended: '', minutes: 0, note: '',
                                   order: '', startedBy: 'tech1', endedBy: '', status: 'Offline', via, updatedAt: serverTimestamp() });
  // a second marker for an asset that is already offline
  b.set(doc(t1.db, 'downtime', 'D0050'), dt('D0050', 'T-0001'));
  b.set(doc(t1.db, 'offline', 'SH-1'), { id: 'D0050', no: 'SH-1', since: 'x', type: 'Unplanned', cause: 'Other', via: 'T-0001' });
  await denied(b.commit());
  // a job on another asset does not count
  const b2 = fsSdk.writeBatch(t1.db);
  b2.set(doc(t1.db, 'downtime', 'D0051'), dt('D0051', 'T-0001', 'BC1'));
  b2.set(doc(t1.db, 'offline', 'BC1'), { id: 'D0051', no: 'BC1', since: 'x', type: 'Unplanned', cause: 'Other', via: 'T-0001' });
  await denied(b2.commit());
  // someone else's job does not count either
  const b3 = fsSdk.writeBatch(t2.db);
  b3.set(doc(t2.db, 'downtime', 'D0052'), Object.assign(dt('D0052', 'T-0001', 'BC-16'), { startedBy: 'tech2' }));
  b3.set(doc(t2.db, 'offline', 'BC-16'), { id: 'D0052', no: 'BC-16', since: 'x', type: 'Unplanned', cause: 'Other', via: 'T-0001' });
  await denied(b3.commit());
  // and closing without removing the marker, or removing the marker of an open entry
  await denied(updateDoc(doc(t2.db, 'downtime', 'D0001'), { status: 'Online', endedBy: 'tech2' }));
  await denied(fsSdk.deleteDoc(doc(t2.db, 'offline', 'SH-1')));
  // even the supervisor cannot close the entry and leave the asset marked offline
  await denied(updateDoc(doc(sup.db, 'downtime', 'D0001'), { status: 'Online', endedBy: 'sup', ended: 'x', minutes: 1, updatedAt: serverTimestamp() }));
  // once it is back online, nobody can mark it offline again by pointing at the closed entry
  ok(await sup.call('downtimeEnd', { downtime: { no: 'SH-1' } }));
  await denied(setDoc(doc(t2.db, 'offline', 'SH-1'), { id: 'D0001', no: 'SH-1', since: 'x', type: 'Unplanned', cause: 'Other', via: '' }));
});

/* ---------- import ---------- */
await test('import brings reading pages, recent days, checklists, limits, causes and running hours', async () => {
  const W = await world();
  const data = { format: 'holoul-export', version: 1, users: [], equipment: [], spares: {}, photos: [],
    pages: [{ page: 'Amp Rec', layout: 'list', refHeader: 'Ref', rows: AMP_ROWS, days: [
      { iso: back(30), values: { 4: '40', 5: '8', 99: 'x' } }, { iso: back(20), values: { 4: '41' } }, { iso: back(10), values: { 4: '43' } }] },
      { page: 'Oil Rec', rows: [], days: [] }],
    checklists: [{ type: 'Bobcat', items: BOBCAT.items, units: ['BC1', 'A/B'] }],
    limits: [{ id: 'LM-007', page: 'Amp Rec', row: 4, label: 'Main', max: '45', assignee: 'tech2', active: true },
             { id: 'LM-008', page: 'Amp Rec', row: 5, label: 'Fan', max: '9', assignee: 'gone', active: true }],
    causes: [{ name: 'Jam', active: true }], hourMeters: [{ no: 'SH-1', reading: 3210 }] };
  const r = ok(await W.sup.call('importBasics', { data }));
  assert.deepStrictEqual([r.pages, r.readingDays, r.checklists, r.limits, r.causes, r.meters], [1, 3, 1, 1, true, 1]);
  assert.deepStrictEqual(r.notes, ['Page skipped: Oil Rec', 'Unit "A/B" skipped: rename it without "/"', 'Limit LM-008 skipped: Choose who gets the work order']);
  const t = await W.as('tech1', '2222');
  assert.deepStrictEqual(ok(await t.call('getSheet', { sheet: 'Amp Rec' })).rows[1].usual, { lo: 40, hi: 43, med: 41, n: 3 });
  assert.deepStrictEqual(ok(await t.call('causes')).causes, ['Jam']);
  assert.strictEqual(ok(await W.sup.call('meterList', { no: 'SH-1' })).latest, 3210);
  assert.deepStrictEqual(ok(await (await W.as('skid', '3333')).call('getChecklist', { type: 'Bobcat' })).units, ['BC1']);
  const again = ok(await W.sup.call('importBasics', { data }));
  assert.deepStrictEqual([again.pages, again.readingDays, again.checklists, again.limits, again.meters], [0, 0, 0, 0, 0]);
});

finish('readings and checks');
