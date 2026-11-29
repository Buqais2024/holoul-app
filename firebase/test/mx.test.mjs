// MaintainX-style additions: work order fields and On hold, asset details and sub-assets, locations, categories,
// teams, vendor contacts, messages, in-app alerts and their settings, report series.
import assert from 'node:assert';
import { world, device, denied, ok, test, finish, doc, setDoc, getDoc, getDocs, collection, updateDoc, serverTimestamp, fsSdk } from './helpers.mjs';

const mk = (d, extra) => d.call('taskCreate', { task: Object.assign({ title: 'Fix belt', assignee: 'tech1', due: '2026-12-05' }, extra || {}) });
const raw = async (d, c, id) => (await getDoc(doc(d.db, c, id))).data();
const touch = (d, user, patch) => Object.assign({}, d, patch, { updatedAt: serverTimestamp(), updatedBy: user });
const stamped = (d, user, patch) => Object.assign({}, d, patch, { updated: serverTimestamp(), updatedBy: user });

/* ---------- work orders ---------- */
await test('work order: type, start date, estimated time, vendors and other costs are kept', async () => {
  const { sup } = await world();
  const v = ok(await sup.call('vendorSave', { vendor: { name: 'ABB' } })).id;
  const t = ok(await mk(sup, { workType: 'Preventive', start: '2026-12-01', estMin: 90, vendorIds: [v, 'junk'], costs: [{ d: 'Crane hire', a: 350.5 }], category: 'Lubrication' })).task;
  assert.strictEqual(t.category, '', 'not on the Categories page yet');
  ok(await sup.call('categorySave', { category: { name: 'Lubrication' } }));
  assert.strictEqual(ok(await sup.call('taskEdit', { task: { id: t.id, category: 'lubrication' } })).task.category, 'Lubrication');
  assert.deepStrictEqual([t.workType, t.start, t.estMin, t.vendorIds, t.costs, t.category, t.hold], ['Preventive', '2026-12-01', 90, [v], [{ d: 'Crane hire', a: 350.5 }], '', false]);
  const e = ok(await sup.call('taskEdit', { task: { id: t.id, workType: 'Nope', estMin: 30, costs: [] } })).task;
  assert.deepStrictEqual([e.workType, e.estMin, e.costs], ['', 30, []]);
  assert.match((await sup.call('taskEdit', { task: { id: t.id, costs: [{ d: '', a: 5 }] } })).error, /Describe each cost/);
  assert.match((await sup.call('taskEdit', { task: { id: t.id, estMin: -5 } })).error, /estimated time/);
});
await test('work order (raw): a bad work type, too many costs or a hold on a finished job are refused', async () => {
  const { sup } = await world();
  const t = ok(await mk(sup)).task, base = await raw(sup, 'tasks', t.id);
  await denied(setDoc(doc(sup.db, 'tasks', t.id), touch(base, 'sup', { workType: 'Panic' })));
  await denied(setDoc(doc(sup.db, 'tasks', t.id), touch(base, 'sup', { costs: Array(21).fill({ d: 'x', a: 1 }) })));
  await denied(setDoc(doc(sup.db, 'tasks', t.id), touch(base, 'sup', { estMin: -1 })));
  await denied(setDoc(doc(sup.db, 'tasks', t.id), touch(base, 'sup', { status: 'Done', hold: true })));
  await setDoc(doc(sup.db, 'tasks', t.id), touch(base, 'sup', { workType: 'Reactive', hold: true, holdNote: 'parts' }));
});
await test('on hold: the technician pauses and resumes their own job; the supervisor is told', async () => {
  const { sup, as } = await world();
  const t = ok(await mk(sup)).task;
  const tech = await as('tech1', '2222'), other = await as('tech2', '2223');
  assert.match((await tech.call('taskHold', { id: t.id, hold: true })).error, /why/);
  const h = ok(await tech.call('taskHold', { id: t.id, hold: true, note: 'Waiting for the belt' })).task;
  assert.deepStrictEqual([h.hold, h.holdNote, h.status], [true, 'Waiting for the belt', 'Open']);
  assert.match((await other.call('taskHold', { id: t.id, hold: false })).error, /someone else|permission/);
  const box = ok(await sup.call('alerts')).alerts;
  assert(box.some(a => a.kind === 'hold' && a.id === t.id && a.text === 'Waiting for the belt'), JSON.stringify(box));
  // starting the job takes it off hold
  const s = ok(await tech.call('taskUpdate', { id: t.id, status: 'In progress' })).task;
  assert.deepStrictEqual([s.status, s.hold], ['In progress', false]);
  ok(await tech.call('taskHold', { id: t.id, hold: true, note: 'Shutdown needed' }));
  const d = ok(await tech.call('taskUpdate', { id: t.id, status: 'Done', note: 'ok' })).task;
  assert.deepStrictEqual([d.status, d.hold, d.holdNote], ['Done', false, '']);
  assert.match((await tech.call('taskHold', { id: t.id, hold: true, note: 'x' })).error, /Only open/);
  const hist = ok(await sup.call('taskHistory', { id: t.id })).history.map(x => x.action);
  assert(hist.indexOf('On hold') >= 0 && hist.indexOf('Started') >= 0, hist.join());
});
await test('on hold (raw): the worker may only touch the hold fields, and never on someone else\'s job', async () => {
  const { sup, as } = await world();
  const t = ok(await mk(sup)).task;
  const tech = await as('tech1', '2222'), other = await as('tech2', '2223');
  const base = await raw(tech, 'tasks', t.id);
  await denied(setDoc(doc(tech.db, 'tasks', t.id), touch(base, 'tech1', { hold: true, holdNote: 'x', priority: 'Urgent' })));
  await denied(setDoc(doc(tech.db, 'tasks', t.id), touch(base, 'tech1', { hold: true, holdNote: 'x', costs: [{ d: 'x', a: 1 }] })));
  await denied(setDoc(doc(other.db, 'tasks', t.id), touch(base, 'tech2', { hold: true, holdNote: 'x' })));
  await setDoc(doc(tech.db, 'tasks', t.id), touch(base, 'tech1', { hold: true, holdNote: 'x' }));
});

