// Phase 4: stock movements, vendors, purchase orders, procedures, shifts and the schedule.
import assert from 'node:assert';
import { world, device, denied, ok, test, finish, IMG, doc, setDoc, getDoc, getDocs, collection, updateDoc, serverTimestamp, fsSdk } from './helpers.mjs';

const TZ = 'Asia/Riyadh';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const plus = n => new Date(new Date(today() + 'T09:00:00Z').getTime() + n * 864e5).toISOString().slice(0, 10);
const weekday = iso => new Date(iso + 'T09:00:00Z').getUTCDay();

/** The world, plus two spare parts: electrical E-1 (10 in stock) and mechanical M-7 (20 available, 2 used, 5 required). */
async function store() {
  const W = await world();
  const e = ok(await W.sup.call('spareSave', { item: { kind: 'electrical', no: 'E-1', brand: 'ABB', desc: 'Contactor', qty: '10', photo: IMG } }));
  const m = ok(await W.sup.call('spareSave', { item: { kind: 'mechanical', no: 'M-7', name: 'Blade', required: '5', available: '20', used: '2', machine: 'Shredder', photo: IMG } }));
  return Object.assign(W, { E: e.row, M: m.row });
}
const part = (d, action, p) => d.call(action, { part: p });
const spare = async (d, id) => (await getDoc(doc(d.db, 'spares', id))).data();
const job = async (sup, who, extra) => ok(await sup.call('taskCreate', { task: Object.assign({ title: 'Fix', assignee: who || 'tech1' }, extra || {}) })).task.id;

