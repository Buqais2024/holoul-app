// Phase 2: work orders, history, approvals, signatures, photos, requests, comments, templates, inbox.
import assert from 'node:assert';
import { world, device, denied, ok, test, finish, IMG, SIG, doc, setDoc, getDoc, getDocs, collection, updateDoc, serverTimestamp, fsSdk } from './helpers.mjs';

const mk = (d, extra) => d.call('taskCreate', { task: Object.assign({ title: 'Fix belt', assignee: 'tech1', due: '2026-12-05' }, extra || {}) });
const raw = async (d, id) => (await getDoc(doc(d.db, 'tasks', id))).data();
const touch = (d, user, patch) => Object.assign({}, d, patch, { updatedAt: serverTimestamp(), updatedBy: user });

/* ---------- creating ---------- */
await test('create: numbered, stored with category and rules, history and inbox written', async () => {
  const { sup, as } = await world();
  const r = ok(await mk(sup, { category: 'Electrical', needNote: true, needPhoto: 'Yes', needApproval: true, priority: 'Urgent', equipment: 'Shredder', equipmentNo: 'SH-1' }));
  const t = r.task;
  assert.strictEqual(t.id, 'T-0001'); assert.strictEqual(t.status, 'Open'); assert.strictEqual(t.assigneeName, 'Tom Tech');
  assert.strictEqual(t.category, 'Electrical'); assert.strictEqual(t.needNote, true); assert.strictEqual(t.needPhoto, true);
  assert.strictEqual(t.approval, 'Required'); assert.strictEqual(t.priority, 'Urgent'); assert.match(t.created, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.strictEqual((await mk(sup)).task.id, 'T-0002');
  const h = ok(await sup.call('taskHistory', { id: 'T-0001' })).history;
  assert.deepStrictEqual(h.map(x => [x.action, x.note]), [['Created', 'Assigned to tech1']]);
  const box = ok(await (await as('tech1', '2222')).call('pushInbox'));
  assert.deepStrictEqual(box.messages.map(m => [m.kind, m.id, m.equipment, m.by]), [['assigned', 'T-0001', 'Shredder (SH-1)', 'Sam Super'], ['assigned', 'T-0002', '', 'Sam Super']]);
  assert.strictEqual(box.openTasks, 2);
});
await test('create: unknown category ignored, flags default off, title / assignee / right checked', async () => {
  const { sup, as } = await world();
  const t = ok(await mk(sup, { category: 'Hacking', needNote: 'no', priority: 'Mega', link: 'Nope' })).task;
  assert.deepStrictEqual([t.category, t.needNote, t.needPhoto, t.approval, t.priority, t.link], ['', false, false, '', 'Normal', '']);
  assert.match((await mk(sup, { title: '  ' })).error, /task title/);
  assert.match((await mk(sup, { assignee: 'ops' })).error, /who does the task/);
  assert.match((await mk(sup, { assignee: 'nobody' })).error, /who does the task/);
  assert.strictEqual((await mk(sup, { assignee: 'skid' })).task.assignee, 'skid');
  const tech = await as('tech1', '2222');
  assert.match((await mk(tech, { assignee: 'tech2' })).error, /permission to create tasks/);
  const pete = await as('pete', '5555');
  assert.strictEqual(ok(await mk(pete, { assignee: 'tech2' })).task.createdBy, 'pete');
});
await test('create (raw): no right, a manager as assignee, a fake creator or a done task are refused', async () => {
  const { sup, as } = await world();
  const t = ok(await mk(sup)).task;
  const base = await raw(sup, t.id);
  const tech = await as('tech1', '2222'), pete = await as('pete', '5555');
  await denied(setDoc(doc(tech.db, 'tasks', 'T-0100'), touch(base, 'tech1', { id: 'T-0100', createdBy: 'tech1' })));
  await denied(setDoc(doc(pete.db, 'tasks', 'T-0101'), touch(base, 'pete', { id: 'T-0101', createdBy: 'pete', assignee: 'sup' })));
  await denied(setDoc(doc(pete.db, 'tasks', 'T-0102'), touch(base, 'pete', { id: 'T-0102', createdBy: 'sup' })));
  await denied(setDoc(doc(pete.db, 'tasks', 'T-0103'), touch(base, 'pete', { id: 'T-0103', createdBy: 'pete', status: 'Done' })));
  await denied(setDoc(doc(pete.db, 'tasks', 'X-1'), touch(base, 'pete', { id: 'X-1', createdBy: 'pete' })));
  await setDoc(doc(pete.db, 'tasks', 'T-0104'), touch(base, 'pete', { id: 'T-0104', createdBy: 'pete' }));   // the honest shape passes
});
await test('extra assets are looked up by number, at most 8', async () => {
  const { sup } = await world();
  const t = ok(await mk(sup, { equipmentNo: 'SH-1', assets: [{ no: 'BC-16' }, { no: 'SH-1' }, { no: 'X-9', name: 'Spare pump' }, { no: 'bc-16' }] })).task;
  assert.deepStrictEqual(t.assets, [{ no: 'BC-16', name: 'Conveyor' }, { no: 'X-9', name: 'Spare pump' }]);
  assert.match((await mk(sup, { assets: Array.from({ length: 9 }, (_, i) => ({ no: 'A' + i })) })).error, /At most 8/);
  const l = ok(await sup.call('assetsLookup', { q: 'conv' }));
  assert.deepStrictEqual(l.assets, [{ no: 'BC-16', name: 'Conveyor', line: 'L1' }]);
});

/* ---------- who sees what ---------- */
await test('a technician sees their own work orders only', async () => {
  const { sup, as } = await world();
  ok(await mk(sup)); ok(await mk(sup, { assignee: 'tech2', title: 'Other job' }));
  const t1 = await as('tech1', '2222'), t2 = await as('tech2', '2223');
  assert.deepStrictEqual(ok(await t1.call('getAll')).tasks.map(t => t.id), ['T-0001']);
  assert.deepStrictEqual(ok(await t2.call('myTasks')).tasks.map(t => t.id), ['T-0002']);
  await denied(getDoc(doc(t1.db, 'tasks', 'T-0002')));
  await denied(getDocs(collection(t1.db, 'tasks')));
  assert.match((await t1.call('taskUpdate', { id: 'T-0002', status: 'In progress' })).error, /assigned to someone else/);
  assert.match((await t1.call('taskUpdate', { id: 'T-9999', status: 'In progress' })).error, /Task not found/);
});
await test('tasks are sorted: in progress, open by priority and due, then finished', async () => {
  const { sup, as } = await world();
  ok(await mk(sup, { title: 'a', priority: 'Low', due: '2026-12-01' }));
  ok(await mk(sup, { title: 'b', priority: 'Urgent', due: '2026-12-09' }));
  ok(await mk(sup, { title: 'c', priority: 'Urgent', due: '2026-12-02' }));
  ok(await mk(sup, { title: 'd' }));
  const t = await as('tech1', '2222');
  ok(await t.call('taskUpdate', { id: 'T-0004', status: 'In progress' }));
  ok(await t.call('taskUpdate', { id: 'T-0001', status: 'Done' }));
  assert.deepStrictEqual(ok(await t.call('myTasks')).tasks.map(x => x.title), ['d', 'c', 'b', 'a']);
});

/* ---------- doing the job ---------- */
await test('start and done: times kept, safe to send again, done note and hours saved', async () => {
  const { sup, as } = await world();
  ok(await mk(sup));
  const t = await as('tech1', '2222');
  const s = ok(await t.call('taskUpdate', { id: 'T-0001', status: 'In progress', at: '2026-11-28T06:00:00Z' })).task;
  assert.strictEqual(s.status, 'In progress'); assert.strictEqual(s.started, '2026-11-28 09:00');
  ok(await t.call('taskUpdate', { id: 'T-0001', status: 'In progress' }));
  const d = ok(await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'new belt', hours: '1.3', at: '2099-01-01T00:00:00Z' })).task;
  assert.strictEqual(d.status, 'Done'); assert.strictEqual(d.doneNote, 'new belt'); assert.strictEqual(d.hours, '1.25');
  assert.notStrictEqual(d.done.slice(0, 4), '2099', 'a time in the future is not believed');
  const again = ok(await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'new belt, tensioned' })).task;
  assert.strictEqual(again.doneNote, 'new belt, tensioned'); assert.strictEqual(again.done, d.done);
  assert.match((await t.call('taskUpdate', { id: 'T-0001', status: 'Done', hours: '1000' })).error, /Hours must be/);
  assert.match((await t.call('taskUpdate', { id: 'T-0001', status: 'Paused' })).error, /Unknown task status/);
  const h = ok(await sup.call('taskHistory', { id: 'T-0001' })).history.map(x => x.action);
  assert.deepStrictEqual(h, ['Created', 'Started', 'Done']);
  assert.match((await t.call('taskHistory', { id: 'T-0001' })).error, /Only a supervisor/);
  assert.deepStrictEqual(ok(await sup.call('pushInbox')).messages.map(m => [m.kind, m.by]), [['done', 'Tom Tech']]);
});
await test('a job that needs a note, a photo or a signature cannot be finished without it (app and database)', async () => {
  const { sup, as } = await world();
  ok(await mk(sup, { needNote: true, needPhoto: true, needSignature: true }));
  const t = await as('tech1', '2222');
  assert.match((await t.call('taskUpdate', { id: 'T-0001', status: 'Done' })).error, /Write what was done/);
  assert.match((await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'ok' })).error, /Add a photo/);
  const ph = ok(await t.call('uploadPhoto', { type: 'Tasks', unit: 'T-0001', kind: 'done', data: IMG }));
  assert.match((await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'ok', photo: ph.url })).error, /signature/);
  assert.match((await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'ok', photo: 'https://evil/x.jpg', signature: SIG })).error, /photo is not valid/);
  assert.match((await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'ok', photo: ph.url, signature: 'data:image/png;base64,***' })).error, /signature is not a valid/);
  // straight to the database: Done with empty note / no photo / no signature
  const o = await raw(t, 'T-0001');
  const fin = p => setDoc(doc(t.db, 'tasks', 'T-0001'), touch(o, 'tech1', Object.assign({ status: 'Done', done: '2026-11-28 10:00', doneNote: 'ok', donePhoto: ph.url, signed: true }, p)));
  await denied(fin({ doneNote: '' }));
  await denied(fin({ donePhoto: '' }));
  await denied(fin({}));   // says signed, but there is no signature document
  const d = ok(await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'ok', photo: ph.url, signature: SIG, signedName: 'Plant manager' })).task;
  assert.strictEqual(d.signed, true); assert.strictEqual(d.donePhoto, ph.url);
  const sig = ok(await sup.call('taskSignature', { id: 'T-0001' }));
  assert.strictEqual(sig.signature, SIG); assert.strictEqual(sig.name, 'Plant manager');
  assert.strictEqual(ok(await t.call('taskSignature', { id: 'T-0001' })).signature, SIG);
  const t2 = await as('tech2', '2223');
  assert.match((await t2.call('taskSignature', { id: 'T-0001' })).error, /assigned to someone else|permission/);
  await denied(getDoc(doc(t2.db, 'signatures', 'T-0001')));
  assert.strictEqual(ok(await sup.call('photoGet', { url: ph.url })).data, IMG);
});
await test('the person doing the job cannot change the job itself (raw writes)', async () => {
  const { sup, as } = await world();
  ok(await mk(sup, { needApproval: true }));
  const t = await as('tech1', '2222'), t2 = await as('tech2', '2223');
  const o = await raw(t, 'T-0001');
  const put = (d, p, who) => setDoc(doc(d.db, 'tasks', 'T-0001'), touch(o, who || 'tech1', p));
  await denied(put(t, { title: 'Easy job' }));
  await denied(put(t, { assignee: 'tech2' }));
  await denied(put(t, { needApproval: false, approval: '' }));
  await denied(put(t, { status: 'Done', approval: 'Approved', doneNote: 'x' }));   // must become Pending
  await denied(put(t, { status: 'Cancelled' }));
  await denied(put(t, { priority: 'Low' }));
  await denied(put(t, { status: 'In progress' }, 'sup'));                         // pretending to be someone else
  await denied(updateDoc(doc(t2.db, 'tasks', 'T-0001'), { status: 'In progress', updatedAt: serverTimestamp(), updatedBy: 'tech2' }));
  // a legal step (Start / Done) cannot carry other changes with it
  await denied(put(t, { status: 'In progress', started: '2026-11-28 10:00', title: 'Easy job' }));
  await denied(put(t, { status: 'In progress', started: '2026-11-28 10:00', priority: 'Low', due: '2099-01-01' }));
  await denied(put(t, { status: 'Done', done: '2026-11-28 10:00', doneNote: 'x', approval: 'Pending', assignee: 'tech2' }));
  await put(t, { status: 'In progress', started: '2026-11-28 10:00' });
  await denied(put(t, { status: 'Open', started: '' }));                          // no going back
});

