// Shared plumbing for the Firebase test suites (emulators: Firestore 8080, Auth 9099, project demo-holoul).
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { initializeApp } from 'firebase/app';
import * as authSdk from 'firebase/auth';
import * as fsSdk from 'firebase/firestore';

const require = createRequire(import.meta.url);
export const HoloulFB = require('../fbapi.js');
export const PROJECT = 'demo-holoul';
export const sdk = Object.assign({}, authSdk, fsSdk);
export const IMG = 'data:image/jpeg;base64,' + Buffer.from('fake jpeg bytes').toString('base64');
export const SIG = 'data:image/png;base64,' + Buffer.from('signature').toString('base64');
export const { doc, setDoc, getDoc, getDocs, collection, updateDoc, serverTimestamp } = fsSdk;
export { authSdk, fsSdk };
fsSdk.setLogLevel('silent');   // refused writes are expected in these tests

export async function wipe() {
  await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: 'DELETE' });
  await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE' });
}
let seq = 0;
/** One phone: its own Firebase app (and the second app used to create accounts). */
export function device(opts) {
  const n = ++seq, cfg = { apiKey: 'demo-key', projectId: PROJECT, authDomain: PROJECT + '.firebaseapp.com' };
  const app = initializeApp(cfg, 'd' + n), helper = initializeApp(cfg, 'c' + n);
  const auth = authSdk.getAuth(app), creatorAuth = authSdk.getAuth(helper);
  authSdk.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  authSdk.connectAuthEmulator(creatorAuth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const db = fsSdk.getFirestore(app);
  fsSdk.connectFirestoreEmulator(db, '127.0.0.1', 8080);
  const fb = HoloulFB.create(Object.assign({ sdk, db, auth, creatorAuth, failDelay: 0 }, opts || {}));
  return { fb, db, auth, call: (action, body) => fb.call(Object.assign({ action }, body || {})) };
}
export async function denied(p) {
  try { await p; } catch (e) { assert.match(String(e.code || e.message), /permission-denied|PERMISSION_DENIED/); return; }
  assert.fail('write was allowed');
}
export const ok = r => { assert(r && r.ok, JSON.stringify(r)); return r; };

/** Supervisor sup/1111, technicians tech1/2222 and tech2/2223, pete/5555 (all rights), skid/3333, ops/4444, two machines. */
export async function world() {
  await wipe();
  const sup = device();
  ok(await sup.call('setupFirst', { setup: { name: 'Sam Super', username: 'sup', pin: '1111' } }));
  const add = async e => ok(await sup.call('employeeSave', { employee: e }));
  await add({ name: 'Tom Tech', username: 'tech1', pin: '2222', role: 'Mech-Technician' });
  await add({ name: 'Eli Elec', username: 'tech2', pin: '2223', role: 'Elec-Technician' });
  await add({ name: 'Pete Perm', username: 'pete', pin: '5555', role: 'Elec-Technician', perms: { tasks: true, equipment: true, spares: true } });
  await add({ name: 'Sid Skid', username: 'skid', pin: '3333', role: 'Skid loader Operator' });
  await add({ name: 'Olga Ops', username: 'ops', pin: '4444', role: 'Operations Manager' });
  ok(await sup.call('equipmentSave', { item: { name: 'Shredder', line: 'L1', no: 'SH-1', location: 'Hall A', photo: IMG } }));
  ok(await sup.call('equipmentSave', { item: { name: 'Conveyor', line: 'L1', no: 'BC-16', photo: IMG } }));
  const as = async (u, pin) => { const d = device(); ok(await d.call('login', { username: u, pin })); return d; };
  return { sup, as };
}

let pass = 0, fail = 0; const failures = [];
export async function test(name, fn) {
  if (process.env.TRACE) console.log("\n> " + name);
  let timer;
  const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timed out after 30 s')), 30000); });
  try { await Promise.race([fn(), limit]); pass++; process.stdout.write('.'); }
  catch (e) { fail++; failures.push(name + '\n     ' + String(e && e.stack || e).split("\n").slice(0, 16).join('\n     ')); process.stdout.write('F'); }
  finally { clearTimeout(timer); }
}
export function finish(title) {
  console.log(`\n${title}: ${pass} passed, ${fail} failed`);
  failures.forEach(f => console.log(' ✗ ' + f));
  process.exit(fail ? 1 : 0);   // a timed-out test may leave a pending write behind
}