/* ---------- stock ---------- */
await test('receive, use, count: the part follows; prices, value and the history are kept', async () => {
  const { sup } = await store();
  assert.deepStrictEqual(ok(await part(sup, 'partReceive', { kind: 'electrical', no: 'E-1', qty: '5', cost: '12.5' })), { ok: true, balance: 15 });
  assert.strictEqual(ok(await part(sup, 'partUse', { kind: 'electrical', no: 'E-1', qty: 3 })).balance, 12);
  assert.match((await part(sup, 'partUse', { kind: 'electrical', no: 'E-1', qty: 13 })).error, /Only 12 in stock/);
  assert.match((await part(sup, 'partUse', { kind: 'electrical', no: 'E-1', qty: 0 })).error, /above 0/);
  assert.match((await part(sup, 'partUse', { kind: 'electrical', no: 'E-9', qty: 1 })).error, /Part not found/);
  assert.deepStrictEqual(ok(await part(sup, 'partCount', { kind: 'electrical', no: 'E-1', counted: '11' })), { ok: true, balance: 11, difference: -1 });
  const i = ok(await sup.call('partInfo', { kind: 'electrical', no: 'E-1' }));
  assert.deepStrictEqual([i.part.onHand, i.stock.cost, i.value, i.used90, i.low], [11, 12.5, 137.5, 3, false]);
  assert.deepStrictEqual(i.moves.map(m => [m.type, m.qty, m.balance, m.cost]), [['Count', -1, 11, 12.5], ['Used', -3, 12, 12.5], ['Received', 5, 15, 12.5]]);
  // mechanical: use raises "used", receive raises "available", a count sets on hand
  assert.strictEqual(ok(await part(sup, 'partUse', { kind: 'mechanical', no: 'M-7', qty: 4 })).balance, 14);
  assert.strictEqual(ok(await part(sup, 'partReceive', { kind: 'mechanical', no: 'M-7', qty: 1 })).balance, 15);
  assert.strictEqual(ok(await part(sup, 'partCount', { kind: 'mechanical', no: 'M-7', counted: 9 })).balance, 9);
  const s = ok(await sup.call('spares')).spares.mechanical[0];
  assert.deepStrictEqual([s.available, s.used, s.remaining], ['15', '6', '9']);
});
await test('low stock: shown in the list, announced to the managers once until it recovers', async () => {
  const { sup, as } = await store();
  ok(await part(sup, 'partDetails', { kind: 'electrical', no: 'E-1', min: '4', bin: 'A-3' }));
  assert.match((await part(sup, 'partDetails', { kind: 'mechanical', no: 'M-7', min: '4' })).error, /Required qty/);
  assert.match((await part(sup, 'partDetails', { kind: 'electrical', no: 'E-1', vendorId: 'V999' })).error, /Vendor not found/);
  ok(await part(sup, 'partUse', { kind: 'electrical', no: 'E-1', qty: 6 }));
  ok(await part(sup, 'partUse', { kind: 'electrical', no: 'E-1', qty: 1 }));
  const ops = await as('ops', '4444');
  assert.deepStrictEqual(ok(await ops.call('pushInbox')).messages.map(m => [m.kind, m.id]), [['lowstock', 'e:E-1']]);
  const l = ok(await sup.call('spares'));
  assert.deepStrictEqual(l.low, ['e:E-1']); assert.deepStrictEqual(l.stock['e:E-1'], { cost: null, vendorId: '', min: 4, bin: 'A-3' });
  ok(await part(sup, 'partReceive', { kind: 'electrical', no: 'E-1', qty: 10 }));
  ok(await part(sup, 'partUse', { kind: 'electrical', no: 'E-1', qty: 10 }));
  assert.strictEqual(ok(await ops.call('pushInbox')).messages.length, 1, 'recovered, then low again: one more message');
  // mechanical: low when the remaining is under the required quantity
  ok(await part(sup, 'partUse', { kind: 'mechanical', no: 'M-7', qty: 14 }));
  assert.deepStrictEqual(ok(await sup.call('spares')).low.sort(), ['e:E-1', 'm:M-7']);
});
await test('a technician uses and returns parts on their own work order; no prices for them', async () => {
  const { sup, as, E } = await store();
  ok(await part(sup, 'partReceive', { kind: 'electrical', no: 'E-1', qty: 2, cost: '7' }));
  const id = await job(sup, 'tech1');
  const t = await as('tech1', '2222');
  assert.match((await part(t, 'partUse', { kind: 'electrical', no: 'E-1', qty: 1 })).error, /permission to log parts/);
  assert.strictEqual(ok(await part(t, 'partUse', { kind: 'electrical', no: 'E-1', qty: 3, order: id })).balance, 9);
  assert.match((await part(t, 'partUse', { kind: 'electrical', no: 'E-1', type: 'Returned', qty: 4, order: id })).error, /Only 3 of this part/);
  assert.strictEqual(ok(await part(t, 'partUse', { kind: 'electrical', no: 'E-1', type: 'Returned', qty: 1, order: id })).balance, 10);
  assert.strictEqual(ok(await part(t, 'partUse', { kind: 'mechanical', no: 'M-7', qty: 2, order: id })).balance, 16);
  assert.match((await part(t, 'partReceive', { kind: 'electrical', no: 'E-1', qty: 1 })).error, /permission/);
  assert.match((await part(t, 'partCount', { kind: 'electrical', no: 'E-1', counted: 1 })).error, /permission/);
  const mine = ok(await t.call('taskParts', { id }));
  assert.deepStrictEqual(mine.lines.map(l => [l.no, l.qty, l.cost]), [['E-1', 2, undefined], ['M-7', 2, undefined]]);
  assert.strictEqual(mine.total, null); assert(mine.moves.every(m => m.cost === null)); assert.strictEqual(mine.canAdd, true);
  const full = ok(await sup.call('taskParts', { id }));
  assert.deepStrictEqual(full.lines.map(l => [l.no, l.qty, l.cost]), [['E-1', 2, 14], ['M-7', 2, 0]]);
  assert.strictEqual(full.total, 14);
  const t2 = await as('tech2', '2223');
  assert.match((await part(t2, 'partUse', { kind: 'electrical', no: 'E-1', qty: 1, order: id })).error, /permission to log parts/);
  assert.match((await t2.call('taskParts', { id })).error, /permission to see the parts/);
  assert.match((await part(t, 'partUse', { kind: 'electrical', no: 'E-1', qty: 1, order: 'T-9999' })).error, /Work order not found/);
  await denied(getDocs(collection(t.db, 'partStock')));
  assert.strictEqual((await spare(sup, E)).qty, 10);
});
await test('stock (raw): a technician cannot change quantities except through a matching movement on their job', async () => {
  const { sup, as, E, M } = await store();
  const id = await job(sup, 'tech1'), other = await job(sup, 'tech2');
  const t = await as('tech1', '2222');
  ok(await part(t, 'partUse', { kind: 'electrical', no: 'E-1', qty: 1, order: id }));   // an older movement
  ok(await part(t, 'partUse', { kind: 'electrical', no: 'E-1', qty: 1, order: id }));   // the latest one (lastMove)
  ok(await part(t, 'partUse', { kind: 'electrical', no: 'E-1', type: 'Returned', qty: 1, order: id }));
  const e0 = await spare(t, E), m0 = await spare(t, M);
  const stampT = { updated: serverTimestamp(), updatedBy: 'tech1' };
  const move = (o) => Object.assign({ at: 'x', ms: 1, key: 'e:E-1', kind: 'electrical', no: 'E-1', name: 'Contactor', type: 'Used', qty: -1, balance: 8,
    order: id, orderAssignee: 'tech1', orderCreator: 'sup', cost: null, by: 'tech1', note: '', spareId: E }, o || {});
  const pair = async (spareId, sparePatch, mv, mid, base) => {
    const b = fsSdk.writeBatch(t.db);
    b.set(doc(t.db, 'spares', spareId), Object.assign({}, base || e0, sparePatch, { lastMove: mid }, stampT));
    b.set(doc(t.db, 'partMoves', mid), mv);
    return b.commit();
  };
  await denied(updateDoc(doc(t.db, 'spares', E), Object.assign({ qty: 100 }, stampT)));                     // no movement
  await denied(pair(E, { qty: 100 }, move(), 'mv1'));                                                       // movement says -1
  await denied(pair(E, { qty: 8 }, move({ order: other, orderAssignee: 'tech2' }), 'mv2'));                 // someone else's job
  await denied(pair(E, { qty: 8 }, move({ cost: 999 }), 'mv3'));                                            // a price
  await denied(pair(E, { qty: 12 }, move({ type: 'Received', qty: 3 }), 'mv4'));                            // receiving is not theirs
  await denied(pair(E, { qty: 8, brand: 'Fake' }, move(), 'mv5'));                                          // other fields
  await denied(pair(E, { qty: -1 }, move({ qty: -10 }), 'mv6'));                                            // below zero
  await denied(pair(M, { available: 10, used: 0 }, move({ key: 'm:M-7', kind: 'mechanical', spareId: M, qty: -8 }), 'mv7', m0));  // lowering "available"
  const moves = (await getDocs(fsSdk.query(collection(t.db, 'partMoves'), fsSdk.where('orderAssignee', '==', 'tech1')))).docs;
  const oldUse = moves.filter(d => d.id !== e0.lastMove && d.data().type === 'Used')[0];
  await denied(updateDoc(doc(t.db, 'spares', E), Object.assign({ qty: 8, lastMove: oldUse.id }, stampT)));    // an old -1 movement again
  await denied(pair(E, { qty: 8 }, move({ orderCreator: 'tech2' }), 'mv9'));                                // shown to someone else
  await pair(E, { qty: 8 }, move(), 'mv8');                                                                 // the honest one passes
  assert.strictEqual((await spare(sup, E)).qty, 8);
});
await test('parts search: for parts people and for anyone with an open job', async () => {
  const { sup, as } = await store();
  const t = await as('tech1', '2222');
  assert.match((await t.call('partsLookup', { q: '' })).error, /permission to log parts/);
  await job(sup, 'tech1');
  const r = ok(await t.call('partsLookup', { q: 'shred' }));
  assert.deepStrictEqual(r.parts, [{ kind: 'mechanical', no: 'M-7', name: 'Blade', onHand: 18, sub: 'Shredder' }]);
  assert.strictEqual(ok(await sup.call('partsLookup', { q: '' })).parts.length, 2);
});