/* ---------- supervisor ---------- */
await test('approval: done goes to Pending; approve, or send back with a reason', async () => {
  const { sup, as } = await world();
  ok(await mk(sup, { needApproval: true }));
  const t = await as('tech1', '2222');
  assert.strictEqual(ok(await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'x' })).task.approval, 'Pending');
  assert.match((await t.call('taskApprove', { id: 'T-0001' })).error, /Only a supervisor/);
  assert.match((await sup.call('taskApprove', { id: 'T-0001', approve: false })).error, /why the task is sent back/);
  const back = ok(await sup.call('taskApprove', { id: 'T-0001', approve: false, note: 'belt still loose' })).task;
  assert.deepStrictEqual([back.status, back.approval, back.done], ['Open', 'Required', '']);
  assert.match((await sup.call('taskApprove', { id: 'T-0001' })).error, /not waiting for approval/);
  ok(await t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'tightened' }));
  const a = ok(await sup.call('taskApprove', { id: 'T-0001', note: 'good' })).task;
  assert.deepStrictEqual([a.approval, a.approvalBy], ['Approved', 'sup']);
  assert.deepStrictEqual(ok(await sup.call('taskHistory', { id: 'T-0001' })).history.map(h => h.action), ['Created', 'Done', 'Sent back', 'Done', 'Approved']);
});
await test('edit: supervisor only; reassign resets a started job and tells the new person; cancel and reopen', async () => {
  const { sup, as } = await world();
  ok(await mk(sup));
  const t = await as('tech1', '2222');
  ok(await t.call('taskUpdate', { id: 'T-0001', status: 'In progress' }));
  assert.match((await t.call('taskEdit', { task: { id: 'T-0001', title: 'x' } })).error, /Only a supervisor/);
  const pete = await as('pete', '5555');
  assert.match((await pete.call('taskEdit', { task: { id: 'T-0001', title: 'x' } })).error, /Only a supervisor/);
  assert.match((await sup.call('taskEdit', { task: { id: 'T-0001', assignee: 'ops' } })).error, /who does the task/);
  const e = ok(await sup.call('taskEdit', { task: { id: 'T-0001', assignee: 'tech2', title: 'Fix belt now', priority: 'High', due: 'soon' } })).task;
  assert.deepStrictEqual([e.assignee, e.status, e.started, e.title, e.priority, e.due], ['tech2', 'Open', '', 'Fix belt now', 'High', '']);
  const t2 = await as('tech2', '2223');
  assert.deepStrictEqual(ok(await t2.call('pushInbox')).messages.map(m => m.kind), ['assigned']);
  await denied(getDoc(doc(t.db, 'tasks', 'T-0001')));   // the old assignee no longer sees it
  assert.strictEqual(ok(await sup.call('taskEdit', { task: { id: 'T-0001', status: 'Cancelled' } })).task.status, 'Cancelled');
  assert.match((await t2.call('taskUpdate', { id: 'T-0001', status: 'In progress' })).error, /cancelled/);
  assert.strictEqual(ok(await sup.call('taskEdit', { task: { id: 'T-0001', status: 'Open' } })).task.status, 'Open');
  const h = ok(await sup.call('taskHistory', { id: 'T-0001' })).history.map(x => x.action);
  assert.deepStrictEqual(h, ['Created', 'Started', 'Reassigned tech1 → tech2', 'Cancelled', 'Reopened']);
  // raw: the manager cannot hand a job to someone who is not a technician / operator
  const o = await raw(sup, 'T-0001');
  await denied(setDoc(doc(sup.db, 'tasks', 'T-0001'), touch(o, 'sup', { assignee: 'ops' })));
});
await test('the creator (tasks right, not a manager) sees the jobs they made', async () => {
  const { sup, as } = await world();
  const pete = await as('pete', '5555');
  ok(await mk(pete, { assignee: 'tech2' }));
  ok(await mk(sup, { assignee: 'tech1' }));
  assert.strictEqual((await raw(pete, 'T-0001')).createdBy, 'pete');
  await denied(getDoc(doc(pete.db, 'tasks', 'T-0002')));
});