/* ---------- assets ---------- */
await test('assets: criticality, maker, model, serial, parent; no loops; unknown parent refused', async () => {
  const { sup } = await world();
  const list = ok(await sup.call('equipment')).equipment;
  const sh = list.find(e => e.no === 'SH-1'), bc = list.find(e => e.no === 'BC-16');
  ok(await sup.call('equipmentSave', { item: { row: bc.row, name: 'Conveyor', line: 'L1', no: 'BC-16', crit: 'High', maker: 'Siemens', model: 'S7', serial: '123', type: 'Conveyor', parent: sh.row, desc: 'Feed belt' } }));
  const b2 = ok(await sup.call('equipment')).equipment.find(e => e.no === 'BC-16');
  assert.deepStrictEqual([b2.crit, b2.maker, b2.model, b2.serial, b2.type, b2.parent, b2.desc], ['High', 'Siemens', 'S7', '123', 'Conveyor', sh.row, 'Feed belt']);
  assert.match((await sup.call('equipmentSave', { item: { row: sh.row, name: 'Shredder', line: 'L1', no: 'SH-1', parent: bc.row } })).error, /under itself/);
  assert.match((await sup.call('equipmentSave', { item: { row: sh.row, name: 'Shredder', line: 'L1', no: 'SH-1', parent: 'Enope' } })).error, /Parent asset not found/);
  assert.match((await sup.call('equipmentSave', { item: { row: sh.row, name: 'Shredder', line: 'L1', no: 'SH-1', crit: 'Extreme' } })).error, /criticality/);
  // an edit that does not send the new fields keeps them
  ok(await sup.call('equipmentSave', { item: { row: bc.row, name: 'Conveyor 16', line: 'L1', no: 'BC-16' } }));
  assert.strictEqual(ok(await sup.call('equipment')).equipment.find(e => e.no === 'BC-16').maker, 'Siemens');
  const base = await raw(sup, 'equipment', bc.row);
  await denied(setDoc(doc(sup.db, 'equipment', bc.row), stamped(base, 'sup', { crit: 'Extreme' })));
  await denied(setDoc(doc(sup.db, 'equipment', bc.row), stamped(base, 'sup', { secret: 1 })));
});