/* ---------- vendors and purchase orders ---------- */
await test('vendors: parts people keep the list; names are unique, e-mails checked', async () => {
  const { sup, as } = await store();
  assert.match((await sup.call('vendorSave', { vendor: { name: '' } })).error, /vendor name/);
  assert.match((await sup.call('vendorSave', { vendor: { name: 'ABB', email: 'nope' } })).error, /valid email/);
  assert.strictEqual(ok(await sup.call('vendorSave', { vendor: { name: 'ABB Jeddah', phone: '012', email: 'a@b.sa' } })).id, 'V001');
  const pete = await as('pete', '5555');
  assert.strictEqual(ok(await pete.call('vendorSave', { vendor: { name: 'Siemens' } })).id, 'V002');
  assert.match((await pete.call('vendorSave', { vendor: { name: 'abb jeddah' } })).error, /already exists/);
  ok(await sup.call('vendorSave', { vendor: { id: 'V002', name: 'Siemens KSA', active: false } }));
  const l = ok(await sup.call('vendors'));
  assert.deepStrictEqual(l.vendors.map(v => [v.id, v.name, v.active]), [['V001', 'ABB Jeddah', true], ['V002', 'Siemens KSA', false]]);
  assert.deepStrictEqual(ok(await sup.call('spares')).vendors.map(v => v.id), ['V001'], 'the parts list offers active vendors only');
  ok(await part(sup, 'partDetails', { kind: 'electrical', no: 'E-1', vendorId: 'V001' }));
  assert.strictEqual(ok(await sup.call('partInfo', { kind: 'electrical', no: 'E-1' })).vendor.name, 'ABB Jeddah');
  const t = await as('tech1', '2222');
  assert.match((await t.call('vendors')).error, /access to spare parts/);
  await denied(getDocs(collection(t.db, 'vendors')));
});
await test('purchase order: requested, approved, ordered, received in two deliveries; stock follows', async () => {
  const { sup, as } = await store();
  ok(await sup.call('vendorSave', { vendor: { name: 'ABB' } }));
  ok(await part(sup, 'partDetails', { kind: 'electrical', no: 'E-1', cost: '10' }));
  const pete = await as('pete', '5555');
  const P = lines => pete.call('poCreate', { po: { vendorId: 'V001', lines, note: 'urgent' } });
  assert.match((await P([])).error, /at least one part/);
  assert.match((await P([{ kind: 'electrical', no: 'E-1', qty: 1 }, { kind: 'electrical', no: 'E-1', qty: 2 }])).error, /listed twice/);
  assert.match((await P([{ kind: 'electrical', no: 'E-1', qty: 'lots' }])).error, /above 0/);
  const r = ok(await P([{ kind: 'electrical', no: 'E-1', qty: 4 }, { kind: 'mechanical', no: 'M-7', qty: 2, cost: '50' }]));
  assert.deepStrictEqual([r.id, r.order.status, r.order.total, r.order.vendor], ['PO-0001', 'Requested', 140, 'ABB']);
  assert.deepStrictEqual(ok(await sup.call('pushInbox')).messages.map(m => [m.kind, m.title]), [['po', '2 parts · ABB']]);
  assert.match((await pete.call('poDecide', { id: 'PO-0001', decision: 'approve' })).error, /Only a supervisor/);
  assert.match((await pete.call('poOrder', { id: 'PO-0001' })).error, /Only an approved/);
  ok(await sup.call('poDecide', { id: 'PO-0001', decision: 'approve' }));
  assert.match((await sup.call('poDecide', { id: 'PO-0001', decision: 'reject', note: 'x' })).error, /already answered/);
  assert.deepStrictEqual(ok(await pete.call('pushInbox')).messages.map(m => [m.kind, m.status]), [['poDecision', 'Approved']]);
  ok(await pete.call('poOrder', { id: 'PO-0001' }));
  assert.match((await pete.call('poReceive', { id: 'PO-0001', lines: [{ index: 0, qty: 5 }] })).error, /only 4 still expected/);
  assert.strictEqual(ok(await pete.call('poReceive', { id: 'PO-0001', lines: [{ index: 0, qty: 3 }] })).order.status, 'Partly received');
  assert.match((await pete.call('poCancel', { id: 'PO-0001' })).error, /already received/);
  const done = ok(await pete.call('poReceive', { id: 'PO-0001' })).order;
  assert.deepStrictEqual([done.status, done.lines.map(l => l.got)], ['Received', [4, 2]]);
  const s = ok(await sup.call('spares')).spares;
  assert.deepStrictEqual([s.electrical[0].qty, s.mechanical[0].available], ['14', '22']);
  assert.strictEqual(ok(await sup.call('partInfo', { kind: 'mechanical', no: 'M-7' })).stock.cost, 50, 'the price on the order becomes the part price');
  assert.match((await pete.call('poReceive', { id: 'PO-0001' })).error, /not waiting for delivery/);
});
await test('purchase order: reject needs a reason; the requester may cancel while it waits; the database keeps the steps', async () => {
  const { sup, as } = await store();
  const pete = await as('pete', '5555');
  const mk = () => pete.call('poCreate', { po: { lines: [{ kind: 'electrical', no: 'E-1', qty: 1 }] } });
  ok(await mk()); ok(await mk()); ok(await mk());
  assert.match((await sup.call('poDecide', { id: 'PO-0001', decision: 'reject' })).error, /reason for rejecting/);
  ok(await sup.call('poDecide', { id: 'PO-0001', decision: 'reject', note: 'too dear' }));
  ok(await pete.call('poCancel', { id: 'PO-0002', note: 'not needed' }));
  ok(await sup.call('poDecide', { id: 'PO-0003', decision: 'approve' }));
  assert.match((await pete.call('poCancel', { id: 'PO-0003' })).error, /permission to cancel/);
  const l = ok(await pete.call('poList'));
  assert.deepStrictEqual(l.orders.map(o => [o.id, o.status]), [['PO-0003', 'Approved'], ['PO-0002', 'Cancelled'], ['PO-0001', 'Rejected']]);
  assert.strictEqual(l.canDecide, false);
  assert.match((await (await as('tech1', '2222')).call('poList')).error, /permission to see purchase orders/);
  // raw: pete cannot approve, skip a step or reopen
  const raw = async id => (await getDoc(doc(pete.db, 'purchaseOrders', id))).data();
  const st = { updated: serverTimestamp(), updatedBy: 'pete' };
  ok(await mk());
  await denied(setDoc(doc(pete.db, 'purchaseOrders', 'PO-0004'), Object.assign(await raw('PO-0004'), { status: 'Approved', decidedBy: 'pete' }, st)));
  await denied(setDoc(doc(pete.db, 'purchaseOrders', 'PO-0004'), Object.assign(await raw('PO-0004'), { status: 'Received' }, st)));
  await denied(setDoc(doc(pete.db, 'purchaseOrders', 'PO-0001'), Object.assign(await raw('PO-0001'), { status: 'Requested' }, st)));
  await denied(setDoc(doc(pete.db, 'purchaseOrders', 'PO-0003'), Object.assign(await raw('PO-0003'), { status: 'Ordered', total: 1 }, st)));
  await setDoc(doc(pete.db, 'purchaseOrders', 'PO-0003'), Object.assign(await raw('PO-0003'), { status: 'Ordered', ordered: 'x' }, st));
});

