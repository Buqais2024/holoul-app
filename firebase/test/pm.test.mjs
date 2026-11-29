// Phase 5: repeating tasks, the daily run, PM calendar / compliance, dashboard, reports, settings, cost per machine.
import assert from 'node:assert';
import { world, device, denied, ok, test, finish, IMG, doc, setDoc, getDoc, getDocs, collection, updateDoc, serverTimestamp, fsSdk } from './helpers.mjs';

const TZ = 'Asia/Riyadh';
const DAY = 864e5;
let shift = 0;                                            // how far the app's clock is moved ahead (ms)
const clock = () => new Date(Date.now() + shift);
const isoOf = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const today = () => isoOf(clock());
const plus = n => isoOf(new Date(clock().getTime() + n * DAY));

/** The world, with every phone on the movable clock. */
async function plant() {
  shift = 0;
  const W = await world();
  const at = async (u, pin) => { const d = device({ now: clock }); ok(await d.call('login', { username: u, pin })); return d; };
  return Object.assign(W, { sup: await at('sup', '1111'), at });
}
const rule = (d, task, auto) => d.call('taskRuleCreate', { task: Object.assign({ title: 'Grease bearings', equipment: 'Shredder', equipmentNo: 'SH-1' }, task), auto });
const tasksOf = async (d) => ok(await d.call('myTasks')).tasks;