/* ---------- photos ---------- */
await test('uploads: same change id twice gives the same photo; nobody overwrites a photo', async () => {
  const { as } = await world();
  const t = await as('tech1', '2222');
  const a = ok(await t.call('uploadPhoto', { type: 'Tasks', unit: 'T-1', kind: 'done', data: IMG, opId: 'op 1' }));
  const b = ok(await t.call('uploadPhoto', { type: 'Tasks', unit: 'T-1', kind: 'done', data: IMG, opId: 'op 1' }));
  assert.strictEqual(a.url, b.url); assert.strictEqual(b.existed, true); assert.match(a.url, /^fbphoto:/);
  assert.match((await t.call('uploadPhoto', { data: 'data:text/html;base64,PGI+' })).error, /Not an image/);
  const t2 = await as('tech2', '2223');
  await denied(setDoc(doc(t2.db, 'uploads', a.id), { data: IMG, thumb: '', by: 'tech2', type: '', unit: '', kind: '', at: serverTimestamp() }));
  await denied(setDoc(doc(t2.db, 'uploads', 'new1'), { data: IMG, thumb: '', by: 'tech1', type: '', unit: '', kind: '', at: serverTimestamp() }));
  assert.match((await t2.call('photoGet', { url: 'https://x' })).error, /Not a photo/);
});