/* ---------- locations, categories, teams ---------- */
await test('locations: a tree, no loops, no twins; only a supervisor writes', async () => {
  const { sup, as } = await world();
  const sa = ok(await sup.call('locationSave', { location: { name: 'Saudi Arabia' } })).location;
  const j3 = ok(await sup.call('locationSave', { location: { name: 'J3', parent: sa.id, notes: 'Plant' } })).location;
  assert.match((await sup.call('locationSave', { location: { name: 'j3', parent: sa.id } })).error, /already exists/);
  assert.match((await sup.call('locationSave', { location: { id: sa.id, name: 'Saudi Arabia', parent: j3.id } })).error, /under itself/);
  assert.match((await sup.call('locationSave', { location: { name: '' } })).error, /location name/);
  const tech = await as('tech1', '2222');
  assert.deepStrictEqual(ok(await tech.call('locations')).locations.map(l => [l.name, l.parent === sa.id]), [['J3', true], ['Saudi Arabia', false]]);
  assert.match((await tech.call('locationSave', { location: { name: 'Mine' } })).error, /Only a supervisor/);
  await denied(setDoc(doc(tech.db, 'locations', 'Lzzzzz'), { id: 'Lzzzzz', name: 'X', parent: '', notes: '', active: true, updated: serverTimestamp(), updatedBy: 'tech1' }));
  await denied(setDoc(doc(sup.db, 'locations', 'Lyyyyy'), { id: 'Lyyyyy', name: 'X', parent: 'Lyyyyy', notes: '', active: true, updated: serverTimestamp(), updatedBy: 'sup' }));
});
await test('categories and teams', async () => {
  const { sup, as } = await world();
  const c = ok(await sup.call('categorySave', { category: { name: 'Lubrication', color: '#2569FE', icon: '🛢' } })).category;
  assert.deepStrictEqual([c.name, c.color, c.icon], ['Lubrication', '#2569FE', '🛢']);
  assert.match((await sup.call('categorySave', { category: { name: 'lubrication' } })).error, /already exists/);
  const g = ok(await sup.call('teamSave', { team: { name: 'Electrical', color: '#E58828', members: ['tech2', 'PETE'] } })).team;
  assert.deepStrictEqual(g.members, ['tech2', 'pete']);
  assert.match((await sup.call('teamSave', { team: { name: 'X', members: ['ghost'] } })).error, /Unknown person/);
  const tech = await as('tech1', '2222');
  assert.strictEqual(ok(await tech.call('teams')).teams.length, 1);
  assert.strictEqual(ok(await tech.call('categories')).categories.length, 1);
  assert.match((await tech.call('teamSave', { team: { name: 'Mine' } })).error, /Only a supervisor/);
  await denied(setDoc(doc(tech.db, 'teams', 'Gzzzzz'), { id: 'Gzzzzz', name: 'X', color: '', members: [], notes: '', active: true, updated: serverTimestamp(), updatedBy: 'tech1' }));
  await denied(setDoc(doc(tech.db, 'categories', 'Czzzzz'), { id: 'Czzzzz', name: 'X', color: '', icon: '', active: true, updated: serverTimestamp(), updatedBy: 'tech1' }));
  assert(ok(await tech.call('directory')).people.some(p => p.username === 'sup' && p.name === 'Sam Super'));
});
await test('vendors: contacts and types', async () => {
  const { sup } = await world();
  const id = ok(await sup.call('vendorSave', { vendor: { name: 'Teamlease', types: 'Spare parts', contacts: [{ name: 'Sayyed', role: 'Sales', email: 's@t.net', phone: '050' }] } })).id;
  const v = ok(await sup.call('vendors')).vendors.find(x => x.id === id);
  assert.deepStrictEqual([v.types, v.contacts], ['Spare parts', [{ name: 'Sayyed', role: 'Sales', email: 's@t.net', phone: '050' }]]);
  assert.match((await sup.call('vendorSave', { vendor: { id, name: 'Teamlease', contacts: [{ name: 'X', email: 'bad' }] } })).error, /valid email/);
  ok(await sup.call('vendorSave', { vendor: { id, name: 'Teamlease', phone: '1' } }));
  assert.strictEqual(ok(await sup.call('vendors')).vendors.find(x => x.id === id).contacts.length, 1, 'contacts kept when not sent');
});

/* ---------- messages ---------- */
await test('messages: All Team, a direct conversation and a group; outsiders read nothing', async () => {
  const { sup, as } = await world();
  const tech = await as('tech1', '2222'), tech2 = await as('tech2', '2223');
  ok(await tech.call('chatSend', { id: 'all', text: 'Morning all' }));
  const allMsgs = ok(await sup.call('chatMessages', { id: 'all' })).messages;
  assert.deepStrictEqual(allMsgs.map(m => [m.by, m.text]), [['tech1', 'Morning all']]);
  const dm = ok(await sup.call('chatOpen', { members: ['tech1'] })).chat;
  assert.strictEqual(dm.id, 'dm_sup__tech1');
  assert.strictEqual(ok(await tech.call('chatOpen', { members: ['sup'] })).chat.id, dm.id, 'the same conversation from the other side');
  ok(await sup.call('chatSend', { id: dm.id, text: 'Check BC-16 please' }));
  assert.deepStrictEqual(ok(await tech.call('chatMessages', { id: dm.id })).messages.map(m => m.text), ['Check BC-16 please']);
  const list = ok(await tech.call('chats')).chats;
  assert.deepStrictEqual(list.map(c => c.id), ['all', dm.id]);
  assert.match(list[1].last, /Check BC-16/);
  assert.match((await tech2.call('chatMessages', { id: dm.id })).error, /not found|permission/);
  assert.match((await tech2.call('chatSend', { id: dm.id, text: 'hi' })).error, /permission|not/i);
  assert.deepStrictEqual(ok(await tech2.call('chats')).chats.map(c => c.id), ['all']);
  const g = ok(await sup.call('chatOpen', { members: ['tech1', 'tech2'], name: 'Shift A' })).chat;
  ok(await tech2.call('chatSend', { id: g.id, text: 'On it' }));
  assert.strictEqual(ok(await tech.call('chatMessages', { id: g.id })).messages[0].text, 'On it');
  assert.match((await sup.call('chatSend', { id: 'all', text: '   ' })).error, /Write a message/);
  // raw: someone else's name on a message, a fake conversation for two others, rewriting a message
  await denied(setDoc(doc(collection(tech2.db, 'chats', 'all', 'msgs')), { at: serverTimestamp(), ms: 1, by: 'sup', name: 'Sam', text: 'fake' }));
  await denied(setDoc(doc(tech2.db, 'chats', 'dm_sup__tech1x'), { id: 'dm_sup__tech1x', kind: 'dm', name: '', members: ['sup', 'tech1x'], by: 'tech2', at: serverTimestamp(), last: '', lastAt: null, lastBy: '' }));
  await denied(setDoc(doc(tech2.db, 'chats', 'dm_sup__tech1'), { id: 'dm_sup__tech1', kind: 'dm', name: '', members: ['sup', 'tech1'], by: 'tech2', at: serverTimestamp(), last: '', lastAt: null, lastBy: '' }));
  const m0 = (await getDocs(collection(sup.db, 'chats', 'all', 'msgs'))).docs[0];
  await denied(setDoc(m0.ref, Object.assign({}, m0.data(), { text: 'changed' })));
  await denied(updateDoc(doc(tech2.db, 'chats', g.id), { members: ['tech2', 'tech1', 'ops'] }));
});

