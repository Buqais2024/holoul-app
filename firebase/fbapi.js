/* Holoul Maintenance — Firebase backend that runs in the browser (Spark plan: no server code).
 *
 * Same actions and the same answers as Code.gs, so the UI does not change:
 *   const fb = HoloulFB.create({ sdk, app });   await fb.call({ action: 'employees' })
 * `sdk` is an object with the Firebase modular functions (from gstatic in the browser, from npm in tests).
 * Security is enforced by firestore.rules; the checks here give clear messages and keep the data tidy.
 *
 * Phase 1: sign-in, first-time setup, employees, equipment, spare parts, photos. See PLAN.md.
 */
(function (g) {
  'use strict';

  const MANAGER_ROLES = ['Supervisor', 'Operations Manager'];
  const TECH_ROLES = ['Mech-Technician', 'Elec-Technician'];
  const ROLE_EQUIPMENT = { 'Forklift Operator': 'Forklift', 'Skid loader Operator': 'Bobcat' };
  const ASSIGNABLE_ROLES = TECH_ROLES.concat(Object.keys(ROLE_EQUIPMENT));
  const EMPLOYEE_ROLES = TECH_ROLES.concat(Object.keys(ROLE_EQUIPMENT), MANAGER_ROLES);
  const EMPLOYEE_EQUIPMENT = ['Forklift', 'Bobcat'];
  const AUTO_READINGS = ['Amp Rec', 'Vibration Rec', 'Thermo Rec'];
  const AUTO_PERIODS = [
    { label: 'Weekly', key: 'weekly' }, { label: 'Monthly', key: 'monthly' }, { label: 'Quarterly', key: 'quarterly' },
    { label: 'Semi-annual', key: 'semiannual' }, { label: 'Yearly', key: 'yearly' }
  ];
  const PHOTO_SLOTS = ['main', 'extra1', 'extra2'];
  const MAIL_DOMAIN = 'holoul.app';
  const PIN_PREFIX = 'holoul-';         // Firebase passwords need 6+ characters; PINs are 4–8 digits
  const TZ = 'Asia/Riyadh';
  const SESSION_DAYS = 7;
  const MAX_PHOTO_CHARS = 950000;       // a Firestore document holds at most 1 MiB

  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const lc = s => String(s || '').trim().toLowerCase();
  const clean = (s, max) => String(s == null ? '' : s).trim().slice(0, max || 200);
  const safeKey = s => clean(s, 80).replace(/[\\\/:*?"<>|#%{}~&\[\]]+/g, '-').replace(/\s+/g, ' ').replace(/^[-.\s]+|[-.\s]+$/g, '') || 'item';
  const roleEquipment = role => (has(ROLE_EQUIPMENT, role) ? ROLE_EQUIPMENT[role] : '');
  const isManagerRole = r => MANAGER_ROLES.indexOf(r) >= 0;
  const equipmentKey = (no, name) => safeKey(no && !/^-+$/.test(no) ? no : name);
  const spareKey = (kind, no) => safeKey((kind === 'mechanical' ? 'M-' : 'E-') + String(no || '').trim());
  const mailFor = (username, gen) => lc(username) + '@g' + gen + '.' + MAIL_DOMAIN;
  const passFor = pin => PIN_PREFIX + pin;
  const disp = v => (v === '' || v == null ? '' : String(v));

  function accessFor(role) {
    if (isManagerRole(role)) return ['Dashboard', 'Tasks', 'PM', 'Amp Rec', 'Vibration Rec', 'Thermo Rec'];
    if (TECH_ROLES.indexOf(role) >= 0) return ['Amp Rec', 'Vibration Rec', 'Thermo Rec'];
    if (roleEquipment(role)) return [roleEquipment(role)];
    return [];
  }
  function permsOf(u) {
    const m = isManagerRole(u.role), p = u.perms || {};
    return { manager: m, tasks: m || !!p.tasks, equipment: m || !!p.equipment, spares: m || !!p.spares };
  }
  function publicUser(u) {
    const perms = permsOf(u);
    return { id: u.id, name: u.name, username: u.username, role: u.role, equipment: u.equipment || '',
             access: accessFor(u.role), manager: perms.manager, perms: perms };
  }
  const isManager = u => !!u && isManagerRole(u.role);
  const canEditEquipment = u => !!u && u.perms.equipment;
  const canEditSpares = u => !!u && u.perms.spares;
  const canSeeEquipment = u => !!u && (u.perms.equipment || u.perms.manager);
  const canSeeSpares = u => !!u && (u.perms.spares || u.perms.manager);

  /** A number from a form ('' when empty). Text is refused. */
  function numCell(v, label) {
    const s = clean(v, 20).replace(/,/g, '');
    if (s === '') return '';
    if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(label + ' must be a number');
    return Number(s);
  }
  function todayIso(now) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  /** Errors from Firebase in words the UI already shows. */
  function friendly(err) {
    const code = String((err && err.code) || '');
    if (code === 'permission-denied' || /PERMISSION_DENIED|insufficient permissions/i.test(String(err && err.message))) return 'You do not have permission for this';
    if (code === 'unavailable' || code === 'auth/network-request-failed') return 'No connection — try again when online';
    if (code === 'auth/requires-recent-login') return 'Sign out and in again, then change your PIN';
    if (code === 'auth/too-many-requests') return 'Too many tries — wait a few minutes and try again';
    return String((err && err.message) || err);
  }

  function create(opts) {
    const sdk = opts.sdk;
    const db = opts.db || sdk.getFirestore(opts.app);
    const auth = opts.auth || sdk.getAuth(opts.app);
    // A second app instance creates accounts, so the supervisor stays signed in on the main one.
    const creatorAuth = opts.creatorAuth || null;
    const shrink = opts.shrink || (async d => ({ data: d, thumb: '' }));   // the browser loader passes a canvas resizer
    const now = opts.now || (() => new Date());
    const failDelay = opts.failDelay == null ? 800 : opts.failDelay;
    const { doc, getDoc, getDocs, collection, query, where, writeBatch, runTransaction, serverTimestamp } = sdk;

    const ref = (...p) => doc(db, ...p);
    const stamp = me => ({ updated: serverTimestamp(), updatedBy: me.username });
    let cachedMe = null;

    /* ---------- who is signed in ---------- */

    async function currentUser() {
      const a = auth.currentUser;
      if (!a || !a.email) return null;
      const username = a.email.split('@')[0];
      if (cachedMe && cachedMe.uid === a.uid && cachedMe.username === username && cachedMe.at > Date.now() - 60000) return cachedMe.user;
      let snap;
      try { snap = await getDoc(ref('users', username)); } catch (err) { return null; }
      const u = snap.exists() ? snap.data() : null;
      if (!u || u.uid !== a.uid || u.active !== true) { cachedMe = null; return null; }
      const user = publicUser(u);
      cachedMe = { uid: a.uid, username, user, at: Date.now() };
      return user;
    }
    async function withUser(fn) {
      const user = await currentUser();
      if (!user) return { ok: false, auth: true, error: 'Session expired — please sign in again' };
      return fn(user);
    }

    async function login(username, pin) {
      username = lc(username); pin = clean(pin, 8);
      if (!username || !pin) return { ok: false, error: 'Enter username and PIN' };
      const wrong = async () => { await sleep(failDelay); return { ok: false, error: 'Wrong username or PIN' }; };
      if (!/^[a-z0-9._-]{3,30}$/.test(username)) return wrong();
      const l = await getDoc(ref('logins', username));
      if (!l.exists()) return wrong();
      try {
        await sdk.signInWithEmailAndPassword(auth, mailFor(username, l.data().gen), passFor(pin));
      } catch (err) {
        const c = String(err && err.code);
        if (/invalid-credential|wrong-password|user-not-found|invalid-login/.test(c)) return wrong();
        throw err;
      }
      const snap = await getDoc(ref('users', username));
      const u = snap.exists() ? snap.data() : null;
      if (!u || u.uid !== auth.currentUser.uid) { await sdk.signOut(auth); return wrong(); }
      if (!u.active) { await sdk.signOut(auth); return { ok: false, error: 'Account is inactive — contact your supervisor' }; }
      cachedMe = null;
      return { ok: true, token: 'firebase', expires: Date.now() + SESSION_DAYS * 864e5, user: publicUser(u) };
    }

    async function logout() { cachedMe = null; await sdk.signOut(auth); return { ok: true }; }

    /** Is first-time setup still open? */
    async function setupStatus() {
      const s = await getDoc(ref('meta', 'setup'));
      return { ok: true, open: !s.exists() };
    }

    /** First start: creates the first supervisor and closes setup for good. */
    async function setupFirst(f) {
      f = f || {};
      const name = clean(f.name, 80), username = lc(f.username), pin = clean(f.pin, 8);
      if (!name) throw new Error('Enter the full name');
      if (!/^[a-z0-9._-]{3,30}$/.test(username)) throw new Error('Username: 3 to 30 letters, digits, dot, dash or underscore');
      if (!/^\d{4,8}$/.test(pin)) throw new Error('PIN must be 4 to 8 digits');
      if (!(await setupStatus()).open) throw new Error('This app is already set up — sign in instead');
      let cred;
      try { cred = await sdk.createUserWithEmailAndPassword(auth, mailFor(username, 1), passFor(pin)); }
      catch (err) {
        // an earlier attempt made the account but did not finish: carry on with it
        if (String(err && err.code) !== 'auth/email-already-in-use') throw err;
        try { cred = await sdk.signInWithEmailAndPassword(auth, mailFor(username, 1), passFor(pin)); }
        catch (e) { throw new Error('This username was started with another PIN — use that PIN or another username'); }
      }
      const b = writeBatch(db);
      b.set(ref('users', username), { id: 'U001', name, username, role: 'Supervisor', equipment: '', active: true,
        perms: { tasks: true, equipment: true, spares: true }, uid: cred.user.uid, gen: 1,
        updated: serverTimestamp(), updatedBy: username });
      b.set(ref('logins', username), { gen: 1 });
      b.set(ref('meta', 'counters'), { user: 1 }, { merge: true });
      b.set(ref('meta', 'setup'), { by: username, at: serverTimestamp() });
      await b.commit();
      cachedMe = null;
      return login(username, pin);
    }

    /* ---------- employees ---------- */

    async function allUsers() {
      return (await getDocs(collection(db, 'users'))).docs.map(d => d.data()).filter(u => !u.renamedTo);
    }
    const sortById = list => list.sort((a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true }));

    async function assignable() {
      return sortById((await allUsers()).filter(u => u.active && ASSIGNABLE_ROLES.indexOf(u.role) >= 0))
        .map(u => ({ username: u.username, name: u.name, role: u.role, id: u.id }));
    }

    async function employeesList(user) {
      if (!isManager(user)) throw new Error('Only a supervisor can see the team list');
      const list = sortById(await allUsers()).map(u => ({ id: u.id, name: u.name, username: u.username, role: u.role,
        equipment: u.equipment || '', active: !!u.active, perms: { tasks: !!(u.perms || {}).tasks,
        equipment: !!(u.perms || {}).equipment, spares: !!(u.perms || {}).spares } }));
      return { ok: true, roles: EMPLOYEE_ROLES, equipment: EMPLOYEE_EQUIPMENT, employees: list };
    }

    /** A new sign-in account for username (generation gen). Uses the second app, so this phone stays signed in. */
    async function newAccount(username, gen, pin) {
      if (!creatorAuth) throw new Error('Accounts can only be created from the app');
      const cred = await sdk.createUserWithEmailAndPassword(creatorAuth, mailFor(username, gen), passFor(pin));
      const uid = cred.user.uid;
      await sdk.signOut(creatorAuth);
      return uid;
    }

    /** Adds or updates one employee. A blank PIN on an existing employee keeps the current PIN. */
    async function employeeSave(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can manage employees');
      f = f || {};
      const name = clean(f.name, 80);
      if (!name) throw new Error('Enter the full name');
      const username = clean(f.username, 30);
      if (!/^[A-Za-z0-9._-]{3,30}$/.test(username)) throw new Error('Username: 3 to 30 letters, digits, dot, dash or underscore');
      const uname = lc(username);
      const role = clean(f.role, 60);
      if (EMPLOYEE_ROLES.indexOf(role) < 0) throw new Error('Choose a valid role');
      const pin = clean(f.pin, 8);
      const isNew = !f.id;
      if ((isNew || pin !== '') && !/^\d{4,8}$/.test(pin)) throw new Error('PIN must be 4 to 8 digits');
      const active = f.active !== false;
      const p = f.perms || {};
      const perms = { tasks: !!p.tasks, equipment: !!p.equipment, spares: !!p.spares };

      const users = await allUsers();
      const cur = isNew ? null : users.filter(u => String(u.id) === String(f.id))[0];
      if (!isNew && !cur) throw new Error('Employee not found — reload the list');
      const dup = (await getDoc(ref('users', uname))).data();
      if (dup && (isNew || dup.id !== cur.id) && !dup.renamedTo) throw new Error('This username is already used');
      const self = cur && cur.username === user.username;
      if (self && (!active || role !== user.role)) throw new Error('You cannot deactivate yourself or change your own role');
      const renamed = cur && cur.username !== uname;
      if (renamed && self) throw new Error('You cannot change your own username');
      if (renamed && !pin) throw new Error('Enter a new PIN to change the username');

      let id = cur ? cur.id : '';
      if (isNew) {
        id = await runTransaction(db, async tx => {
          const c = await tx.get(ref('meta', 'counters'));
          const n = Math.max((c.exists() && c.data().user) || 0, ...users.map(u => Number(String(u.id).replace(/\D/g, '')) || 0)) + 1;
          tx.set(ref('meta', 'counters'), { user: n }, { merge: true });
          return 'U' + String(n).padStart(3, '0');
        });
      }

      // Sign-in account: a new person, a new username, or a new PIN for someone else gets a fresh account.
      // The generation always climbs past whatever this username used before (dup is the current record
      // for an edit, or an old record left behind by a rename), so a fresh account never collides.
      let uid = cur ? cur.uid : '', gen = cur ? cur.gen : 0;
      if (self && pin) {
        await sdk.updatePassword(auth.currentUser, passFor(pin));
      } else if (isNew || renamed || pin) {
        gen = (dup ? dup.gen : 0) + 1;
        uid = await newAccount(uname, gen, pin);
      }

      const b = writeBatch(db);
      b.set(ref('users', uname), { id, name, username: uname, role, equipment: roleEquipment(role), active, perms, uid, gen,
        updated: serverTimestamp(), updatedBy: user.username });
      b.set(ref('logins', uname), { gen });
      if (renamed) {
        const old = Object.assign({}, cur, { active: false, renamedTo: uname, updated: serverTimestamp(), updatedBy: user.username });
        b.set(ref('users', cur.username), old);
      }
      await b.commit();
      cachedMe = null;
      return { ok: true, id, row: uname };
    }

    /* ---------- equipment ---------- */

    const bySeq = list => list.sort((a, b) => (a.seq || 0) - (b.seq || 0));
    function equipmentOut(d) {
      const e = d.data();
      return { name: e.name, no: e.no || '', line: e.line || '', loc: e.loc || '', cat: e.cat || '', row: d.id,
               deleted: e.status === 'Deleted', auto: e.auto || '', seq: e.seq || 0 };
    }
    async function equipmentList(withDeleted) {
      const all = bySeq((await getDocs(collection(db, 'equipment'))).docs.map(equipmentOut));
      return all.filter(e => withDeleted || !e.deleted).map(e => { delete e.seq; return e; });
    }

    /** Validates the automation form and returns the rule text ('' = no automation). */
    async function autoFromForm(a) {
      if (!a || !a.reading) return '';
      const reading = clean(a.reading, 20);
      if (AUTO_READINGS.indexOf(reading) < 0) throw new Error('Choose a valid reading for the automation task');
      const eligible = (await allUsers()).filter(u => u.active && TECH_ROLES.indexOf(u.role) >= 0 && accessFor(u.role).indexOf(reading) >= 0);
      const people = [];
      [].concat(a.assignees || []).forEach(n => {
        const u = eligible.filter(x => lc(x.username) === lc(n))[0];
        if (!u) throw new Error('Choose technicians who record ' + reading);
        if (people.indexOf(u.username) < 0) people.push(u.username);
      });
      if (!people.length) throw new Error('Choose who does the task');
      let label;
      if (a.basis === 'hours') {
        const h = Math.round(Number(a.hours));
        if (!(h >= 1 && h <= 100000)) throw new Error('Enter the running hours between 1 and 100000');
        label = h + ' h';
      } else {
        const p = AUTO_PERIODS.filter(x => x.key === a.period || x.label === a.period)[0];
        if (!p) throw new Error('Choose how often the task repeats');
        label = p.label;
      }
      return reading + ' | ' + label + ' | ' + people.join(', ');
    }

    async function equipmentSave(user, f) {
      if (!canEditEquipment(user)) throw new Error('You do not have permission to change equipment');
      f = f || {};
      const isNew = !f.row;
      const name = clean(f.name, 120), line = clean(f.line, 80), no = clean(f.no, 60).replace(/^-+$/, '');
      const loc = clean(f.location, 40), cat = clean(f.category, 80);
      if (!name) throw new Error('Enter the equipment name');
      if (!line) throw new Error('Choose the line / system');
      if (f.photo) checkImage(f.photo);
      if (isNew && !f.photo) throw new Error('Add a main photo for the new equipment');
      if (f.auto !== undefined && !isManager(user)) throw new Error('Only a supervisor can set the automation task');
      const auto = f.auto === undefined ? undefined : await autoFromForm(f.auto);
      const r = isNew ? ref('equipment', 'E' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)) : ref('equipment', String(f.row));
      let old = null;
      if (!isNew) {
        const s = await getDoc(r);
        if (!s.exists()) throw new Error('Row not found — reload the list and try again');
        old = s.data();
      }
      const oldKey = old ? equipmentKey(old.no, old.name) : '';
      const newKey = equipmentKey(no, name);
      const data = Object.assign({}, old || { status: 'Active', auto: '', seq: Date.now() },
        { name, no, line, loc, cat }, auto === undefined ? {} : { auto }, stamp(user));
      if (oldKey && oldKey !== newKey) await movePhotos('equipment', oldKey, newKey, user);
      const b = writeBatch(db);
      b.set(r, data);
      await b.commit();
      if (f.photo) await savePhoto(user, 'equipment', newKey, 'main', f.photo);
      return { ok: true, row: r.id, key: newKey, auto };
    }

    async function setStatus(coll, id, status, user) {
      if (status !== 'Active' && status !== 'Deleted') throw new Error('Unknown status');
      const r = ref(coll, String(id || '-'));
      const s = await getDoc(r);
      if (!s.exists()) throw new Error('Row not found — reload the list and try again');
      const b = writeBatch(db);
      b.set(r, Object.assign({}, s.data(), { status }, stamp(user)));
      await b.commit();
      return { ok: true };
    }
    async function equipmentStatus(user, row, status) {
      if (!canEditEquipment(user)) throw new Error('You do not have permission to change equipment');
      return setStatus('equipment', row, status, user);
    }

    /* ---------- spare parts ---------- */

    function spareOut(d) {
      const p = d.data(), deleted = p.status === 'Deleted';
      if (p.kind === 'mechanical') {
        const rem = p.available === '' && p.used === '' ? '' : (Number(p.available) || 0) - (Number(p.used) || 0);
        const status = rem === '' ? '' : (rem < (Number(p.required) || 0) ? 'LOW STOCK' : 'OK');
        return { row: d.id, no: p.no, name: p.name || '', required: disp(p.required), available: disp(p.available),
                 used: disp(p.used), remaining: disp(rem), status, machine: p.machine || '', deleted, seq: p.seq || 0 };
      }
      return { row: d.id, no: p.no, brand: p.brand || '', desc: p.desc || '', qty: disp(p.qty), deleted, seq: p.seq || 0, kind: 'electrical' };
    }
    async function sparesList(withDeleted) {
      const docs = (await getDocs(collection(db, 'spares'))).docs;
      const pick = kind => bySeq(docs.filter(d => d.data().kind === kind).map(spareOut))
        .filter(p => withDeleted || !p.deleted).map(p => { delete p.seq; delete p.kind; return p; });
      return { electrical: pick('electrical'), mechanical: pick('mechanical') };
    }

    async function spareSave(user, f) {
      if (!canEditSpares(user)) throw new Error('You do not have permission to change spare parts');
      f = f || {};
      const kind = f.kind === 'mechanical' ? 'mechanical' : 'electrical';
      const isNew = !f.row;
      const no = clean(f.no, 60);
      if (!no) throw new Error('Enter the part number');
      if (f.photo) checkImage(f.photo);
      if (isNew && !f.photo) throw new Error('Add a main photo for the new spare part');
      let fields;
      if (kind === 'mechanical') {
        const name = clean(f.name, 200), machine = clean(f.machine, 80);
        if (!name) throw new Error('Enter the part name');
        fields = { no, name, machine, required: numCell(f.required, 'Required qty'), available: numCell(f.available, 'Available qty'),
                   used: numCell(f.used, 'Used qty') };
      } else {
        const desc = clean(f.desc, 200), brand = clean(f.brand, 60);
        if (!desc) throw new Error('Enter the description');
        fields = { no, brand, desc, qty: numCell(f.qty, 'Quantity') };
      }
      const r = isNew ? ref('spares', 'S' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)) : ref('spares', String(f.row));
      let old = null;
      if (!isNew) {
        const s = await getDoc(r);
        if (!s.exists() || s.data().kind !== kind) throw new Error('Row not found — reload the list and try again');
        old = s.data();
      }
      const oldKey = old ? spareKey(kind, old.no) : '', key = spareKey(kind, no);
      const data = Object.assign({}, old || { kind, status: 'Active', seq: Date.now() }, fields, stamp(user));
      if (oldKey && oldKey !== key) await movePhotos('spare', oldKey, key, user);
      const b = writeBatch(db);
      b.set(r, data);
      await b.commit();
      if (f.photo) await savePhoto(user, 'spare', key, 'main', f.photo);
      return { ok: true, row: r.id, key };
    }
    async function spareStatus(user, kind, row, status) {
      if (!canEditSpares(user)) throw new Error('You do not have permission to change spare parts');
      return setStatus('spares', row, status, user);
    }

    /* ---------- photos (Firestore documents, Spark has no Storage) ---------- */

    function checkImage(dataUrl) {
      if (!/^data:image\/[\w.+-]+;base64,./.test(String(dataUrl || ''))) throw new Error('Not an image');
    }
    const photoId = (kind, key, slot) => kind + '__' + key + '__' + slot;
    function itemAccess(user, kind, write) {
      const ok = kind === 'equipment' ? (write ? canEditEquipment(user) : canSeeEquipment(user))
                                      : (write ? canEditSpares(user) : canSeeSpares(user));
      if (!ok) throw new Error('You do not have permission for this');
    }
    async function savePhoto(user, kind, key, slot, dataUrl) {
      checkImage(dataUrl);
      const small = await shrink(dataUrl);
      if (small.data.length > MAX_PHOTO_CHARS) throw new Error('Photo is too large (8 MB max)');
      const b = writeBatch(db);
      b.set(ref('photos', photoId(kind, key, slot)), { kind, key, slot, data: small.data, thumb: small.thumb || '', ...stamp(user) });
      await b.commit();
    }
    /** The item's number changed: keep its photos under the new key. */
    async function movePhotos(kind, oldKey, newKey, user) {
      const b = writeBatch(db);
      let n = 0;
      for (const slot of PHOTO_SLOTS) {
        const s = await getDoc(ref('photos', photoId(kind, oldKey, slot)));
        if (!s.exists() || (await getDoc(ref('photos', photoId(kind, newKey, slot)))).exists()) continue;
        b.set(ref('photos', photoId(kind, newKey, slot)), Object.assign({}, s.data(), { key: newKey }, stamp(user)));
        b.delete(s.ref);
        n++;
      }
      if (n) await b.commit();
    }
    async function itemPhotos(user, kind, key) {
      if (kind !== 'equipment' && kind !== 'spare') throw new Error('Unknown item type');
      itemAccess(user, kind, false);
      const k = safeKey(key), out = {};
      for (const slot of PHOTO_SLOTS) {
        const s = await getDoc(ref('photos', photoId(kind, k, slot)));
        if (s.exists()) out[slot] = { id: s.id, url: s.data().data, thumb: s.data().thumb || s.data().data };
      }
      return { ok: true, photos: out };
    }
    async function itemPhotoSave(user, kind, key, slot, dataUrl) {
      if (kind !== 'equipment' && kind !== 'spare') throw new Error('Unknown item type');
      if (PHOTO_SLOTS.indexOf(slot) < 0) throw new Error('Unknown photo slot');
      itemAccess(user, kind, true);
      await savePhoto(user, kind, safeKey(key), slot, dataUrl);
      return { ok: true };
    }

    /* ---------- one-time import of the basics (file made by export.gs) ---------- */

    /** Users (with their current PINs), equipment, spare parts and photos. Safe to run again:
     *  people and items that are already here are skipped, so nothing is doubled. */
    async function importBasics(user, data, progress) {
      if (!isManager(user)) throw new Error('Only a supervisor can import data');
      if (!data || data.format !== 'holoul-export' || data.version !== 1) throw new Error('This is not a Holoul export file');
      const tell = typeof progress === 'function' ? progress : () => {};
      const report = { users: { added: [], skipped: [] }, equipment: 0, spares: 0, photos: 0, photoErrors: 0 };

      // people: each gets a sign-in account with the PIN they use today
      const have = {};
      (await allUsers()).forEach(u => { have[u.username] = u; });
      let maxId = 0;
      for (const x of data.users || []) {
        const uname = lc(x.username);
        maxId = Math.max(maxId, Number(String(x.id).replace(/\D/g, '')) || 0);
        const why = !/^[a-z0-9._-]{3,30}$/.test(uname) ? 'username not valid'
          : have[uname] ? 'already here'
          : EMPLOYEE_ROLES.indexOf(x.role) < 0 ? 'unknown role "' + x.role + '"'
          : !/^\d{4,8}$/.test(String(x.pin || '')) ? 'PIN is not 4 to 8 digits — add them by hand' : '';
        if (why) { report.users.skipped.push(uname + ': ' + why); continue; }
        tell('Account ' + uname);
        const uid = await newAccount(uname, 1, String(x.pin));
        const p = x.perms || {};
        const b = writeBatch(db);
        b.set(ref('users', uname), { id: clean(x.id, 20) || 'U' + uname, name: clean(x.name, 80) || uname, username: uname,
          role: x.role, equipment: roleEquipment(x.role), active: !!x.active,
          perms: { tasks: !!p.tasks, equipment: !!p.equipment, spares: !!p.spares }, uid, gen: 1, ...stamp(user) });
        b.set(ref('logins', uname), { gen: 1 });
        await b.commit();
        have[uname] = true;
        report.users.added.push(uname);
      }
      await runTransaction(db, async tx => {
        const c = await tx.get(ref('meta', 'counters'));
        tx.set(ref('meta', 'counters'), { user: Math.max((c.exists() && c.data().user) || 0, maxId) }, { merge: true });
      });

      // items keep the sheet's order; an item already imported (same import id) is skipped
      async function putAll(coll, rows) {
        const there = new Set((await getDocs(collection(db, coll))).docs.map(d => d.id));
        let b = writeBatch(db), n = 0, added = 0;
        for (const [id, row] of rows) {
          if (there.has(id)) continue;
          b.set(ref(coll, id), Object.assign(row, stamp(user)));
          added++;
          if (++n === 400) { await b.commit(); b = writeBatch(db); n = 0; }
        }
        if (n) await b.commit();
        return added;
      }
      const num = v => { const s = String(v == null ? '' : v).replace(/,/g, '').trim(); return s !== '' && isFinite(Number(s)) ? Number(s) : ''; };
      tell('Equipment');
      report.equipment = await putAll('equipment', (data.equipment || []).map((e, i) => ['X' + String(e.row || i + 2).padStart(5, '0'), {
        name: clean(e.name, 120) || 'Equipment', no: clean(e.no, 60), line: clean(e.line, 80) || clean(e.cat, 80) || 'General',
        loc: clean(e.loc, 40), cat: clean(e.cat, 80), status: e.deleted ? 'Deleted' : 'Active', auto: clean(e.auto, 500), seq: i + 1 }]));
      tell('Spare parts');
      const sp = data.spares || {};
      report.spares = await putAll('spares', (sp.electrical || []).filter(p => clean(p.no, 60)).map((p, i) => ['XE' + String(p.row || i + 2).padStart(5, '0'), {
        kind: 'electrical', no: clean(p.no, 60), brand: clean(p.brand, 60), desc: clean(p.desc, 200), qty: num(p.qty),
        status: p.deleted ? 'Deleted' : 'Active', seq: i + 1 }])
        .concat((sp.mechanical || []).filter(p => clean(p.no, 60)).map((p, i) => ['XM' + String(p.row || i + 2).padStart(5, '0'), {
          kind: 'mechanical', no: clean(p.no, 60), name: clean(p.name, 200), machine: clean(p.machine, 80), required: num(p.required),
          available: num(p.available), used: num(p.used), status: p.deleted ? 'Deleted' : 'Active', seq: i + 1 }])));

      // photos last: they are the slow part, and a failed one does not stop the rest
      const photos = data.photos || [];
      for (let i = 0; i < photos.length; i++) {
        const ph = photos[i];
        if ((ph.kind !== 'equipment' && ph.kind !== 'spare') || PHOTO_SLOTS.indexOf(ph.slot) < 0) { report.photoErrors++; continue; }
        tell('Photo ' + (i + 1) + ' / ' + photos.length);
        try {
          if ((await getDoc(ref('photos', photoId(ph.kind, safeKey(ph.key), ph.slot)))).exists()) continue;
          await savePhoto(user, ph.kind, safeKey(ph.key), ph.slot, ph.data);
          report.photos++;
        } catch (err) { report.photoErrors++; }
      }
      cachedMe = null;
      return Object.assign({ ok: true }, report);
    }

    /* ---------- the door the UI knocks on ---------- */

    async function getAll(user) {
      // Readings, checklists and tasks arrive in later phases (see PLAN.md).
      return { ok: true, today: todayIso(now()), user, pages: {}, tasks: [], pushKey: '' };
    }

    const routes = {
      login: b => login(b.username, b.pin),
      logout: () => logout(),
      setupStatus: () => setupStatus(),
      setupFirst: b => setupFirst(b.setup),
      me: () => withUser(u => ({ ok: true, user: u })),
      getAll: () => withUser(u => getAll(u)),
      people: () => withUser(async u => {
        if (!u.perms.tasks) throw new Error('You do not have permission to create tasks');
        return { ok: true, assignable: await assignable() };
      }),
      employees: () => withUser(u => employeesList(u)),
      employeeSave: b => withUser(u => employeeSave(u, b.employee)),
      equipment: b => withUser(async u => {
        if (!canSeeEquipment(u)) throw new Error('You do not have access to equipment');
        const all = !!b.all && canEditEquipment(u);
        return { ok: true, equipment: await equipmentList(all), offline: {} };
      }),
      equipmentSave: b => withUser(u => equipmentSave(u, b.item)),
      equipmentStatus: b => withUser(u => equipmentStatus(u, b.row, b.status)),
      spares: b => withUser(async u => {
        if (!canSeeSpares(u)) throw new Error('You do not have access to spare parts');
        const all = !!b.all && canEditSpares(u);
        return { ok: true, spares: await sparesList(all), stock: {}, low: [], vendors: [] };
      }),
      spareSave: b => withUser(u => spareSave(u, b.item)),
      spareStatus: b => withUser(u => spareStatus(u, b.kind, b.row, b.status)),
      itemPhotos: b => withUser(u => itemPhotos(u, b.kind, b.key)),
      itemPhotoSave: b => withUser(u => itemPhotoSave(u, b.kind, b.key, b.slot, b.data)),
      importBasics: b => withUser(u => importBasics(u, b.data, b.progress)),
      ping: async () => ({ ok: true, app: 'Holoul Maintenance (Firebase)', version: 1 })
    };

    /** Same contract as doPost in Code.gs: always resolves to { ok, ... }. */
    async function call(body) {
      body = body || {};
      const fn = has(routes, body.action) ? routes[body.action] : null;
      if (!fn) return { ok: false, error: 'Unknown action' };
      try { return await fn(body); }
      catch (err) {
        // refused by the rules: maybe this account was deactivated or replaced (PIN reset) a moment ago
        if (friendly(err) === 'You do not have permission for this' && auth.currentUser) {
          cachedMe = null;
          if (!(await currentUser())) return { ok: false, auth: true, error: 'Session expired — please sign in again' };
        }
        return { ok: false, error: friendly(err) };
      }
    }

    return { call, routes, currentUser, actions: Object.keys(routes) };
  }

  /** Browser helper: shrinks a photo so it fits in one Firestore document, plus a small thumbnail. */
  function canvasShrink(maxSide, quality) {
    function draw(img, side, q) {
      const s = Math.min(1, side / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', q);
    }
    return dataUrl => new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => {
        let side = maxSide || 1280, q = quality || 0.72, data = draw(img, side, q);
        while (data.length > MAX_PHOTO_CHARS && side > 400) { side = Math.round(side * 0.8); q = Math.max(0.5, q - 0.06); data = draw(img, side, q); }
        res({ data, thumb: draw(img, 240, 0.6) });
      };
      img.onerror = () => rej(new Error('Not an image'));
      img.src = dataUrl;
    });
  }

  const api = { create, canvasShrink, mailFor, passFor, publicUser, accessFor, safeKey, equipmentKey, spareKey };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else g.HoloulFB = api;
})(typeof window !== 'undefined' ? window : globalThis);