/* ---------- work requests ---------- */
await test('requests: anyone asks, sees only their own; the supervisor approves into a work order or declines', async () => {
  const { sup, as } = await world();
  const skid = await as('skid', '3333'), t1 = await as('tech1', '2222');
  const ph = ok(await skid.call('uploadPhoto', { type: 'Tasks', unit: 'request', kind: 'req', data: IMG }));
  const r = ok(await skid.call('requestCreate', { request: { title: 'Oil leak', details: 'under the bobcat', assetNo: 'sh-1', urgency: 'High', photo: ph.url } }));
  assert.strictEqual(r.id, 'R-0001');
  ok(await t1.call('requestCreate', { request: { title: 'Light broken' } }));
  assert.match((await t1.call('requestCreate', { request: { title: '' } })).error, /Describe the problem/);
  assert.match((await t1.call('requestCreate', { request: { title: 'x', photo: 'javascript:1' } })).error, /photo link/);
  const mine = ok(await skid.call('requestList'));
  assert.deepStrictEqual(mine.requests.map(x => [x.id, x.asset, x.urgency, x.status]), [['R-0001', 'Shredder', 'High', 'Pending']]);
  assert.strictEqual(mine.canDecide, false);
  await denied(getDoc(doc(skid.db, 'requests', 'R-0002')));
  assert.strictEqual(ok(await sup.call('requestList')).requests.length, 2);
  assert.deepStrictEqual(ok(await sup.call('pushInbox')).messages.map(m => [m.kind, m.id]), [['request', 'R-0001'], ['request', 'R-0002']]);
  assert.match((await skid.call('requestDecide', { id: 'R-0001', decision: 'decline', note: 'no' })).error, /Only a supervisor/);
  await denied(updateDoc(doc(skid.db, 'requests', 'R-0001'), { status: 'Approved', decidedBy: 'skid' }));
  assert.match((await sup.call('requestDecide', { id: 'R-0002', decision: 'decline' })).error, /reason for declining/);
  ok(await sup.call('requestDecide', { id: 'R-0002', decision: 'decline', note: 'already fixed' }));
  const a = ok(await sup.call('requestDecide', { id: 'R-0001', decision: 'approve', assignee: 'tech1', due: '2026-12-01' }));
  assert.deepStrictEqual([a.status, a.order], ['Approved', 'T-0001']);
  assert.match((await sup.call('requestDecide', { id: 'R-0001', decision: 'decline', note: 'x' })).error, /already answered/);
  const task = (await t1.call('myTasks')).tasks[0];
  assert.deepStrictEqual([task.title, task.priority, task.equipment, task.equipmentNo], ['Oil leak', 'High', 'Shredder', 'SH-1']);
  assert.match(task.details, /^Request R-0001 from Sid Skid: under the bobcat\nPhoto: fbphoto:/);
  assert.deepStrictEqual(ok(await skid.call('pushInbox')).messages.map(m => [m.kind, m.status, m.order]), [['requestDecision', 'Approved', 'T-0001']]);
  assert.strictEqual(ok(await skid.call('requestList')).requests[0].order, 'T-0001');
});
await test('requests: at most 10 waiting per person; the database refuses fake ones', async () => {
  const { as } = await world();
  const t = await as('tech1', '2222');
  for (let i = 0; i < 10; i++) ok(await t.call('requestCreate', { request: { title: 'r' + i } }));
  assert.match((await t.call('requestCreate', { request: { title: 'one more' } })).error, /10 requests waiting/);
  const base = { id: 'R-0500', created: 'x', by: 'tech1', name: 'Tom', title: 'x', details: '', assetNo: '', asset: '', urgency: 'Normal',
                 photo: '', status: 'Pending', decidedBy: '', decided: '', note: '', order: '', createdAt: serverTimestamp() };
  await setDoc(doc(t.db, 'requests', 'R-0500'), base);
  await denied(setDoc(doc(t.db, 'requests', 'R-0501'), Object.assign({}, base, { id: 'R-0501', status: 'Approved' })));
  await denied(setDoc(doc(t.db, 'requests', 'R-0502'), Object.assign({}, base, { id: 'R-0502', by: 'tech2' })));
  await denied(setDoc(doc(t.db, 'counters', 'requests'), { n: 99 }));
  await denied(setDoc(doc(t.db, 'counters', 'tasks'), { n: 5 }));   // a counter starts at 1 and only goes up by one
});