/* ---------- procedures ---------- */
const STEPS = [{ text: 'Guard in place?', type: 'passfail' }, { text: 'Why missing', type: 'text', showIf: { step: 's1', when: 'fail' } },
               { text: 'Belt tension', type: 'number', unit: 'mm', min: 5, max: 10 }, { text: 'Area clean', type: 'check', required: false }];
await test('procedures: supervisor writes the steps; conditions and limits are checked', async () => {
  const { sup, as } = await store();
  const S = (p) => sup.call('procedureSave', { procedure: Object.assign({ name: 'Shredder audit', steps: STEPS, failAssignee: 'tech2' }, p) });
  assert.match((await S({ name: '' })).error, /procedure name/);
  assert.match((await S({ steps: [] })).error, /at least one step/);
  assert.match((await S({ steps: [{ text: 'a', showIf: { step: 's1' } }] })).error, /earlier step/);
  assert.match((await S({ steps: [{ text: 'n', type: 'number' }, { text: 'b', showIf: { step: 's1' } }] })).error, /only on a pass\/fail/);
  assert.match((await S({ steps: [{ text: 'n', type: 'number', min: 9, max: 1 }] })).error, /minimum is above/);
  assert.match((await S({ failAssignee: 'ops' })).error, /when a step fails/);
  const p = ok(await S({})).procedure;
  assert.deepStrictEqual([p.id, p.steps.length, p.steps[1].showIf, p.steps[2].max, p.steps[3].required], ['P-001', 4, { step: 's1', when: 'fail' }, 10, false]);
  ok(await sup.call('procedureSave', { procedure: { name: 'Old', steps: [{ text: 'x' }], active: false } }));
  const t = await as('tech1', '2222');
  assert.match((await t.call('procedureSave', { procedure: { name: 'x', steps: STEPS } })).error, /Only a supervisor/);
  assert.deepStrictEqual(ok(await t.call('procedures')).procedures.map(x => x.id), ['P-001']);
  assert.deepStrictEqual(ok(await sup.call('procedures')).procedures.map(x => x.id), ['P-001', 'P-002']);
});
await test('a run: answers checked; failures make one work order and tell the managers', async () => {
  const { sup, as } = await store();
  ok(await sup.call('procedureSave', { procedure: { name: 'Shredder audit', steps: STEPS, failAssignee: 'tech2', category: 'Safety' } }));
  const t = await as('tech1', '2222');
  const run = answers => t.call('procedureRun', { procedureId: 'P-001', assetNo: 'SH-1', answers });
  assert.match((await run({})).error, /Answer this step: Guard/);
  assert.match((await run({ s1: { v: 'fail' } })).error, /note for the failed step/);
  assert.match((await run({ s1: { v: 'fail', note: 'gone' } })).error, /Write an answer: Why missing/);
  const good = ok(await run({ s1: { v: 'pass' }, s3: { v: '7' } }));
  assert.deepStrictEqual([good.run, good.failed, good.order], ['RN-0001', 0, '']);
  const bad = ok(await run({ s1: { v: 'fail', note: 'gone' }, s2: { v: 'stolen' }, s3: { v: '12' } }));
  assert.deepStrictEqual([bad.run, bad.failed, bad.order], ['RN-0002', 2, 'T-0001']);
  const t2 = await as('tech2', '2223');
  const w = ok(await t2.call('myTasks')).tasks[0];
  assert.deepStrictEqual([w.title, w.source, w.priority, w.category, w.equipmentNo], ['Failed check: Shredder audit — Shredder', 'Procedure', 'High', 'Safety', 'SH-1']);
  assert.match(w.details, /Run RN-0002 found 2 problem\(s\):\n- Guard in place\?: gone\n- Belt tension: 12 mm is outside 5 – 10/);
  assert.deepStrictEqual(ok(await sup.call('pushInbox')).messages.map(m => m.kind).sort(), ['procedureFail']);
  assert.deepStrictEqual(ok(await t.call('procedureRuns')).runs.map(r => [r.id, r.result]), [['RN-0002', 'Failed'], ['RN-0001', 'Passed']]);
  assert.strictEqual(ok(await t2.call('procedureRuns')).runs.length, 0);
  const a = ok(await sup.call('procedureAudit', { id: 'RN-0002' }));
  assert.deepStrictEqual(a.steps.map(s => [s.text, s.result]), [['Guard in place?', 'fail'], ['Why missing', 'pass'], ['Belt tension', 'fail'], ['Area clean', 'skip']]);
  assert.match((await t2.call('procedureAudit', { id: 'RN-0002' })).error, /permission to see this run/);
});
await test('a work order with a procedure cannot be finished before the procedure is done (app and database)', async () => {
  const { sup, as } = await store();
  ok(await sup.call('procedureSave', { procedure: { name: 'Audit', steps: [{ text: 'OK?' }] } }));
  ok(await sup.call('procedureSave', { procedure: { name: 'Other', steps: [{ text: 'OK?' }] } }));
  assert.match((await sup.call('taskCreate', { task: { title: 'x', assignee: 'tech1', procedure: 'P-404' } })).error, /Procedure not found/);
  const id = await job(sup, 'tech1', { procedure: 'P-001' });
  const t = await as('tech1', '2222');
  assert.match((await t.call('taskUpdate', { id, status: 'Done' })).error, /Complete the procedure/);
  const o = (await getDoc(doc(t.db, 'tasks', id))).data();
  await denied(setDoc(doc(t.db, 'tasks', id), Object.assign({}, o, { status: 'Done', done: 'x', updatedAt: serverTimestamp(), updatedBy: 'tech1' })));
  await denied(setDoc(doc(t.db, 'taskRuns', id), { run: 'RN-0099', by: 'tech1' }));          // no such run
  assert.match((await t.call('procedureRun', { procedureId: 'P-002', taskId: id, answers: { s1: { v: 'pass' } } })).error, /uses another procedure/);
  const t2 = await as('tech2', '2223');
  assert.match((await t2.call('procedureRun', { procedureId: 'P-001', taskId: id, answers: { s1: { v: 'pass' } } })).error, /assigned to someone else/);
  ok(await t.call('procedureRun', { procedureId: 'P-001', taskId: id, answers: { s1: { v: 'pass' } } }));
  assert.match((await t.call('procedureRun', { procedureId: 'P-001', taskId: id, answers: { s1: { v: 'pass' } } })).error, /already completed/);
  ok(await t.call('taskUpdate', { id, status: 'Done' }));
  assert.match((await t.call('procedureRun', { procedureId: 'P-001', taskId: id, answers: { s1: { v: 'pass' } } })).error, /already completed|finished/);
});
await test('procedures (raw): no fake runs, no work orders without a failed run', async () => {
  const { sup, as } = await store();
  ok(await sup.call('procedureSave', { procedure: { name: 'Audit', steps: [{ text: 'OK?' }] } }));
  const id = await job(sup, 'tech2', { procedure: 'P-001' });
  const t = await as('tech1', '2222');
  const runDoc = o => Object.assign({ id: 'RN-0050', procedureId: 'P-001', procedure: 'Audit', taskId: '', assetNo: '', asset: '', by: 'tech1', name: 'Tom',
    at: 'x', answers: {}, failed: 0, result: 'Passed', order: '', atServer: serverTimestamp() }, o || {});
  await setDoc(doc(t.db, 'procedureRuns', 'RN-0050'), runDoc());                                  // a free-standing run is fine
  await denied(setDoc(doc(t.db, 'procedureRuns', 'RN-0051'), runDoc({ id: 'RN-0051', by: 'tech2' })));
  // a run that marks someone else's work order as done
  const b = fsSdk.writeBatch(t.db);
  b.set(doc(t.db, 'procedureRuns', 'RN-0052'), runDoc({ id: 'RN-0052', taskId: id }));
  b.set(doc(t.db, 'taskRuns', id), { run: 'RN-0052', by: 'tech1' });
  await denied(b.commit());
  // a "procedure" work order that no failed run names
  const base = (await getDoc(doc(sup.db, 'tasks', id))).data();
  await denied(setDoc(doc(t.db, 'tasks', 'T-0080'), Object.assign({}, base, { id: 'T-0080', createdBy: 'tech1', source: 'Procedure', runId: 'RN-0050',
    procedure: '', assignee: 'tech2', updatedAt: serverTimestamp(), updatedBy: 'tech1' })));
  // a real failed run names its own work order; it cannot be used to make more
  const failed = ok(await t.call('procedureRun', { procedureId: 'P-001', answers: { s1: { v: 'fail', note: 'broken' } } }));
  assert(failed.order, 'the failed run made a work order');
  await denied(setDoc(doc(t.db, 'tasks', 'T-0081'), Object.assign({}, base, { id: 'T-0081', createdBy: 'tech1', source: 'Procedure', runId: failed.run,
    procedure: '', assignee: 'tech2', updatedAt: serverTimestamp(), updatedBy: 'tech1' })));
  await denied(getDoc(doc(t.db, 'procedureRuns', 'RN-0099')).then(() => getDocs(collection(t.db, 'procedureRuns'))));
});