/* ---------- repeating tasks ---------- */
await test('repeat: checked, first task for each person now, listed with open counts, stop and resume', async () => {
  const { sup, at } = await plant();
  assert.match((await rule(sup, { title: '' }, { period: 'weekly', assignees: ['tech1'] })).error, /task title/);
  assert.match((await rule(sup, {}, { period: 'daily', assignees: ['tech1'] })).error, /how often/);
  assert.match((await rule(sup, {}, { period: 'weekly', assignees: [] })).error, /at least one person/);
  assert.match((await rule(sup, {}, { period: 'weekly', assignees: ['ops'] })).error, /who does the task/);
  assert.match((await rule(sup, { equipmentNo: '' }, { basis: 'hours', hours: 100, assignees: ['tech1'] })).error, /equipment for hour-based/);
  const r = ok(await rule(sup, { due: plus(3), priority: 'High' }, { period: 'weekly', assignees: ['tech1', 'tech2', 'tech1'] }));
  assert.deepStrictEqual([r.rule.id, r.rule.repeat, r.rule.assignees, r.rule.openCount], ['R-0001', 'Weekly', ['Tom Tech', 'Eli Elec'], 2]);
  assert.deepStrictEqual(r.tasks.map(t => [t.assignee, t.due, t.source, t.priority]), [['tech1', plus(3), 'Repeat', 'High'], ['tech2', plus(3), 'Repeat', 'High']]);
  const t1 = await at('tech1', '2222');
  assert.match((await t1.call('taskRuleCreate', { task: { title: 'x' }, auto: { period: 'weekly', assignees: ['tech1'] } })).error, /Only a supervisor/);
  assert.match((await t1.call('taskRules')).error, /Only a supervisor/);
  assert.strictEqual(ok(await sup.call('taskRuleStatus', { id: 'R-0001', active: false })).rule.active, false);
  assert.strictEqual(ok(await sup.call('taskRuleStatus', { id: 'R-0001', active: true })).rule.active, true);
  assert.deepStrictEqual(ok(await sup.call('taskRules')).rules.map(x => [x.id, x.openCount]), [['R-0001', 2]]);
  await denied(setDoc(doc(t1.db, 'taskRules', 'R-0009'), { id: 'R-0009', assignees: [], openTasks: [], repeat: 'Period', active: true }));
});
await test('daily run: once a day; a repeat comes back only when its period is over and the last one is finished', async () => {
  const { sup, at } = await plant();
  ok(await rule(sup, {}, { period: 'weekly', assignees: ['tech1'] }));
  const t1 = await at('tech1', '2222');
  let c = ok(await sup.call('cycle', {}));
  assert.deepStrictEqual(c.created, [], 'not due yet');
  assert.strictEqual(ok(await sup.call('cycle', { force: false })).skipped, true, 'already ran today');
  shift = 8 * DAY;
  c = ok(await sup.call('cycle', {}));
  assert.deepStrictEqual(c.created, [], 'the first one is still open');
  ok(await t1.call('taskUpdate', { id: 'T-0001', status: 'Done' }));
  c = ok(await sup.call('cycle', {}));
  assert.deepStrictEqual(c.created, ['T-0002']);
  const t = (await tasksOf(t1)).find(x => x.id === 'T-0002');
  assert.deepStrictEqual([t.title, t.source, t.due, t.equipmentNo], ['Grease bearings', 'Repeat', plus(7), 'SH-1']);
  assert.deepStrictEqual(ok(await t1.call('pushInbox')).messages.filter(m => m.id === 'T-0002').map(m => [m.kind, m.by]), [['assigned', 'Automation']]);
  // someone switched off gets nothing new
  const id = ok(await sup.call('employees')).employees.find(e => e.username === 'tech1').id;
  ok(await sup.call('employeeSave', { employee: { id, name: 'Tom Tech', username: 'tech1', role: 'Mech-Technician', active: false } }));
  ok(await sup.call('taskEdit', { task: { id: 'T-0002', status: 'Cancelled' } }));
  shift = 16 * DAY;
  assert.deepStrictEqual(ok(await sup.call('cycle', {})).created, []);
});
await test('daily run: hour-based repeats follow the running hours', async () => {
  const { sup, at } = await plant();
  ok(await sup.call('meterAdd', { meter: { no: 'SH-1', reading: '1000' } }));
  ok(await rule(sup, {}, { basis: 'hours', hours: 250, assignees: ['tech2'] }));
  const t2 = await at('tech2', '2223');
  ok(await t2.call('taskUpdate', { id: 'T-0001', status: 'Done' }));
  ok(await sup.call('meterAdd', { meter: { no: 'SH-1', reading: '1200' } }));
  assert.deepStrictEqual(ok(await sup.call('cycle', {})).created, []);
  ok(await sup.call('meterAdd', { meter: { no: 'SH-1', reading: '1260' } }));
  shift = DAY;
  const c = ok(await sup.call('cycle', {}));
  assert.deepStrictEqual(c.created, ['T-0002']);
  assert.strictEqual((await tasksOf(t2)).find(x => x.id === 'T-0002').source, 'Meter');
});
await test('daily run: reading schedules set on equipment make reading tasks', async () => {
  const { sup, at } = await plant();
  const eq = ok(await sup.call('equipment')).equipment.find(e => e.no === 'BC-16');
  ok(await sup.call('equipmentSave', { item: { row: eq.row, name: 'Conveyor', line: 'L1', no: 'BC-16', auto: { reading: 'Vibration Rec', period: 'monthly', assignees: ['tech1', 'tech2'] } } }));
  const c = ok(await sup.call('cycle', {}));
  assert.deepStrictEqual(c.created, ['T-0001', 'T-0002']);
  const t = (await tasksOf(await at('tech1', '2222')))[0];
  assert.deepStrictEqual([t.title, t.link, t.source, t.due], ['Vibration Rec reading: Conveyor', 'Vibration Rec', 'Repeat', plus(7)]);
  shift = 3 * DAY;
  assert.deepStrictEqual(ok(await sup.call('cycle', {})).created, [], 'a month has not passed');
});
await test('daily run: reminders once a day for jobs due or late', async () => {
  const { sup, at } = await plant();
  ok(await sup.call('taskCreate', { task: { title: 'Late job', assignee: 'tech1', due: plus(-1) } }));
  ok(await sup.call('taskCreate', { task: { title: 'Later job', assignee: 'tech1', due: plus(5) } }));
  const t1 = await at('tech1', '2222');
  ok(await t1.call('pushInbox'));
  assert.strictEqual(ok(await sup.call('cycle', {})).reminded, 1);
  assert.deepStrictEqual(ok(await t1.call('pushInbox')).messages.map(m => [m.kind, m.id, m.status]), [['reminder', 'T-0001', 'overdue']]);
  assert.strictEqual(ok(await sup.call('cycle', {})).reminded, 0, 'not twice the same day');
});
await test('daily run: picks up a failed check saved offline and a reading over its limit', async () => {
  const { sup, at } = await plant();
  ok(await sup.call('checklistSave', { checklist: { type: 'Bobcat', units: ['BC1'], items: [{ item: 'Oil level' }] } }));
  ok(await sup.call('pageSave', { page: { page: 'Amp Rec', rows: [{ row: 4, id: 'C-1', desc: 'Motor', ref: '' }] } }));
  ok(await sup.call('limitSave', { limit: { page: 'Amp Rec', row: 4, label: 'Motor', max: '40', assignee: 'tech2' } }));
  // as if the phones had been offline: the check and the reading arrive, but no work order was made
  const skid = await at('skid', '3333'), t1 = await at('tech1', '2222');
  await setDoc(doc(skid.db, 'checks', 'Bobcat__BC1__' + today()), { type: 'Bobcat', unit: 'BC1', iso: today(), at: 'x', by: 'skid', userId: '5', operator: 'Sid Skid',
    status: 'Action required (1)', faults: 'Oil level: leaking', values: {}, answers: {}, faultTask: '', updatedAt: serverTimestamp() });
  await setDoc(doc(t1.db, 'readings', 'Amp Rec__' + today()), { page: 'Amp Rec', iso: today(), values: { 4: '55' }, by: ['tech1'], updatedAt: serverTimestamp() });
  const c = ok(await sup.call('cycle', {}));
  assert.strictEqual(c.faults, 1);
  assert.deepStrictEqual(c.created.sort(), ['T-0001', 'T-0002']);
  const mine = await tasksOf(sup);
  assert.deepStrictEqual(mine.map(t => [t.title, t.source]), [['Fault: Bobcat BC1 · ' + today(), 'Check']]);
  assert.strictEqual((await getDoc(doc(sup.db, 'checks', 'Bobcat__BC1__' + today()))).data().faultTask, mine[0].id);
  assert.deepStrictEqual((await tasksOf(await at('tech2', '2223'))).map(t => [t.title, t.source]), [['Amp Rec: Motor = 55', 'Limit']]);
  shift = 1000;
  assert.deepStrictEqual(ok(await sup.call('cycle', {})).created, [], 'nothing twice');
  // the manager may only link a work order that exists, and only once
  await denied(updateDoc(doc(sup.db, 'checks', 'Bobcat__BC1__' + today()), { faultTask: 'T-0999' }));
  // an unlinked check cannot point at a work order that does not exist
  const yday = isoOf(new Date(Date.now() - DAY));
  await setDoc(doc(skid.db, 'checks', 'Bobcat__BC1__' + yday), { type: 'Bobcat', unit: 'BC1', iso: yday, at: 'x', by: 'skid', userId: '5', operator: 'Sid Skid',
    status: 'OK', faults: '', values: {}, answers: {}, faultTask: '', updatedAt: serverTimestamp() });
  await denied(updateDoc(doc(sup.db, 'checks', 'Bobcat__BC1__' + yday), { faultTask: 'T-0999' }));
  const other = c.created.filter(id => id !== mine[0].id)[0];
  await denied(updateDoc(doc(sup.db, 'checks', 'Bobcat__BC1__' + today()), { faultTask: other }));   // already linked: not again
});
await test('daily run: low stock is announced', async () => {
  const { sup, at } = await plant();
  ok(await sup.call('spareSave', { item: { kind: 'electrical', no: 'E-1', desc: 'Relay', qty: '0', photo: IMG } }));
  const c = ok(await sup.call('cycle', {}));
  assert.strictEqual(c.lowStock, 1);
  assert.deepStrictEqual(ok(await (await at('ops', '4444')).call('pushInbox')).messages.map(m => [m.kind, m.id]), [['lowstock', 'e:E-1']]);
});
await test('daily run (raw): only managers run it or touch the repeat and schedule records', async () => {
  const { at } = await plant();
  const t1 = await at('tech1', '2222');
  await denied(setDoc(doc(t1.db, 'meta', 'cycle'), { day: today(), by: 'tech1', at: serverTimestamp() }));
  await denied(setDoc(doc(t1.db, 'autoLog', 'x'), { openTasks: [], updated: serverTimestamp(), updatedBy: 'tech1' }));
  await denied(getDoc(doc(t1.db, 'meta', 'cycle')));
  await denied(getDocs(collection(t1.db, 'taskRules')));
  await denied(getDoc(doc(t1.db, 'settings', 'app')));
  assert.match((await t1.call('cycle', {})).error, /Only a supervisor/);
  // someone with the tasks right (not a manager) cannot hand a job to a supervisor
  const pete = await at('pete', '5555');
  const j = { id: 'T-0090', created: 'x', createdBy: 'pete', creatorName: 'P', assignee: 'sup', assigneeName: 'S', title: 'For the boss', details: '', equipment: '',
    priority: 'Normal', due: '', link: '', status: 'Open', started: '', done: '', doneNote: '', donePhoto: '', equipmentNo: '', line: '', location: '', category: '',
    needNote: false, needPhoto: false, approval: '', approvalBy: '', hours: '', source: '', assets: [], assetNos: [], needSignature: false, signed: false,
    signedName: '', procedure: '', mentioned: [], limitId: '', updated: 'x', updatedAt: serverTimestamp(), updatedBy: 'pete' };
  await denied(setDoc(doc(pete.db, 'tasks', 'T-0090'), j));
  await setDoc(doc(pete.db, 'tasks', 'T-0090'), Object.assign({}, j, { assignee: 'tech1' }));   // to a technician it is fine
});