/* ---------- comments ---------- */
await test('comments: the people on the job talk; an @mention lets someone in', async () => {
  const { sup, as } = await world();
  ok(await mk(sup));
  const t1 = await as('tech1', '2222'), t2 = await as('tech2', '2223');
  assert.match((await t2.call('comments', { id: 'T-0001' })).error, /assigned to someone else|permission/);
  assert.match((await t1.call('commentAdd', { id: 'T-0001', text: '  ' })).error, /Write a comment/);
  const c = ok(await t1.call('commentAdd', { id: 'T-0001', text: 'Need help @TECH2 and @nobody and @tech1' }));
  assert.deepStrictEqual(c.mentions, ['tech2']);
  const l = ok(await t2.call('comments', { id: 'T-0001' }));
  assert.deepStrictEqual(l.comments.map(x => [x.by, x.text]), [['tech1', 'Need help @TECH2 and @nobody and @tech1']]);
  assert(l.people.some(p => p.username === 'ops'));
  ok(await t2.call('commentAdd', { id: 'T-0001', text: 'on my way' }));
  assert.deepStrictEqual(ok(await t2.call('pushInbox')).messages.map(m => m.kind), ['mention']);
  assert.deepStrictEqual(ok(await sup.call('pushInbox')).messages.map(m => [m.kind, m.by]), [['comment', 'Tom Tech'], ['comment', 'Eli Elec']]);
  // raw: an outsider cannot add themselves to the conversation
  const skid = await as('skid', '3333');
  await denied(updateDoc(doc(skid.db, 'tasks', 'T-0001'), { mentioned: ['tech2', 'skid'] }));
  await denied(setDoc(doc(skid.db, 'tasks', 'T-0001', 'comments', 'c1'), { at: 'x', by: 'skid', name: 'S', text: 'hi', mentions: [], audio: '' }));
  // and a mentioned person cannot remove the others
  await denied(updateDoc(doc(t2.db, 'tasks', 'T-0001'), { mentioned: [] }));
});
await test('voice notes are kept and played back', async () => {
  const { sup, as } = await world();
  ok(await mk(sup));
  const t1 = await as('tech1', '2222');
  const audio = 'data:audio/webm;codecs=opus;base64,' + Buffer.from('opus').toString('base64');
  assert.match((await t1.call('commentAdd', { id: 'T-0001', audio: 'data:video/mp4;base64,AA==' })).error, /Not a voice note/);
  ok(await t1.call('commentAdd', { id: 'T-0001', audio }));
  const c = ok(await sup.call('comments', { id: 'T-0001' })).comments[0];
  assert.match(c.audio, /^fbvoice:/); assert.strictEqual(c.text, '');
  assert.strictEqual(ok(await sup.call('voiceGet', { url: c.audio })).data, audio);
});