/* ---------- shifts, time off, schedule ---------- */
await test('shifts and time off: warnings when a job lands on a day off; clashes listed', async () => {
  const { sup, as } = await store();
  const day = plus(14), dow = weekday(day);
  assert.match((await sup.call('availabilitySave', { availability: { username: 'ops', workDays: [0], hours: 8 } })).error, /Choose a person/);
  assert.match((await sup.call('availabilitySave', { availability: { username: 'tech1', workDays: [0], hours: 30 } })).error, /between 0 and 24/);
  ok(await sup.call('availabilitySave', { availability: { username: 'tech1', workDays: [0, 1, 2, 3, 4, 5, 6].filter(d => d !== dow), hours: 6 } }));
  const w = ok(await sup.call('taskCreate', { task: { title: 'Weekend job', assignee: 'tech1', due: day } }));
  assert.strictEqual(w.warning, 'Tom Tech is not working on ' + day + ' (Day off)');
  const leave = plus(20);
  const j = await job(sup, 'tech2', { due: leave });
  assert.match((await sup.call('timeOffAdd', { timeOff: { username: 'tech2', from: plus(22), to: plus(19) } })).error, /before the start/);
  const o = ok(await sup.call('timeOffAdd', { timeOff: { username: 'tech2', from: plus(19), to: plus(21), type: 'Sick' } }));
  assert.deepStrictEqual([o.id, o.clashes], ['O-001', [j]]);
  assert.match(ok(await sup.call('taskEdit', { task: { id: j, priority: 'High' } })).warning, /Eli Elec is not working on .* \(Sick\)/);
  const a = ok(await sup.call('availability'));
  assert.deepStrictEqual(a.people.find(p => p.username === 'tech1').hours, 6);
  assert.deepStrictEqual(a.people.find(p => p.username === 'skid').workDays, [0, 1, 2, 3, 4]);
  assert.deepStrictEqual(a.timeOff.map(x => [x.id, x.username, x.type]), [['O-001', 'tech2', 'Sick']]);
  ok(await sup.call('timeOffDelete', { id: 'O-001' }));
  assert.strictEqual(ok(await sup.call('availability')).timeOff.length, 0);
  const t = await as('tech1', '2222');
  assert.match((await t.call('availability')).error, /Only a supervisor/);
  await denied(setDoc(doc(t.db, 'availability', 'tech1'), { username: 'tech1', workDays: [], hours: 0, updated: serverTimestamp(), updatedBy: 'tech1' }));
  await denied(getDocs(collection(t.db, 'timeOff')));
});
await test('schedule: a week per person with load and estimates; moving a job checks the day', async () => {
  const { sup, as } = await store();
  const t = await as('tech1', '2222');
  const old = await job(sup, 'tech1', { equipmentNo: 'SH-1', title: 'Belt' });
  ok(await t.call('taskUpdate', { id: old, status: 'Done', hours: '3' }));
  const from = plus(7 - weekday(plus(7)));            // a Sunday a week or two ahead
  const due = plus(7 - weekday(plus(7)) + 1);         // its Monday
  const a = await job(sup, 'tech1', { equipmentNo: 'SH-1', title: 'Belt', due });
  await job(sup, 'tech1', { title: 'No date' });
  const e = ok(await sup.call('estimate', { equipmentNo: 'SH-1', title: 'belt' }));
  assert.deepStrictEqual([e.hours, e.n, e.basis], [3, 1, 'same machine and job']);
  const s = ok(await sup.call('schedule', { from }));
  assert.strictEqual(s.days.length, 7); assert.strictEqual(s.days[0], from);
  const me = s.people.find(p => p.username === 'tech1');
  const cell = me.cells.find(c => c.date === due);
  assert.deepStrictEqual([cell.status, cell.capacity, cell.load, cell.tasks.map(x => [x.id, x.hours])], ['work', 8, 3, [[a, 3]]]);
  assert.deepStrictEqual(me.unscheduled.map(x => x.title), ['No date']);
  assert.strictEqual(me.cells.find(c => weekday(c.date) === 5).status, 'rest', 'Friday is a day off by default');
  const friday = s.days.find(d => weekday(d) === 5);
  const m = await sup.call('scheduleMove', { id: a, due: friday });
  assert.deepStrictEqual([m.ok, m.conflict, m.reason], [false, true, 'Day off']);
  assert.strictEqual(ok(await sup.call('scheduleMove', { id: a, due: friday, force: true })).task.due, friday);
  assert.strictEqual(ok(await sup.call('scheduleMove', { id: a, due: due, assignee: 'tech2' })).task.assignee, 'tech2');
  assert.match((await sup.call('scheduleMove', { id: old, due })).error, /Only open work orders/);
  assert.match((await t.call('schedule', {})).error, /Only a supervisor/);
  const pete = await as('pete', '5555');
  assert.strictEqual(ok(await pete.call('estimate', { title: 'Belt' })).hours, null, 'only the jobs they made count for them');
});

finish('stock, purchasing, procedures, schedule');