/* ---------- PM calendar and compliance ---------- */
await test('PM calendar shows this month\'s PM work and the repeats still to come; compliance counts on time', async () => {
  const { sup, at } = await plant();
  ok(await rule(sup, { due: plus(1) }, { period: 'weekly', assignees: ['tech1'] }));
  ok(await sup.call('taskCreate', { task: { title: 'Not PM', assignee: 'tech1', due: plus(1) } }));
  const cal = ok(await sup.call('pmCalendar', {}));
  assert.strictEqual(cal.month, today().slice(0, 7));
  assert.deepStrictEqual(cal.tasks.filter(t => t.due.slice(0, 7) === cal.month).map(t => t.title), plus(1).slice(0, 7) === cal.month ? ['Grease bearings'] : []);
  const t1 = await at('tech1', '2222');
  ok(await t1.call('taskUpdate', { id: 'T-0001', status: 'Done' }));
  const pc = ok(await sup.call('pmCompliance', { months: 3 }));
  assert.strictEqual(pc.months.length, 3);
  const m = pc.months.find(x => x.month === plus(1).slice(0, 7));
  assert.deepStrictEqual([m.due, m.onTime, m.pct], [1, 1, 100]);
  assert.deepStrictEqual(pc.equipment.map(e => [e.name, e.pct]), [['Shredder', 100]]);
  assert.match((await t1.call('pmCalendar', {})).error, /Only a supervisor/);
});