/* ---------- templates ---------- */
await test('templates: supervisor saves and removes; people with the tasks right use them', async () => {
  const { sup, as } = await world();
  assert.match((await sup.call('taskTemplateSave', { template: { title: 'x' } })).error, /template name/);
  const a = ok(await sup.call('taskTemplateSave', { template: { name: 'Belt check', title: 'Check belts', priority: 'High', needPhoto: true, category: 'Mechanical' } }));
  assert.strictEqual(a.template.id, 'TP-001');
  ok(await sup.call('taskTemplateSave', { template: { name: 'Alarm test', title: 'Test alarm' } }));
  ok(await sup.call('taskTemplateSave', { template: { id: 'TP-001', name: 'Belt check', title: 'Check all belts', needPhoto: true } }));
  const pete = await as('pete', '5555');
  const l = ok(await pete.call('taskTemplates')).templates;
  assert.deepStrictEqual(l.map(x => [x.id, x.title]), [['TP-002', 'Test alarm'], ['TP-001', 'Check all belts']]);
  assert.match((await pete.call('taskTemplateSave', { template: { name: 'n', title: 't' } })).error, /Only a supervisor/);
  assert.match((await (await as('tech1', '2222')).call('taskTemplates')).error, /permission to create tasks/);
  ok(await sup.call('taskTemplateSave', { template: { id: 'TP-002', remove: true } }));
  assert.deepStrictEqual(ok(await sup.call('taskTemplates')).templates.map(x => x.id), ['TP-001']);
  assert.match((await sup.call('taskTemplateSave', { template: { id: 'TP-404', remove: true } })).error, /Template not found/);
});