/* ---------- alerts ---------- */
await test('alerts: listed without being lost, cleared on request, and the ones switched off are hidden', async () => {
  const { sup, as } = await world();
  ok(await mk(sup)); ok(await mk(sup, { title: 'Second' }));
  const tech = await as('tech1', '2222');
  assert.strictEqual(ok(await tech.call('alerts')).alerts.length, 2);
  assert.strictEqual(ok(await tech.call('alerts')).alerts.length, 2, 'reading does not delete');
  ok(await tech.call('alertPrefsSave', { off: ['assigned', 'bogus'] }));
  assert.deepStrictEqual(ok(await tech.call('alertPrefs')).off, ['assigned']);
  assert.strictEqual(ok(await tech.call('alerts')).alerts.length, 0);
  ok(await tech.call('alertPrefsSave', { off: [] }));
  const a = ok(await tech.call('alerts')).alerts;
  assert.strictEqual(ok(await tech.call('alertsClear', { keys: [a[0].key] })).cleared, 1);
  assert.strictEqual(ok(await tech.call('alerts')).alerts.length, 1);
  ok(await tech.call('alertsClear', {}));
  assert.strictEqual(ok(await tech.call('alerts')).alerts.length, 0);
  await denied(getDoc(doc(sup.db, 'prefs', 'tech1')));
  await denied(setDoc(doc(sup.db, 'prefs', 'tech1'), { off: [], updated: serverTimestamp() }));
});

/* ---------- reporting ---------- */
await test('report: created vs completed series, work types and recent activity; cost report adds other costs', async () => {
  const { sup, as } = await world();
  const t = ok(await mk(sup, { workType: 'Reactive', equipment: 'Shredder', equipmentNo: 'SH-1', costs: [{ d: 'Crane', a: 200 }] })).task;
  ok(await mk(sup, { workType: 'Preventive', title: 'Grease' }));
  const tech = await as('tech1', '2222');
  ok(await tech.call('taskUpdate', { id: t.id, status: 'Done', note: 'done', hours: 2 }));
  const today = new Date(Date.now() + 3 * 36e5).toISOString().slice(0, 10);
  const from = new Date(Date.now() - 6 * 864e5 + 3 * 36e5).toISOString().slice(0, 10);
  const r = ok(await sup.call('report', { from, to: today })).workOrders;
  assert.strictEqual(r.series.length, 7);
  assert.deepStrictEqual([r.series.reduce((a, x) => a + x.created, 0), r.series.reduce((a, x) => a + x.done, 0)], [2, 1]);
  assert.deepStrictEqual(r.byType.map(x => [x.name, x.created, x.done]), [['Reactive', 1, 1], ['Preventive', 1, 0]]);
  assert.strictEqual(r.recent.length, 2);
  const long = ok(await sup.call('report', { from: new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10), to: today })).workOrders;
  assert(long.series.length >= 13 && long.series.length <= 14, String(long.series.length));
  const c = ok(await sup.call('costReport', { from, to: today }));
  const row = c.rows.find(x => x.no === 'SH-1');
  assert.strictEqual(row.other, 200); assert.strictEqual(c.totals.other, 200);
});

finish('MaintainX additions');