/* ---------- dashboard and equipment history ---------- */
await test('dashboard: tasks, readings, checks, workload, months, equipment, pending; runs the daily jobs', async () => {
  const { sup, at } = await plant();
  ok(await rule(sup, {}, { period: 'weekly', assignees: ['tech1'] }));
  ok(await sup.call('taskCreate', { task: { title: 'Late', assignee: 'tech2', due: plus(-2), equipmentNo: 'SH-1', equipment: 'Shredder' } }));
  ok(await (await at('skid', '3333')).call('requestCreate', { request: { title: 'Leak' } }));
  const d = ok(await sup.call('dashboard'));
  assert.deepStrictEqual(Object.keys(d).sort(), ['assignable', 'checks', 'equipment', 'equipmentError', 'faults', 'generatedAt', 'months', 'ok', 'pendingPOs',
    'pendingRequests', 'people', 'readings', 'tasks', 'today', 'workload'].sort());
  assert.strictEqual(d.tasks.length, 2); assert.strictEqual(d.pendingRequests, 1); assert.strictEqual(d.pendingPOs, 0);
  assert.deepStrictEqual(d.readings.map(r => r.sheet), ['Amp Rec', 'Vibration Rec', 'Thermo Rec']);
  assert.deepStrictEqual(d.workload.find(w => w.username === 'tech2'), { username: 'tech2', name: 'Eli Elec', role: 'Elec-Technician', open: 1, inProgress: 0, overdue: 1, doneWeek: 0, doneMonth: 0 });
  assert.strictEqual(d.months.length, 12); assert.strictEqual(d.months[0].created, 2);
  assert.deepStrictEqual(d.equipment.find(e => e.no === 'SH-1').jobs, 2);
  assert.strictEqual(ok(await sup.call('cycle', { force: false })).skipped, true, 'opening the dashboard ran the daily jobs');
  assert.match((await (await at('tech1', '2222')).call('dashboard')).error, /Dashboard is for supervisors/);
  const h = ok(await sup.call('equipmentHistory', { equipment: { name: 'Shredder', no: 'SH-1' } }));
  assert.deepStrictEqual(h.tasks.map(t => [t.title, t.events.map(e => e.action)]), [['Late', ['Created']], ['Grease bearings', ['Created']]]);
});