/* ---------- inbox, queued changes, offline ---------- */
await test('inbox: read once, nobody reads someone else\'s, short notes only', async () => {
  const { sup, as } = await world();
  ok(await mk(sup));
  const t1 = await as('tech1', '2222'), t2 = await as('tech2', '2223');
  await denied(getDocs(collection(t2.db, 'inbox', 'tech1', 'items')));
  assert.strictEqual(ok(await t1.call('pushInbox')).messages.length, 1);
  assert.strictEqual(ok(await t1.call('pushInbox')).messages.length, 0);
  await denied(setDoc(doc(t2.db, 'inbox', 'tech1', 'items', 'm1'), { kind: 'x', id: '', title: 'x', by: 'x', from: 'sup', at: serverTimestamp() }));
  await denied(setDoc(doc(t2.db, 'inbox', 'tech1', 'items', 'm2'), { kind: 'x', id: '', title: 'x'.repeat(500), by: 'x', from: 'tech2', at: serverTimestamp() }));
});
await test('sync: queued task changes go through one by one, each with its own answer', async () => {
  const { sup, as } = await world();
  ok(await mk(sup)); ok(await mk(sup, { needNote: true }));
  const t = await as('tech1', '2222');
  const r = ok(await t.call('sync', { ops: [
    { id: 'a', action: 'taskUpdate', task: 'T-0001', status: 'In progress' },
    { id: 'b', action: 'taskUpdate', task: 'T-0002', status: 'Done' },
    { id: 'c', action: 'taskUpdate', task: 'T-0001', status: 'Done', note: 'ok' },
    { id: 'd', action: 'saveReadingX' }] }));
  assert.deepStrictEqual(r.results.map(x => [x.id, x.ok]), [['a', true], ['b', false], ['c', true], ['d', false]]);
  assert.match(r.results[1].error, /Write what was done/); assert.match(r.results[3].error, /Unknown change/);
  assert.match((await t.call('sync', {})).error, /No changes sent/);
});
await test('offline: finishing a job is kept on the phone and arrives when the connection is back', async () => {
  const { sup, as } = await world();
  ok(await mk(sup));
  const t = await as('tech1', '2222');
  ok(await t.call('myTasks'));                          // the phone has the job
  await fsSdk.disableNetwork(t.db);
  let settled = false;
  const p = t.call('taskUpdate', { id: 'T-0001', status: 'Done', note: 'done in the basement' }).then(r => { settled = true; return r; });
  await new Promise(r => setTimeout(r, 1500));
  assert.strictEqual(settled, false, 'waits for the server, the change is held on the phone');
  assert.strictEqual(((await fsSdk.getDocFromCache(doc(t.db, 'tasks', 'T-0001'))).data()).status, 'Done', 'the phone already shows it done');
  await fsSdk.enableNetwork(t.db);
  ok(await p);
  assert.strictEqual((await raw(sup, 'T-0001')).doneNote, 'done in the basement');
});

finish('work orders');