/* ---------- reports, settings, cost ---------- */
await test('report: work orders, workload, downtime, parts; CSV; e-mail explains it is not available', async () => {
  const { sup, at } = await plant();
  ok(await sup.call('taskCreate', { task: { title: 'Fix', assignee: 'tech1', due: plus(1), category: 'Electrical' } }));
  const t1 = await at('tech1', '2222');
  ok(await t1.call('taskUpdate', { id: 'T-0001', status: 'Done', hours: '2' }));
  ok(await sup.call('downtimeStart', { downtime: { no: 'SH-1', cause: 'Other' } }));
  const r = ok(await sup.call('report', { days: 7, csv: true }));
  assert.deepStrictEqual([r.workOrders.created, r.workOrders.done, r.workOrders.onTimePct, r.workOrders.hoursLogged], [1, 1, 100, 2]);
  assert.deepStrictEqual(r.workOrders.byCategory, [{ name: 'Electrical', created: 1, done: 1 }]);
  assert.deepStrictEqual(r.workload.map(w => [w.username, w.done, w.hours]), [['tech1', 1, 2]]);
  assert.deepStrictEqual([r.downtime.stops, r.assets[0].no], [1, 'SH-1']);
  assert.match(r.csv, /^Holoul maintenance report,/); assert.match(r.csv, /\nWORK ORDERS\n/);
  assert.match((await sup.call('report', { from: plus(2), to: plus(1) })).error, /start date is after/);
  assert.match((await sup.call('report', { from: plus(-400), to: plus(0) })).error, /at most one year/);
  assert.match((await sup.call('reportEmail', { email: 'a@b.sa' })).error, /not available in this version/);
  assert.deepStrictEqual(ok(await sup.call('reportRecipients')).recipients, []);
  assert.match((await t1.call('report', {})).error, /Reports are for supervisors/);
});
await test('settings: rates and the public form switch, supervisors only (app and database)', async () => {
  const { sup, at } = await plant();
  assert.deepStrictEqual(ok(await sup.call('settings')), { ok: true, laborRate: 0, downtimeRate: 0, publicForm: false, publicPending: 0, currency: 'SAR', signupOpen: true });
  assert.match((await sup.call('settingsSave', { settings: { laborRate: '-5' } })).error, /from 0 to 100000/);
  const s = ok(await sup.call('settingsSave', { settings: { laborRate: '45,5', downtimeRate: 300, publicForm: true } }));
  assert.deepStrictEqual([s.laborRate, s.downtimeRate, s.publicForm], [45.5, 300, true]);
  const t1 = await at('tech1', '2222');
  assert.match((await t1.call('settings')).error, /Only a supervisor/);
  await denied(setDoc(doc(t1.db, 'settings', 'app'), { laborRate: 0, downtimeRate: 0, publicForm: false, updated: serverTimestamp(), updatedBy: 'tech1' }));
  await denied(setDoc(doc(sup.db, 'settings', 'app'), { laborRate: -1, downtimeRate: 0, publicForm: false, updated: serverTimestamp(), updatedBy: 'sup' }));
});
await test('cost per machine: parts (priced later for a technician), labor and downtime; shared between machines', async () => {
  const { sup, at } = await plant();
  ok(await sup.call('settingsSave', { settings: { laborRate: 50, downtimeRate: 120 } }));
  ok(await sup.call('spareSave', { item: { kind: 'electrical', no: 'E-1', desc: 'Relay', qty: '10', photo: IMG } }));
  ok(await sup.call('partDetails', { part: { kind: 'electrical', no: 'E-1', cost: '20' } }));
  const a = ok(await sup.call('taskCreate', { task: { title: 'Two machines', assignee: 'tech1', equipment: 'Shredder', equipmentNo: 'SH-1', assets: [{ no: 'BC-16' }] } })).task.id;
  const t1 = await at('tech1', '2222');
  ok(await t1.call('partUse', { part: { kind: 'electrical', no: 'E-1', qty: 2, order: a } }));
  ok(await t1.call('taskUpdate', { id: a, status: 'Done', hours: '4' }));
  ok(await sup.call('downtimeStart', { downtime: { no: 'SH-1', cause: 'Other' } }));
  ok(await sup.call('downtimeEnd', { downtime: { no: 'SH-1' } }));
  const c = ok(await sup.call('costReport', { period: 30, no: 'SH-1' }));
  const sh = c.rows.find(r => r.no === 'SH-1'), bc = c.rows.find(r => r.no === 'BC-16');
  assert.deepStrictEqual([sh.parts, sh.hours, sh.labor, sh.unpriced], [20, 2, 100, 0]);
  assert.deepStrictEqual([bc.parts, bc.hours, bc.labor], [20, 2, 100]);
  assert.deepStrictEqual(sh.orders.map(o => [o.id, o.parts, o.labor]), [[a, 20, 100]]);
  assert.deepStrictEqual([c.totals.parts, c.totals.labor, c.laborRate, c.downtimeRate, c.currency], [40, 200, 50, 120, 'SAR']);
  assert.match((await sup.call('costReport', { from: plus(1), to: plus(0) })).error, /start date is after/);
  assert.match((await t1.call('costReport', {})).error, /Only a supervisor/);
});

finish('PM, dashboard, reports, cost');
