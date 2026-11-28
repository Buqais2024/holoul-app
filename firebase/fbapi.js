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
  const PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'];
  const PRIORITY_RANK = { Urgent: 0, High: 1, Normal: 2, Low: 3 };
  const CATEGORIES = ['', 'Mechanical', 'Electrical', 'Cleaning', 'Safety', 'Other'];
  const TASK_LINKS = ['', 'Amp Rec', 'Vibration Rec', 'Thermo Rec', 'Bobcat', 'Forklift'];
  const STATUS_RANK = { 'In progress': 0, 'Open': 1, 'Done': 2, 'Cancelled': 3 };
  const RECORD_PAGES = ['Amp Rec', 'Vibration Rec', 'Thermo Rec'];
  const PAGE_LAYOUTS = { 'Amp Rec': 'list', 'Vibration Rec': 'vibration', 'Thermo Rec': 'grouped' };
  const CHECK_TYPES = ['Forklift', 'Bobcat'];
  const MAX_BACK_DAYS = 7;              // oldest day a late upload may write to
  const HOURS_METER = 'Running hours';
  const DOWNTIME_TYPES = ['Unplanned', 'Planned'];
  const DEFAULT_CAUSES = ['Mechanical wear', 'Electrical fault', 'Operator error', 'Lack of lubrication', 'Material jam', 'Power loss',
                          'Sensor fault', 'Planned maintenance', 'Other'];
  const STEP_TYPES = ['passfail', 'check', 'number', 'text'];
  const OFF_TYPES = ['Leave', 'Sick', 'Off shift', 'Training'];
  const DEFAULT_WORK_DAYS = [0, 1, 2, 3, 4];   // Sunday to Thursday
  const PHOTO_REF = /^fbphoto:[A-Za-z0-9_-]{1,120}$/;    // a photo kept in Firestore (uploads/<id>)
  const VOICE_REF = 'fbvoice:';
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
  /** "yyyy-MM-dd HH:mm" in Riyadh time, like nowText() in Code.gs. */
  function stampText(d) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
    const v = t => p.filter(x => x.type === t)[0].value;
    return v('year') + '-' + v('month') + '-' + v('day') + ' ' + v('hour') + ':' + v('minute');
  }
  const cleanDate = s => { s = String(s || '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ''; };
  const isoNoon = iso => new Date(iso + 'T09:00:00Z');   // noon in Riyadh
  const addDays = (iso, n) => new Date(isoNoon(iso).getTime() + n * 864e5).toISOString().slice(0, 10);
  /** "Sun 29 Nov 2026", like 'EEE d MMM yyyy' in Code.gs. */
  function longDate(iso) {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).formatToParts(isoNoon(iso));
    const v = t => (p.filter(x => x.type === t)[0] || {}).value;
    return v('weekday') + ' ' + v('day') + ' ' + v('month') + ' ' + v('year');
  }
  const stampMs = s => Date.parse(String(s).replace(' ', 'T') + ':00Z');
  const minutesBetween = (a, b) => { const d = Math.round((stampMs(b) - stampMs(a)) / 60000); return isFinite(d) && d > 0 ? d : 0; };
  const numOf = v => { const s = String(v == null ? '' : v).trim().replace(',', '.'); return s !== '' && isFinite(Number(s)) ? Number(s) : null; };
  /** Promise with a time limit: some steps (a numbered work order) need the server; offline they give up instead of hanging. */
  function within(ms, p) {
    let t;
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('No connection — try again when online')), ms); })])
      .finally(() => clearTimeout(t));
  }
  const yes = v => v === true || v === 'Yes' || v === 'true';
  /** Labor hours: 0–999, quarter-hour steps; '' when not given. */
  function cleanHours(v) {
    if (v == null || String(v).trim() === '') return '';
    const n = Number(String(v).replace(',', '.'));
    if (!isFinite(n) || n < 0 || n > 999) throw new Error('Hours must be between 0 and 999');
    return String(Math.round(n * 4) / 4);
  }
  function cleanSignature(v) {
    if (v == null || v === '') return '';
    const x = String(v);
    if (!/^data:image\/png;base64,[A-Za-z0-9+\/=]+$/.test(x)) throw new Error('The signature is not a valid image');
    if (x.length > 45000) throw new Error('The signature is too large');
    return x;
  }
  function sortTasks(list) {
    return list.sort((a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority])
      || String(a.due || '9999').localeCompare(String(b.due || '9999')) || String(b.created).localeCompare(String(a.created)));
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
    const { doc, getDoc, getDocs, collection, query, where, orderBy, limit, writeBatch, runTransaction, serverTimestamp } = sdk;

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

    /* ================= phase 2: work orders ================= */

    const nowText = () => stampText(now());
    /** Time an action happened on the phone (earlier when it was offline; never in the future). */
    function actionTime(at) {
      const d = at ? new Date(at) : now();
      return stampText(isNaN(d) || d.getTime() > now().getTime() + 5 * 60e3 ? now() : d);
    }
    const taskStamp = me => ({ updated: nowText(), updatedAt: serverTimestamp(), updatedBy: me.username });
    const equipLabel = t => (t.equipmentNo && t.equipmentNo !== t.equipment ? t.equipment + ' (' + t.equipmentNo + ')' : t.equipment || '');

    /** Next number of a sequence (T-0001, R-0001, TP-001). Needs a connection, like every create in Code.gs. */
    async function nextNo(tx, name) {
      const r = ref('counters', name), s = await tx.get(r);
      const n = (s.exists() ? s.data().n : 0) + 1;
      tx.set(r, { n });
      return n;
    }

    /** A message for someone's in-app inbox (Spark has no server to send phone pushes). */
    function notify(b, me, username, msg) {
      if (!username || lc(username) === lc(me.username)) return;
      const m = { kind: msg.kind, id: String(msg.id || ''), title: clean(msg.title, 140), by: clean(msg.by, 80), from: me.username, at: serverTimestamp() };
      ['equipment', 'priority', 'status', 'order', 'text'].forEach(k => { if (msg[k] != null) m[k] = clean(msg[k], 140); });
      b.set(doc(collection(db, 'inbox', lc(username), 'items')), m);
    }
    let histSeq = 0;
    function addHistory(b, id, action, me, note) {
      histSeq = Math.max(histSeq + 1, now().getTime());   // keeps the order of several entries made in the same moment
      b.set(doc(collection(db, 'tasks', id, 'history')), { at: nowText(), ms: histSeq, action: clean(action, 200), by: me.username, note: clean(note, 2100) });
    }

    function taskOut(t) {
      return { id: t.id, created: t.created, createdBy: t.createdBy, creatorName: t.creatorName, assignee: t.assignee, assigneeName: t.assigneeName,
               title: t.title, details: t.details || '', equipment: t.equipment || '', priority: t.priority || 'Normal', due: t.due || '',
               link: t.link || '', status: t.status || 'Open', started: t.started || '', done: t.done || '', doneNote: t.doneNote || '',
               donePhoto: t.donePhoto || '', updated: t.updated || '', equipmentNo: t.equipmentNo || '', line: t.line || '', location: t.location || '',
               category: t.category || '', needNote: !!t.needNote, needPhoto: !!t.needPhoto, approval: t.approval || '', approvalBy: t.approvalBy || '',
               hours: t.hours || '', source: t.source || '', assets: t.assets || [], needSignature: !!t.needSignature, signed: !!t.signed,
               procedure: t.procedure || '' };
    }
    async function findTask(id, user) {
      let s;
      try { s = await getDoc(ref('tasks', clean(id, 20) || '-')); }
      catch (err) { if (friendly(err) === 'You do not have permission for this') throw new Error('This task is assigned to someone else'); throw err; }
      if (!s.exists()) throw new Error('Task not found');
      return s.data();
    }
    async function assignableOne(username) {
      if (!username) return null;
      const s = await getDoc(ref('users', lc(username)));
      const u = s.exists() ? s.data() : null;
      return u && u.active && !u.renamedTo && ASSIGNABLE_ROLES.indexOf(u.role) >= 0 ? u : null;
    }
    async function assetByNo(no) {
      const want = lc(no);
      return (await equipmentList(false)).filter(e => e.no && lc(e.no) === want)[0] || null;
    }
    /** Extra assets on a work order (besides the main one): up to 8, each looked up by number. */
    async function cleanAssets(list, t) {
      if (!Array.isArray(list)) throw new Error('Assets must be a list');
      const out = [], seen = {}; seen[lc(t.equipmentNo)] = true;
      const all = await equipmentList(false);
      for (const x of list) {
        const no = clean(x && x.no, 60);
        if (!no || seen[lc(no)]) continue;
        seen[lc(no)] = true;
        const found = all.filter(e => e.no && lc(e.no) === lc(no))[0];
        out.push({ no, name: found ? found.name : clean(x.name, 120) || no });
      }
      if (out.length > 8) throw new Error('At most 8 extra assets');
      return out;
    }
    /** Optional fields shared by create / edit (only the ones sent are touched). */
    async function applyTaskExtras(t, f, isNew) {
      if (f.category != null) t.category = CATEGORIES.indexOf(f.category) >= 0 ? f.category : '';
      if (f.needNote != null) t.needNote = yes(f.needNote);
      if (f.needPhoto != null) t.needPhoto = yes(f.needPhoto);
      if (f.needSignature != null && t.status !== 'Done') t.needSignature = yes(f.needSignature);
      if (f.assets != null && t.status !== 'Done') { t.assets = await cleanAssets(f.assets, t); t.assetNos = t.assets.map(a => a.no); }
      if (f.procedure != null && t.status !== 'Done') {
        const pid = clean(f.procedure, 20);
        if (pid) {
          let ok = false;
          try { const p = await getDoc(ref('procedures', pid)); ok = p.exists() && p.data().active !== false; } catch (err) { ok = false; }
          if (!ok) throw new Error('Procedure not found');
        }
        t.procedure = pid;
      }
      if (f.needApproval != null && (isNew || (t.status !== 'Done' && t.approval !== 'Pending'))) t.approval = f.needApproval ? 'Required' : '';
    }

    async function myTasks(user) {
      const since = todayIso(new Date(now().getTime() - 7 * 864e5));
      const snap = await getDocs(query(collection(db, 'tasks'), where('assignee', '==', user.username)));
      return sortTasks(snap.docs.map(d => d.data())
        .filter(t => t.status === 'Open' || t.status === 'In progress' || String(t.updated).slice(0, 10) >= since).map(taskOut));
    }

    async function taskCreate(user, f) {
      if (!user.perms.tasks) throw new Error('You do not have permission to create tasks');
      f = f || {};
      const title = clean(f.title, 140);
      if (!title) throw new Error('Enter a task title');
      const who = await assignableOne(f.assignee);
      if (!who) throw new Error('Choose who does the task');
      const t = {
        created: nowText(), createdBy: user.username, creatorName: user.name, assignee: who.username, assigneeName: who.name,
        title, details: String(f.details || '').slice(0, 2000), equipment: clean(f.equipment, 120),
        priority: PRIORITIES.indexOf(f.priority) >= 0 ? f.priority : 'Normal', due: cleanDate(f.due),
        link: TASK_LINKS.indexOf(f.link || '') >= 0 ? (f.link || '') : '', status: 'Open', started: '', done: '', doneNote: '', donePhoto: '',
        equipmentNo: clean(f.equipmentNo, 60), line: clean(f.line, 60), location: clean(f.location, 60), category: '', needNote: false,
        needPhoto: false, approval: '', approvalBy: '', hours: '', source: clean(f.source, 30), assets: [], needSignature: false,
        signed: false, signedName: '', procedure: '', mentioned: [], assetNos: [], limitId: '', ...taskStamp(user)
      };
      await applyTaskExtras(t, f, true);
      const id = await runTransaction(db, async tx => {
        const id = 'T-' + String(await nextNo(tx, 'tasks')).padStart(4, '0');
        tx.set(ref('tasks', id), Object.assign(t, { id }));
        return id;
      });
      const b = writeBatch(db);
      addHistory(b, id, 'Created', user, 'Assigned to ' + who.username);
      notify(b, user, who.username, { kind: 'assigned', id, title, equipment: equipLabel(t), priority: t.priority, by: user.name });
      await b.commit();
      return { ok: true, task: taskOut(t), notified: { devices: 0, sent: 0 }, warning: await offWarning(who.username, t.due).catch(() => '') };
    }

    /** Supervisor changes: edit fields, reassign, cancel, reopen. */
    async function taskEdit(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can change tasks');
      f = f || {};
      const t = await findTask(f.id, user);
      const notes = [];
      let notifyNew = null;
      if (f.title != null && String(f.title).trim()) t.title = clean(f.title, 140);
      if (f.details != null) t.details = String(f.details).slice(0, 2000);
      if (f.equipment != null) t.equipment = clean(f.equipment, 120);
      if (f.equipmentNo != null) t.equipmentNo = clean(f.equipmentNo, 60);
      if (f.line != null) t.line = clean(f.line, 60);
      if (f.location != null) t.location = clean(f.location, 60);
      if (f.priority != null && PRIORITIES.indexOf(f.priority) >= 0) t.priority = f.priority;
      if (f.due != null) t.due = cleanDate(f.due);
      if (f.link != null && TASK_LINKS.indexOf(f.link) >= 0) t.link = f.link;
      await applyTaskExtras(t, f, false);
      if (f.assignee && lc(f.assignee) !== lc(t.assignee)) {
        const who = await assignableOne(f.assignee);
        if (!who) throw new Error('Choose who does the task');
        notes.push('Reassigned ' + t.assignee + ' → ' + who.username);
        t.assignee = who.username; t.assigneeName = who.name;
        if (t.status === 'In progress') { t.status = 'Open'; t.started = ''; }
        notifyNew = who.username;
      }
      if (f.status === 'Cancelled' && t.status !== 'Cancelled') { t.status = 'Cancelled'; notes.push('Cancelled'); }
      if (f.status === 'Open' && (t.status === 'Done' || t.status === 'Cancelled')) {
        t.status = 'Open'; t.started = ''; t.done = ''; notes.push('Reopened'); notifyNew = notifyNew || t.assignee;
      }
      Object.assign(t, taskStamp(user));
      const b = writeBatch(db);
      b.set(ref('tasks', t.id), t);
      addHistory(b, t.id, notes.length ? notes.join('; ') : 'Edited', user, f.note || '');
      if (notifyNew) notify(b, user, notifyNew, { kind: 'assigned', id: t.id, title: t.title, equipment: equipLabel(t), priority: t.priority, by: user.name });
      await b.commit();
      return { ok: true, task: taskOut(t), notified: null,
               warning: t.status === 'Open' || t.status === 'In progress' ? await offWarning(t.assignee, t.due).catch(() => '') : '' };
    }

    /** Technician: Start / Done (with note + photo + signature). Safe to send again. A plain write, so it also works
     *  when the phone is offline (Firestore keeps it and sends it later); the rules check every field. */
    async function taskUpdate(user, f) {
      f = f || {};
      const t = await findTask(f.id, user);
      if (lc(t.assignee) !== lc(user.username) && !isManager(user)) throw new Error('This task is assigned to someone else');
      if (t.status === 'Cancelled') throw new Error('This task was cancelled');
      const at = actionTime(f.at);
      const b = writeBatch(db);
      if (f.status === 'In progress') {
        if (t.status !== 'Open') return { ok: true, task: taskOut(t) };
        t.status = 'In progress'; t.started = at;
        addHistory(b, t.id, 'Started', user, '');
      } else if (f.status === 'Done') {
        if (f.photo && !PHOTO_REF.test(String(f.photo))) throw new Error('The photo is not valid');
        if (t.status !== 'Done') {
          const note = String(f.note || '').trim();
          if (t.needNote && !note) throw new Error('Write what was done before finishing this task');
          if (t.needPhoto && !f.photo) throw new Error('Add a photo before finishing this task');
          if (t.procedure) {
            // taskRuns/<id> is written with the run; the rules check it too, so a job cannot skip its procedure
            let done = false;
            try { done = (await getDoc(ref('taskRuns', t.id))).exists(); } catch (err) { done = false; }
            if (!done) throw new Error('Complete the procedure before finishing this task');
          }
          if (t.needSignature && !f.signature) throw new Error('Get a signature before finishing this task');
          const sig = cleanSignature(f.signature), hrs = cleanHours(f.hours);
          t.status = 'Done'; if (!t.started) t.started = at; t.done = at;
          t.doneNote = String(f.note || '').slice(0, 2000); t.donePhoto = String(f.photo || '');
          if (hrs !== '') t.hours = hrs;
          if (sig) {
            t.signed = true; t.signedName = clean(f.signedName, 60);
            b.set(ref('signatures', t.id), { data: sig, name: t.signedName, by: user.username, at });
          }
          if (t.approval === 'Required') t.approval = 'Pending';
          addHistory(b, t.id, 'Done', user, t.doneNote + (hrs !== '' ? ' [' + hrs + ' h]' : ''));
          notify(b, user, t.createdBy, { kind: 'done', id: t.id, title: t.title, by: user.name });
        } else {
          if (f.note != null && String(f.note) !== t.doneNote) t.doneNote = String(f.note).slice(0, 2000);
          if (f.photo) t.donePhoto = String(f.photo);
          if (f.hours != null && String(f.hours).trim() !== '') t.hours = cleanHours(f.hours);
        }
      } else throw new Error('Unknown task status');
      Object.assign(t, taskStamp(user));
      b.set(ref('tasks', t.id), t);
      await b.commit();
      return { ok: true, task: taskOut(t) };
    }

    /** Supervisor signs off a finished task, or sends it back (reopens it with a reason). */
    async function taskApprove(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can approve tasks');
      f = f || {};
      const t = await findTask(f.id, user);
      if (t.status !== 'Done' || t.approval !== 'Pending') throw new Error('This task is not waiting for approval');
      const note = clean(f.note, 500);
      const b = writeBatch(db);
      if (f.approve === false || f.approve === 'false') {
        if (!note) throw new Error('Write why the task is sent back');
        Object.assign(t, { status: 'Open', started: '', done: '', approval: 'Required', approvalBy: '' });
        addHistory(b, t.id, 'Sent back', user, note);
        notify(b, user, t.assignee, { kind: 'assigned', id: t.id, title: t.title, equipment: equipLabel(t), priority: t.priority, by: user.name });
      } else {
        Object.assign(t, { approval: 'Approved', approvalBy: user.username });
        addHistory(b, t.id, 'Approved', user, note);
      }
      Object.assign(t, taskStamp(user));
      b.set(ref('tasks', t.id), t);
      await b.commit();
      return { ok: true, task: taskOut(t) };
    }

    async function taskHistory(user, id) {
      if (!isManager(user)) throw new Error('Only a supervisor can see the task history');
      const snap = await getDocs(collection(db, 'tasks', clean(id, 20) || '-', 'history'));
      return { ok: true, history: snap.docs.map(d => d.data()).sort((a, b) => (a.ms || 0) - (b.ms || 0) || String(a.at).localeCompare(String(b.at)))
        .map(h => ({ at: h.at, action: h.action, by: h.by, note: h.note })) };
    }

    async function taskSignature(user, id) {
      const t = await findTask(id, user);
      if (!(isManager(user) || lc(t.assignee) === lc(user.username) || lc(t.createdBy) === lc(user.username))) throw new Error('You do not have permission to see this signature');
      if (!t.signed) return { ok: true, signature: '' };
      const s = await getDoc(ref('signatures', t.id));
      return s.exists() ? { ok: true, signature: s.data().data, name: s.data().name || '', at: t.done } : { ok: true, signature: '' };
    }

    /* ---- photos taken in the app (done photos, request photos): Firestore documents, "fbphoto:<id>" ---- */
    async function uploadPhoto(user, f) {
      checkImage(f.data);
      const id = clean(f.opId, 100) ? 'op-' + clean(f.opId, 100).replace(/[^\w-]+/g, '-') + '-' + user.username.replace(/[^\w-]+/g, '-')
                                     : 'up-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      const r = ref('uploads', id.slice(0, 120));
      const was = await getDoc(r).catch(() => null);
      if (was && was.exists()) return { ok: true, id: r.id, url: 'fbphoto:' + r.id, existed: true };
      const small = await shrink(f.data);
      if (small.data.length > MAX_PHOTO_CHARS) throw new Error('Photo is too large');
      const b = writeBatch(db);
      b.set(r, { data: small.data, thumb: small.thumb || '', by: user.username, type: clean(f.type, 30), unit: clean(f.unit, 60),
                 kind: clean(f.kind, 30), at: serverTimestamp() });
      await b.commit();
      return { ok: true, id: r.id, url: 'fbphoto:' + r.id, name: r.id };
    }
    async function photoGet(user, url) {
      const m = String(url || '').match(/^fbphoto:([\w-]+)$/);
      if (!m) throw new Error('Not a photo of this app');
      const s = await getDoc(ref('uploads', m[1]));
      if (!s.exists()) throw new Error('Photo not found');
      return { ok: true, data: s.data().data, thumb: s.data().thumb || s.data().data };
    }

    /* ---- extra assets on a work order ---- */
    async function assetsLookup(user, q) {
      const s = lc(q), out = [];
      (await equipmentList(false)).forEach(e => {
        if (!e.no) return;
        if (s && [e.no, e.name, e.line].join(' ').toLowerCase().indexOf(s) < 0) return;
        out.push({ no: e.no, name: e.name, line: e.line });
      });
      return { ok: true, assets: out.slice(0, 30), more: Math.max(0, out.length - 30) };
    }

    /* ---- work requests: anyone reports a problem, a supervisor turns it into a work order ---- */
    const requestOut = r => ({ id: r.id, created: r.created, by: r.by, name: r.name, title: r.title, details: r.details, assetNo: r.assetNo,
      asset: r.asset, urgency: r.urgency || 'Normal', photo: r.photo, status: r.status, decidedBy: r.decidedBy, decided: r.decided,
      note: r.note, order: r.order });
    async function requestCreate(user, f) {
      f = f || {};
      const title = clean(f.title, 140);
      if (!title) throw new Error('Describe the problem in a few words');
      const mine = (await getDocs(query(collection(db, 'requests'), where('by', '==', user.username)))).docs.map(d => d.data());
      if (mine.filter(r => r.status === 'Pending').length >= 10) throw new Error('You already have 10 requests waiting — wait for the supervisor to answer');
      const no = clean(f.assetNo, 60), asset = no ? await assetByNo(no) : null;
      const photo = String(f.photo || '').trim();
      if (photo && !/^https:\/\/[^\s]+$/.test(photo) && !PHOTO_REF.test(photo)) throw new Error('The photo link is not valid');
      const urgency = PRIORITIES.indexOf(f.urgency) >= 0 ? f.urgency : 'Normal';
      const managers = (await allUsers()).filter(u => u.active && isManagerRole(u.role));
      const id = await runTransaction(db, async tx => {
        const id = 'R-' + String(await nextNo(tx, 'requests')).padStart(4, '0');
        tx.set(ref('requests', id), { id, created: nowText(), by: user.username, name: user.name, title, details: clean(f.details, 1000),
          assetNo: asset ? asset.no : no, asset: asset ? asset.name : clean(f.asset, 120), urgency, photo: photo.slice(0, 300), status: 'Pending',
          decidedBy: '', decided: '', note: '', order: '', createdAt: serverTimestamp() });
        return id;
      });
      const b = writeBatch(db);
      managers.forEach(u => notify(b, user, u.username, { kind: 'request', id, title, by: user.name, priority: urgency }));
      await b.commit();
      return { ok: true, id };
    }
    async function requestList(user) {
      const mgr = isManager(user);
      const q = mgr ? collection(db, 'requests') : query(collection(db, 'requests'), where('by', '==', user.username));
      const rows = (await getDocs(q)).docs.map(d => requestOut(d.data()))
        .sort((a, b) => (a.status === 'Pending' ? 0 : 1) - (b.status === 'Pending' ? 0 : 1) || String(b.created).localeCompare(String(a.created)));
      return { ok: true, requests: rows.slice(0, 200), canDecide: mgr };
    }
    async function requestDecide(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can answer requests');
      f = f || {};
      const s = await getDoc(ref('requests', clean(f.id, 20) || '-'));
      if (!s.exists()) throw new Error('Request not found');
      const r = s.data();
      if (r.status !== 'Pending') throw new Error('This request was already answered');
      let order = '', status;
      if (f.decision === 'approve') {
        const out = await taskCreate(user, { title: r.title, assignee: f.assignee, priority: f.priority || r.urgency, due: f.due, category: f.category,
          details: ('Request ' + r.id + ' from ' + r.name + (r.details ? ': ' + r.details : '') + (r.photo ? '\nPhoto: ' + r.photo : '')).slice(0, 2000),
          equipment: r.asset, equipmentNo: r.assetNo });
        order = out.task.id; status = 'Approved';
      } else if (f.decision === 'decline') {
        const note = clean(f.note, 300);
        if (!note) throw new Error('Write the reason for declining');
        status = 'Declined'; r.note = note;
      } else throw new Error('Choose approve or decline');
      Object.assign(r, { status, decidedBy: user.username, decided: nowText(), order });
      const b = writeBatch(db);
      b.set(ref('requests', r.id), r);
      notify(b, user, r.by, { kind: 'requestDecision', id: r.id, title: r.title, status, order, by: user.name });
      await b.commit();
      return { ok: true, status, order };
    }

    /* ---- comments and @mentions on a work order ---- */
    const canCommentOn = (user, t) => isManager(user) || lc(t.assignee) === lc(user.username) || lc(t.createdBy) === lc(user.username)
      || (t.mentioned || []).indexOf(user.username) >= 0;
    const commentOut = (id, r) => ({ id, at: r.at, by: r.by, name: r.name, text: r.text, mentions: r.mentions || [], audio: r.audio || '' });
    async function commentsList(user, id) {
      const t = await findTask(id, user);
      if (!canCommentOn(user, t)) throw new Error('You do not have permission to see the comments of this work order');
      const list = (await getDocs(collection(db, 'tasks', t.id, 'comments'))).docs.map(d => commentOut(d.id, d.data()))
        .sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.id).localeCompare(String(b.id)));
      const people = (await allUsers()).filter(u => u.active).map(u => ({ username: u.username, name: u.name }));
      return { ok: true, comments: list, people };
    }
    async function commentAdd(user, f) {
      f = f || {};
      const t = await findTask(f.id, user);
      if (!canCommentOn(user, t)) throw new Error('You do not have permission to comment on this work order');
      const text = clean(f.text, 1000);
      let audio = '';
      if (f.audio) {
        if (!/^data:audio\/[\w.+-]+(;codecs=[\w.,+-]+)?;base64,[A-Za-z0-9+\/=]+$/.test(String(f.audio))) throw new Error('Not a voice note');
        if (String(f.audio).length > MAX_PHOTO_CHARS) throw new Error('The voice note is too long');
      }
      if (!text && !f.audio) throw new Error('Write a comment');
      const existing = await getDocs(collection(db, 'tasks', t.id, 'comments'));
      if (existing.size >= 300) throw new Error('This work order has too many comments');
      const users = (await allUsers()).filter(u => u.active), byName = {};
      users.forEach(u => { byName[lc(u.username)] = u; });
      const ment = [];
      (text.match(/@[\w.-]+/g) || []).forEach(x => {
        const u = byName[lc(x.slice(1).replace(/[.-]+$/, ''))];
        if (u && lc(u.username) !== lc(user.username) && ment.indexOf(u.username) < 0) ment.push(u.username);
      });
      const b = writeBatch(db);
      if (f.audio) {
        const v = doc(collection(db, 'voice'));
        b.set(v, { data: String(f.audio), by: user.username, task: t.id, at: serverTimestamp() });
        audio = VOICE_REF + v.id;
      }
      const c = doc(collection(db, 'tasks', t.id, 'comments'));
      b.set(c, { at: nowText(), by: user.username, name: user.name, text, mentions: ment, audio });
      const newly = ment.filter(u => (t.mentioned || []).indexOf(u) < 0);
      if (newly.length) b.update(ref('tasks', t.id), { mentioned: sdk.arrayUnion(...newly) });
      const tell = {};
      ment.forEach(u => { tell[u] = 'mention'; });
      [t.assignee, t.createdBy].forEach(u => { if (u && lc(u) !== lc(user.username) && !tell[u]) tell[u] = 'comment'; });
      Object.keys(tell).forEach(u => notify(b, user, u, { kind: tell[u], id: t.id, title: t.title, by: user.name, text: text.slice(0, 80) }));
      await b.commit();
      return { ok: true, id: c.id, mentions: ment };
    }
    async function voiceGet(user, url) {
      const id = String(url || '').indexOf(VOICE_REF) === 0 ? String(url).slice(VOICE_REF.length) : '';
      if (!/^[\w-]+$/.test(id)) throw new Error('Not a voice note of this app');
      const s = await getDoc(ref('voice', id));
      if (!s.exists()) throw new Error('Voice note not found');
      return { ok: true, data: s.data().data };
    }

    /* ---- task templates: a saved task a supervisor can reuse ---- */
    const templateOut = r => ({ id: r.id, name: r.name, title: r.title, details: r.details, equipment: r.equipment, equipmentNo: r.equipmentNo,
      line: r.line, location: r.location, priority: r.priority || 'Normal', category: r.category || '', needNote: !!r.needNote,
      needPhoto: !!r.needPhoto, needApproval: !!r.needApproval });
    async function taskTemplates(user) {
      if (!user.perms.tasks) throw new Error('You do not have permission to create tasks');
      const list = (await getDocs(collection(db, 'templates'))).docs.map(d => d.data()).filter(r => r.active !== false);
      return { ok: true, templates: list.map(templateOut).sort((a, b) => String(a.name).localeCompare(String(b.name))) };
    }
    async function taskTemplateSave(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can save templates');
      f = f || {};
      const old = f.id ? await getDoc(ref('templates', clean(f.id, 20))) : null;
      if (f.id && !old.exists()) throw new Error('Template not found');
      if (f.remove) {
        const b = writeBatch(db);
        b.set(old.ref, Object.assign({}, old.data(), { active: false }, stamp(user)));
        await b.commit();
        return { ok: true };
      }
      const name = clean(f.name, 60), title = clean(f.title, 140);
      if (!name) throw new Error('Enter a template name');
      if (!title) throw new Error('Enter a task title');
      const data = { name, title, details: String(f.details || '').slice(0, 2000), equipment: clean(f.equipment, 120),
        equipmentNo: clean(f.equipmentNo, 60), line: clean(f.line, 60), location: clean(f.location, 60),
        priority: PRIORITIES.indexOf(f.priority) >= 0 ? f.priority : 'Normal', category: CATEGORIES.indexOf(f.category) >= 0 ? f.category : '',
        needNote: yes(f.needNote), needPhoto: yes(f.needPhoto), needApproval: !!f.needApproval, active: true, ...stamp(user) };
      let id;
      if (old) { id = old.id; const b = writeBatch(db); b.set(old.ref, Object.assign({ createdBy: old.data().createdBy, id }, data)); await b.commit(); }
      else {
        id = await runTransaction(db, async tx => {
          const id = 'TP-' + String(await nextNo(tx, 'templates')).padStart(3, '0');
          tx.set(ref('templates', id), Object.assign({ id, createdBy: user.username }, data));
          return id;
        });
      }
      return { ok: true, template: templateOut(Object.assign({ id }, data)) };
    }

    /* ---- in-app inbox (replaces phone pushes on Spark) ---- */
    async function pushInbox(user) {
      const items = await getDocs(collection(db, 'inbox', user.username, 'items'));
      const messages = items.docs.map(d => Object.assign({}, d.data(), { at: d.data().at && d.data().at.toMillis ? d.data().at.toMillis() : Date.now() }))
        .sort((a, b) => a.at - b.at).slice(-10);
      if (!items.empty) { const b = writeBatch(db); items.docs.forEach(d => b.delete(d.ref)); await b.commit(); }
      const mine = await getDocs(query(collection(db, 'tasks'), where('assignee', '==', user.username)));
      const openTasks = mine.docs.filter(d => d.data().status === 'Open' || d.data().status === 'In progress').length;
      return { ok: true, messages, openTasks };
    }

    /* ================= phase 3: readings, daily checks, meters, downtime, limits ================= */

    /** The working day of a reading. No date = today. Future = today. Too old = error. */
    function workDate(s) {
      const today = todayIso(now());
      let iso = cleanDate(s) || today;
      if (iso > today) iso = today;                          // phone clock ahead
      const back = Math.round((isoNoon(today) - isoNoon(iso)) / 864e5);
      if (back > MAX_BACK_DAYS) throw new Error('Date ' + iso + ' is more than ' + MAX_BACK_DAYS + ' days old');
      return { iso, today: iso === today };
    }
    const dayId = (page, iso) => page + '__' + iso;

    function checkPage(user, page) {
      if (RECORD_PAGES.indexOf(page) < 0) throw new Error('This page is not set up yet');
      if (user.access.indexOf(page) < 0) throw new Error('You do not have access to ' + page);
    }
    async function pageDef(page) {
      const s = await getDoc(ref('pages', page));
      if (!s.exists()) throw new Error('This page is not set up yet');
      return s.data();
    }

    /** The reading points of a page (what the rows of the old sheet were). Supervisor only. Rows keep their number for good,
     *  so readings and limits stay attached; a section row is a heading. */
    async function pageSave(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can change reading pages');
      f = f || {};
      const page = f.page;
      if (RECORD_PAGES.indexOf(page) < 0) throw new Error('Choose a reading page');
      if (!Array.isArray(f.rows) || !f.rows.length) throw new Error('Add at least one reading');
      if (f.rows.length > 600) throw new Error('At most 600 rows on a page');
      const keys = { list: ['id', 'desc', 'ref'], vibration: ['machine', 'part', 'pos', 'posName', 'dir', 'dirName'], grouped: ['group', 'item', 'point'] }[PAGE_LAYOUTS[page]];
      const seen = {}, rows = [];
      f.rows.forEach(r => {
        if (r && r.section != null) { const s = clean(r.section, 120); if (s) rows.push({ section: s }); return; }
        const n = Number(r && r.row);
        if (!(n >= 1 && n <= 100000 && Math.floor(n) === n)) throw new Error('Every reading needs a row number');
        if (seen[n]) throw new Error('Row ' + n + ' is used twice');
        seen[n] = true;
        const o = { row: n };
        keys.forEach(k => { o[k] = clean(r[k], 120); });
        rows.push(o);
      });
      const b = writeBatch(db);
      b.set(ref('pages', page), { page, layout: PAGE_LAYOUTS[page], refHeader: clean(f.refHeader, 40), rows,
        rowIds: rows.filter(r => r.row).map(r => String(r.row)), ...stamp(user) });
      await b.commit();
      return { ok: true, rows: rows.length };
    }

    async function completedOn(page, iso) {
      const logs = (await getDocs(query(collection(db, 'readingLogs'), where('page', '==', page), where('iso', '==', iso)))).docs.map(d => d.data());
      const last = logs.sort((a, b) => String(a.at).localeCompare(String(b.at))).pop();
      return last ? { by: last.name || last.username, at: String(last.at).slice(11, 16), filled: String(last.filled), total: String(last.total) } : null;
    }

    async function getSheet(user, page, date) {
      checkPage(user, page);
      const d = workDate(date);
      const def = await pageDef(page);
      const day = await getDoc(ref('readings', dayId(page, d.iso)));
      const vals = day.exists() ? day.data().values || {} : {};
      const rows = (def.rows || []).map(r => (r.section ? { section: r.section } : Object.assign({}, r, { value: disp(vals[String(r.row)]) })));
      // the supervisor's limits and what the last readings looked like, so the phone can warn about an odd value (also offline)
      try {
        const limits = {};
        (await getDocs(query(collection(db, 'limits'), where('page', '==', page)))).docs.map(x => x.data())
          .filter(l => l.active === true).forEach(l => { limits[l.row] = { min: l.min === '' ? null : Number(l.min), max: l.max === '' ? null : Number(l.max) }; });
        const prev = (await getDocs(query(collection(db, 'readings'), where('page', '==', page), where('iso', '<', d.iso), orderBy('iso', 'desc'), limit(10))))
          .docs.map(x => x.data().values || {});
        rows.forEach(r => {
          if (!r.row) return;
          if (limits[r.row]) r.limit = limits[r.row];
          if (prev.length < 3) return;
          const nums = prev.map(v => numOf(v[String(r.row)])).filter(v => v !== null).sort((a, b) => a - b);
          if (nums.length >= 3) r.usual = { lo: nums[0], hi: nums[nums.length - 1], med: nums[Math.floor(nums.length / 2)], n: nums.length };
        });
      } catch (err) { /* hints only: the page still opens */ }
      return { ok: true, sheet: page, layout: def.layout, iso: d.iso, refHeader: def.refHeader || '', date: longDate(d.iso),
               column: day.exists() ? d.iso : null, checkedBy: day.exists() ? (day.data().by || []).join(', ') : '',
               completed: await completedOn(page, d.iso).catch(() => null), rows };
    }

    /** One reading into its day. A merge of one field, so it works offline and two people can fill the same day. */
    async function saveReading(user, page, row, value, date) {
      checkPage(user, page);
      const d = workDate(date);
      const def = await pageDef(page);
      row = Number(row);
      if ((def.rowIds || []).indexOf(String(row)) < 0) throw new Error('Invalid row');
      const v = clean(value, 30);
      const b = writeBatch(db);
      b.set(ref('readings', dayId(page, d.iso)), { page, iso: d.iso, values: { [String(row)]: v }, by: sdk.arrayUnion(user.username),
        updatedAt: serverTimestamp() }, { merge: true });
      await b.commit();
      let limitTask = '';
      const n = numOf(v);
      if (n !== null) { try { limitTask = await within(10000, limitCheck(user, page, row, n, d.iso)); } catch (err) { limitTask = ''; } }
      return { ok: true, row, value: v, column: d.iso, date: d.iso, limitTask };
    }

    /** "Complete task" for a day. Sending it again updates the same entry. */
    async function completeTask(user, page, date) {
      const d = workDate(date);
      const data = await getSheet(user, page, d.iso);
      const items = data.rows.filter(r => !r.section), filled = items.filter(r => r.value !== '').length;
      const b = writeBatch(db);
      b.set(ref('readingLogs', dayId(page, d.iso) + '__' + user.username), { page, iso: d.iso, username: user.username, userId: String(user.id),
        name: user.name, at: nowText(), filled, total: items.length, updatedAt: serverTimestamp() });
      await b.commit();
      return { ok: true, filled, total: items.length, date: d.iso, completed: await completedOn(page, d.iso) };
    }

    /* ---- daily equipment checks (Bobcat, Forklift) ---- */
    function checkAccess(user, type) {
      if (user.access.indexOf(type) < 0) throw new Error('You do not have access to ' + type);
    }
    async function checklistDef(type) {
      const s = await getDoc(ref('checklists', type));
      if (!s.exists()) throw new Error('No checklist for ' + type);
      return s.data();
    }
    const checkId = (type, unit, iso) => type + '__' + unit + '__' + iso;   // units never hold "/" (see checklistSave)

    /** Supervisor: the checklist items and the units of one equipment type. */
    async function checklistSave(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can change the daily checks');
      f = f || {};
      if (CHECK_TYPES.indexOf(f.type) < 0) throw new Error('Choose Forklift or Bobcat');
      const items = [], names = {};
      (f.items || []).forEach(it => {
        const item = clean(it && it.item, 80);
        if (!item) return;
        if (names[lc(item)]) throw new Error('"' + item + '" is in the list twice');
        names[lc(item)] = true;
        items.push({ section: clean(it.section, 80), item, input: it.input === 'reading' ? 'reading' : 'check', weekly: !!it.weekly,
                     photo: ['required', 'optional'].indexOf(it.photo) >= 0 ? it.photo : 'no' });
      });
      const units = [];
      (f.units || []).forEach(u => {
        u = clean(u, 40);
        if (/[\/]|__/.test(u)) throw new Error('A unit name cannot contain "/" or "__"');
        if (u && units.indexOf(u) < 0) units.push(u);
      });
      if (!items.length) throw new Error('Add at least one checklist item');
      if (!units.length) throw new Error('Add at least one unit');
      const b = writeBatch(db);
      b.set(ref('checklists', f.type), { type: f.type, items, units, ...stamp(user) });
      await b.commit();
      return { ok: true };
    }

    async function getChecklist(user, type, unit) {
      checkAccess(user, type);
      const def = await checklistDef(type);
      const items = def.items || [], units = def.units || [];
      if (!units.length) throw new Error('No ' + type + ' units listed in the Units tab');
      unit = units.indexOf(unit) >= 0 ? unit : units[0];
      const today = todayIso(now()), since = addDays(today, -180);
      const logs = (await getDocs(query(collection(db, 'checks'), where('type', '==', type), where('unit', '==', unit)))).docs.map(d => d.data())
        .filter(r => r.iso >= since).sort((a, b) => String(a.iso).localeCompare(String(b.iso)));
      let todayEntry = null;
      const last = {}, weeklyLast = {};
      logs.forEach(r => {
        const vals = r.values || {};
        if (r.iso === today) {
          todayEntry = { at: String(r.at).slice(11, 16), by: r.operator, status: r.status, values: {}, faults: r.faults || '' };
          items.forEach(it => {
            if (vals[it.item] != null) todayEntry.values[it.item] = disp(vals[it.item]);
            if (vals[it.item + ' Photo']) todayEntry.values[it.item + ' Photo'] = vals[it.item + ' Photo'];
          });
          return;
        }
        items.forEach(it => {
          const val = disp(vals[it.item]).trim();
          if (it.input === 'reading' && val !== '') last[it.item] = { value: val, date: r.iso, by: r.operator };
          if (it.weekly && val === '✓') weeklyLast[it.item] = r.iso;
        });
      });
      return { ok: true, type, unit, units, items, date: longDate(today), today, todayEntry, last, weeklyLast };
    }

    /** A failed check makes one work order for the supervisor. Needs a connection (it is numbered); offline the check is
     *  still saved, and the supervisor's daily run picks up checks that have faults but no work order (phase 5). */
    async function faultTaskFor(user, type, unit, iso, faults) {
      const people = (await allUsers()).filter(u => u.active);
      const boss = people.filter(u => u.role === 'Supervisor')[0] || people.filter(u => u.role === 'Operations Manager')[0];
      if (!boss) return '';
      const title = ('Fault: ' + type + ' ' + unit + ' · ' + iso).slice(0, 140);
      const t = { created: nowText(), createdBy: user.username, creatorName: user.name, assignee: boss.username, assigneeName: boss.name,
        title, details: (faults.join('\n').slice(0, 1950) + '\n(Found by ' + user.name + ')').slice(0, 2000), equipment: unit,
        priority: 'High', due: addDays(todayIso(now()), 1), link: TASK_LINKS.indexOf(type) >= 0 ? type : '', status: 'Open', started: '',
        done: '', doneNote: '', donePhoto: '', equipmentNo: '', line: '', location: '', category: 'Other', needNote: false, needPhoto: false,
        approval: '', approvalBy: '', hours: '', source: 'Check', assets: [], assetNos: [], needSignature: false, signed: false, signedName: '',
        procedure: '', mentioned: [], limitId: '', ...taskStamp(user) };
      const id = await runTransaction(db, async tx => {
        const id = 'T-' + String(await nextNo(tx, 'tasks')).padStart(4, '0');
        tx.set(ref('tasks', id), Object.assign(t, { id }));
        return id;
      });
      const b = writeBatch(db);
      addHistory(b, id, 'Created', user, 'Failed check ' + type + ' ' + unit);
      notify(b, user, boss.username, { kind: 'assigned', id, title, equipment: unit, priority: 'High', by: user.name });
      await b.commit();
      return id;
    }

    async function submitCheck(user, type, unit, data, date) {
      checkAccess(user, type);
      const d = workDate(date);
      const def = await checklistDef(type);
      const items = def.items || [];
      if ((def.units || []).indexOf(unit) < 0) throw new Error('Unknown unit ' + unit);
      data = data || {};
      const ans = data.answers || {};
      const missing = [];
      items.forEach(it => {
        const a = ans[it.item] || {};
        if (it.input === 'reading') {
          if (String(a.value || '').trim() === '') missing.push(it.item);
          if (it.photo === 'required' && !a.photo) missing.push(it.item + ' photo');
        } else if (!it.weekly && !a.v) missing.push(it.item);
        if (a.v === 'fault' && !String(a.note || '').trim()) missing.push(it.item + ' (describe the fault)');
      });
      if (missing.length) return { ok: false, error: 'Please complete: ' + missing.join(', ') };
      const values = {}, faults = [], answers = {};
      items.forEach(it => {
        const a = ans[it.item] || {};
        const photo = a.photo && (PHOTO_REF.test(String(a.photo)) || /^https:\/\/\S+$/.test(String(a.photo))) ? String(a.photo).slice(0, 300) : '';
        answers[it.item] = { v: clean(a.v, 10), note: clean(a.note, 300), value: clean(a.value, 30), photo };
        if (it.input === 'reading') {
          values[it.item] = clean(a.value, 30);
          if (photo) values[it.item + ' Photo'] = photo;
        } else {
          values[it.item] = a.v === 'ok' ? '✓' : a.v === 'fault' ? '✗' : '';
          if (a.v === 'fault') faults.push(it.item + ': ' + String(a.note).trim() + (photo ? ' (photo: ' + photo + ')' : ''));
        }
      });
      const r = ref('checks', checkId(type, unit, d.iso));
      const before = await getDoc(r).catch(() => null);
      let faultTask = before && before.exists() ? before.data().faultTask || '' : '';
      if (faults.length && !faultTask) { try { faultTask = await within(10000, faultTaskFor(user, type, unit, d.iso, faults)); } catch (err) { faultTask = ''; } }
      const status = faults.length ? 'Action required (' + faults.length + ')' : 'OK';
      const at = nowText();
      const b = writeBatch(db);
      b.set(r, { type, unit, iso: d.iso, at, by: user.username, userId: String(user.id), operator: user.name, status, faults: faults.join('\n').slice(0, 4000),
                 values, answers, faultTask, updatedAt: serverTimestamp() });
      await b.commit();
      return { ok: true, faultTask, status, faults: faults.length, at: at.slice(11, 16), by: user.name, date: d.iso };
    }

    /* ---- meters: running hours (and other meters) per asset ---- */
    const isHoursName = n => { const x = lc(n); return x === '' || x === lc(HOURS_METER); };
    const meterOut = r => ({ at: r.at, no: r.no, equipment: r.equipment, reading: Number(r.reading), by: r.by, note: r.note || '',
      meter: isHoursName(r.meter) ? HOURS_METER : r.meter, unit: isHoursName(r.meter) ? 'h' : (r.unit || '') });
    async function meterRows(no) {
      return (await getDocs(query(collection(db, 'meters'), where('no', '==', no)))).docs.map(d => d.data())
        .sort((a, b) => String(a.at).localeCompare(String(b.at)) || (a.ms || 0) - (b.ms || 0));
    }
    /** Latest running hours of an asset: the newest of the daily checks ("Hour Meter Reading") and the meter readings. */
    async function latestHourMeter(no) {
      no = clean(no, 60);
      if (!no) return null;
      let best = null, bestTs = '';
      const take = (ts, raw) => { const v = numOf(raw); if (v === null) return; if (best === null || String(ts) >= bestTs) { best = v; bestTs = String(ts); } };
      try {
        (await getDocs(query(collection(db, 'checks'), where('unit', '==', no)))).docs.forEach(x => take(x.data().at, (x.data().values || {})['Hour Meter Reading']));
      } catch (err) { /* this person cannot read the daily checks */ }
      (await meterRows(no)).forEach(r => { if (isHoursName(r.meter)) take(r.at, r.reading); });
      return best;
    }
    async function meterAdd(user, f) {
      if (!canSeeEquipment(user)) throw new Error('You do not have access to equipment');
      f = f || {};
      const no = clean(f.no, 60);
      const eq = (await equipmentList(false)).filter(e => e.no && e.no === no)[0];
      if (!eq) throw new Error('Choose equipment that has a number');
      const name = clean(f.name, 40) || HOURS_METER, hours = isHoursName(name), unit = hours ? 'h' : clean(f.unit, 12);
      const n = numOf(f.reading);
      if (n === null || n < 0 || n > 10000000) throw new Error(hours ? 'Enter the meter reading in hours' : 'Enter the meter reading');
      const rows = await meterRows(no), seen = {};
      rows.forEach(r => { seen[lc(isHoursName(r.meter) ? HOURS_METER : r.meter)] = 1; });
      if (!seen[lc(hours ? HOURS_METER : name)] && Object.keys(seen).length >= 10) throw new Error('An asset can have at most 10 meters');
      let last = null;
      if (hours) last = await latestHourMeter(no);
      else rows.filter(r => lc(r.meter) === lc(name)).forEach(r => { last = Number(r.reading); });
      // counters only go up; a lower value needs the "meter replaced" tick (hours only — pressure or temperature go down)
      if (hours && last !== null && n < last && !f.replaced) throw new Error('Lower than the last reading (' + last + '). Tick "meter replaced" if the meter was changed');
      const note = clean(f.note, 200) || (hours && last !== null && n < last ? 'Meter replaced' : '');
      const b = writeBatch(db);
      b.set(doc(collection(db, 'meters')), { at: nowText(), ms: now().getTime(), no, equipment: eq.name, reading: n, by: user.username, note,
        meter: hours ? '' : name, unit: hours ? '' : unit, atServer: serverTimestamp() });
      await b.commit();
      return { ok: true, last: n, previous: last, meter: hours ? HOURS_METER : name };
    }
    async function meterList(user, no) {
      if (!canSeeEquipment(user)) throw new Error('You do not have access to equipment');
      no = clean(no, 60);
      const all = (await meterRows(no)).reverse().map(meterOut);
      const meters = [], seen = {};
      all.forEach(r => { const k = lc(r.meter); if (seen[k]) return; seen[k] = 1; meters.push({ name: r.meter, unit: r.unit, latest: r.reading, at: r.at }); });
      return { ok: true, readings: all.slice(0, 40), meters, latest: await latestHourMeter(no) };
    }

    /* ---- failure causes (the list people pick from when an asset goes offline) ---- */
    async function causeRows() {
      const s = await getDoc(ref('settings', 'causes'));
      return s.exists() ? s.data().list || [] : DEFAULT_CAUSES.map(name => ({ name, active: true }));
    }
    async function causesList(user) {
      const rows = await causeRows();
      const out = { ok: true, causes: rows.filter(r => r.active !== false).map(r => r.name) };
      if (isManager(user)) out.all = rows.map(r => ({ name: r.name, active: r.active !== false }));
      return out;
    }
    async function causesSave(user, list) {
      if (!isManager(user)) throw new Error('Only a supervisor can change the failure causes');
      if (!Array.isArray(list)) throw new Error('Nothing to save');
      const seen = {}, out = [];
      list.forEach(c => { const name = clean(c && c.name, 60); if (!name || seen[lc(name)]) return; seen[lc(name)] = 1; out.push({ name, active: c.active !== false }); });
      if (!out.some(r => r.active)) throw new Error('Keep at least one active failure cause');
      if (out.length > 40) throw new Error('At most 40 failure causes');
      const b = writeBatch(db);
      b.set(ref('settings', 'causes'), { list: out, ...stamp(user) });
      await b.commit();
      return { ok: true, causes: out.filter(r => r.active).map(r => r.name) };
    }

    /* ---- downtime: an asset goes offline, then back online ---- */
    const downtimeOut = r => ({ id: r.id, no: r.no, equipment: r.equipment, type: r.type, cause: r.cause, started: r.started, ended: r.ended || '',
      minutes: r.status === 'Offline' ? minutesBetween(r.started, nowText()) : (Number(r.minutes) || 0), note: r.note || '', order: r.order || '',
      startedBy: r.startedBy, endedBy: r.endedBy || '', open: r.status === 'Offline' });
    /** Assets offline right now: { "SH-1": { id, since, type, cause } }. One small document per offline asset. */
    async function offlineMap() {
      const m = {};
      (await getDocs(collection(db, 'offline'))).docs.forEach(d => { const o = d.data(); m[o.no] = { id: o.id, since: o.since, type: o.type, cause: o.cause }; });
      return m;
    }
    const assetFromList = (list, no) => list.filter(e => e.no && e.no === clean(no, 60))[0] || null;
    const touches = (t, eq) => lc(t.equipmentNo) === lc(eq.no) || (t.assetNos || []).some(n => lc(n) === lc(eq.no));
    /** Who may switch an asset offline / online: supervisors, people with the equipment right, and a technician holding an
     *  open work order on it (that work order is named, so the rules can check it). */
    async function downtimeRight(user, eq) {
      if (isManager(user) || canSeeEquipment(user)) return { ok: true, via: '' };
      const mine = (await getDocs(query(collection(db, 'tasks'), where('assignee', '==', user.username)))).docs.map(d => d.data())
        .filter(t => (t.status === 'Open' || t.status === 'In progress') && touches(t, eq));
      return mine.length ? { ok: true, via: mine[0].id } : { ok: false, via: '' };
    }
    async function taskExists(id) {
      try { return (await getDoc(ref('tasks', id))).exists(); } catch (err) { return false; }
    }
    async function downtimeStart(user, f) {
      f = f || {};
      const eq = assetFromList(await equipmentList(false), f.no);
      if (!eq) throw new Error('Choose an asset that has a number');
      const right = await downtimeRight(user, eq);
      if (!right.ok) throw new Error('You do not have permission to change the status of this asset');
      const type = DOWNTIME_TYPES.indexOf(f.type) >= 0 ? f.type : 'Unplanned';
      let cause = clean(f.cause, 60);
      if (type === 'Planned' && !cause) cause = 'Planned maintenance';
      if (!cause) throw new Error('Choose the cause');
      if (!(await causeRows()).some(r => r.active !== false && lc(r.name) === lc(cause))) throw new Error('Choose the cause from the list');
      if ((await getDoc(ref('offline', safeKey(eq.no)))).exists()) throw new Error('This asset is already offline');
      const order = clean(f.order, 30);
      if (order && !(await taskExists(order))) throw new Error('Work order not found');
      const since = nowText();
      // the offline marker is created only if it is not there, so an asset can never be offline twice
      const id = await runTransaction(db, async tx => {
        const off = await tx.get(ref('offline', safeKey(eq.no)));
        if (off.exists()) throw new Error('This asset is already offline');
        const id = 'D' + String(await nextNo(tx, 'downtime')).padStart(4, '0');
        tx.set(ref('downtime', id), { id, key: safeKey(eq.no), no: eq.no, equipment: eq.name, type, cause, started: since, ended: '', minutes: 0, note: clean(f.note, 300),
          order, startedBy: user.username, endedBy: '', status: 'Offline', via: right.via, updatedAt: serverTimestamp() });
        tx.set(ref('offline', safeKey(eq.no)), { id, no: eq.no, since, type, cause, via: right.via });
        return id;
      });
      return { ok: true, id, since };
    }
    async function downtimeEnd(user, f) {
      f = f || {};
      const eq = assetFromList(await equipmentList(false), f.no);
      if (!eq) throw new Error('Choose an asset that has a number');
      const right = await downtimeRight(user, eq);
      if (!right.ok) throw new Error('You do not have permission to change the status of this asset');
      const off = await getDoc(ref('offline', safeKey(eq.no)));
      if (!off.exists()) throw new Error('This asset is not offline');
      const s = await getDoc(ref('downtime', off.data().id));
      const row = s.data();
      const end = nowText(), mins = minutesBetween(row.started, end);
      const note = clean(f.note, 300), order = clean(f.order, 30) || row.order;
      if (order && order !== row.order && !(await taskExists(order))) throw new Error('Work order not found');
      const b = writeBatch(db);
      b.set(s.ref, Object.assign({}, row, { ended: end, minutes: mins, status: 'Online', endedBy: user.username, via: right.via,
        note: note ? (row.note ? (row.note + ' → ' + note).slice(0, 300) : note) : row.note, order: order || '', updatedAt: serverTimestamp() }));
      b.delete(off.ref);
      await b.commit();
      return { ok: true, minutes: mins };
    }
    /** Downtime of one asset: the open entry, the last 50, and a 90-day summary with causes ranked by lost minutes. */
    async function downtimeList(user, no) {
      if (!canSeeEquipment(user)) throw new Error('You do not have access to equipment');
      no = clean(no, 60);
      const all = (await getDocs(query(collection(db, 'downtime'), where('no', '==', no)))).docs.map(d => downtimeOut(d.data()))
        .sort((a, b) => String(b.started).localeCompare(String(a.started)) || String(b.id).localeCompare(String(a.id)));
      const cutoff = addDays(todayIso(now()), -90);
      const recent = all.filter(d => String(d.started).slice(0, 10) >= cutoff);
      const by = {};
      recent.forEach(d => { const k = d.cause || '—'; by[k] = by[k] || { cause: k, minutes: 0, count: 0 }; by[k].minutes += d.minutes; by[k].count += 1; });
      const closedUnplanned = recent.filter(d => !d.open && d.type === 'Unplanned');
      const sum = list => list.reduce((a, d) => a + d.minutes, 0);
      return { ok: true, open: all.filter(d => d.open)[0] || null, entries: all.slice(0, 50),
        summary: { days: 90, count: recent.length, minutes: sum(recent), unplanned: sum(recent.filter(d => d.type === 'Unplanned')),
          planned: sum(recent.filter(d => d.type === 'Planned')),
          avgRepair: closedUnplanned.length ? Math.round(sum(closedUnplanned) / closedUnplanned.length) : 0,
          byCause: Object.keys(by).map(k => by[k]).sort((a, b) => b.minutes - a.minutes) } };
    }
    /** What anybody who scans an asset's QR code may see: its name, whether it is offline, and their own open work orders on it. */
    async function assetCard(user, no) {
      const eq = assetFromList(await equipmentList(false), no);
      if (!eq) throw new Error('Asset not found');
      const mine = (await getDocs(query(collection(db, 'tasks'), where('assignee', '==', user.username)))).docs.map(d => d.data())
        .filter(t => (t.status === 'Open' || t.status === 'In progress') && touches(t, eq))
        .map(t => ({ id: t.id, title: t.title, status: t.status, priority: t.priority || 'Normal', due: t.due || '' }));
      const off = await getDoc(ref('offline', safeKey(eq.no)));
      const right = await downtimeRight(user, eq);
      return { ok: true, asset: { name: eq.name, no: eq.no, line: eq.line, loc: eq.loc, cat: eq.cat },
               offline: off.exists() ? { id: off.data().id, since: off.data().since, type: off.data().type, cause: off.data().cause } : null,
               orders: mine, canDowntime: right.ok, canOpen: !!(isManager(user) || canSeeEquipment(user)) };
    }

    /* ---- reading limits: a reading outside its limit makes one work order ---- */
    const limitOut = r => ({ id: r.id, page: r.page, row: Number(r.row), label: r.label || '', min: r.min, max: r.max, assignee: r.assignee,
      priority: r.priority || 'High', active: r.active !== false, openTask: r.openTask || '' });
    async function limitRows() { return (await getDocs(collection(db, 'limits'))).docs.map(d => d.data()).filter(r => !r.deleted); }
    async function limitsList(user) {
      if (!isManager(user)) throw new Error('Only a supervisor can see reading limits');
      return { ok: true, limits: (await limitRows()).map(limitOut).sort((a, b) => String(a.id).localeCompare(String(b.id))), assignable: await assignable() };
    }
    function cleanLimit(v) {
      if (v == null || String(v).trim() === '') return '';
      const n = Number(String(v).replace(',', '.'));
      if (!isFinite(n)) throw new Error('Limits must be numbers');
      return String(n);
    }
    async function limitSave(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can set reading limits');
      f = f || {};
      const rows = await limitRows();
      if (f.remove) {
        const r = rows.filter(x => x.id === String(f.id))[0];
        if (!r) throw new Error('Limit not found');
        const b = writeBatch(db);
        b.set(ref('limits', r.id), Object.assign({}, r, { deleted: true, active: false }, stamp(user)));
        await b.commit();
        return { ok: true };
      }
      if (RECORD_PAGES.indexOf(f.page) < 0) throw new Error('Choose a reading page');
      const row = Number(f.row);
      if (!(row >= 1) || !isFinite(row)) throw new Error('Choose a reading row');
      const min = cleanLimit(f.min), max = cleanLimit(f.max);
      if (min === '' && max === '') throw new Error('Enter a minimum, a maximum, or both');
      if (min !== '' && max !== '' && Number(min) > Number(max)) throw new Error('The minimum is higher than the maximum');
      const who = await assignableOne(f.assignee);
      if (!who) throw new Error('Choose who gets the work order');
      let r = f.id ? rows.filter(x => x.id === String(f.id))[0] : null;
      if (f.id && !r) throw new Error('Limit not found');
      if (!r && rows.some(x => x.page === f.page && Number(x.row) === row)) throw new Error('This reading already has a limit — edit it instead');
      const data = { page: f.page, row, label: clean(f.label, 120), min, max, assignee: who.username,
        priority: PRIORITIES.indexOf(f.priority) >= 0 ? f.priority : 'High', active: f.active !== false, deleted: false, ...stamp(user) };
      let id;
      if (r) { id = r.id; const b = writeBatch(db); b.set(ref('limits', id), Object.assign({ id, createdBy: r.createdBy, openTask: r.openTask || '' }, data)); await b.commit(); }
      else {
        id = await runTransaction(db, async tx => {
          const id = 'LM-' + String(await nextNo(tx, 'limits')).padStart(3, '0');
          tx.set(ref('limits', id), Object.assign({ id, createdBy: user.username, openTask: '' }, data));
          return id;
        });
      }
      return { ok: true, limit: limitOut(Object.assign({ id, openTask: r ? r.openTask || '' : '' }, data)) };
    }
    /** After a reading is saved: one work order when it is outside the limit; none while the last one is still open. */
    async function limitCheck(user, page, row, value, iso) {
      const lim = (await getDocs(query(collection(db, 'limits'), where('page', '==', page)))).docs.map(d => d.data())
        .filter(l => Number(l.row) === Number(row) && l.active === true && !l.deleted)[0];
      if (!lim) return '';
      const hi = lim.max !== '' && value > Number(lim.max), lo = lim.min !== '' && value < Number(lim.min);
      if (!hi && !lo) return '';
      if (lim.openTask) {
        const cur = await getDoc(ref('tasks', lim.openTask)).catch(() => null);
        if (cur && cur.exists() && (cur.data().status === 'Open' || cur.data().status === 'In progress')) return cur.id;
      }
      const who = await assignableOne(lim.assignee);
      if (!who) return '';
      const label = lim.label || ('row ' + row);
      const t = { created: nowText(), createdBy: user.username, creatorName: 'Automation', assignee: who.username, assigneeName: who.name,
        title: (page + ': ' + label + ' = ' + value).slice(0, 140),
        details: 'Reading ' + value + ' is ' + (hi ? 'above the maximum ' + lim.max : 'below the minimum ' + lim.min) + ' (' + iso + ', entered by ' + user.name + ').',
        equipment: label.slice(0, 120), priority: PRIORITIES.indexOf(lim.priority) >= 0 ? lim.priority : 'High', due: addDays(todayIso(now()), 1),
        link: page, status: 'Open', started: '', done: '', doneNote: '', donePhoto: '', equipmentNo: '', line: '', location: '', category: '',
        needNote: false, needPhoto: false, approval: '', approvalBy: '', hours: '', source: 'Limit', assets: [], assetNos: [], needSignature: false,
        signed: false, signedName: '', procedure: '', mentioned: [], limitId: lim.id, ...taskStamp(user) };
      const id = await runTransaction(db, async tx => {
        const l = await tx.get(ref('limits', lim.id));
        if (l.data().openTask && l.data().openTask !== lim.openTask) return l.data().openTask;   // someone else just made it
        const id = 'T-' + String(await nextNo(tx, 'tasks')).padStart(4, '0');
        tx.set(ref('tasks', id), Object.assign(t, { id }));
        tx.update(ref('limits', lim.id), { openTask: id });
        return id;
      });
      if (t.id === id) {
        const b = writeBatch(db);
        addHistory(b, id, 'Created', user, 'Limit ' + lim.id);
        notify(b, user, who.username, { kind: 'assigned', id, title: t.title, equipment: label, priority: t.priority, by: 'Automation' });
        await b.commit();
      }
      return id;
    }

    /* ================= phase 4: stock, vendors, purchase orders, procedures, schedule ================= */

    const round3 = x => Math.round(x * 1000) / 1000;
    const n0 = v => numOf(v) || 0;
    const canUseParts = u => !!u && (isManager(u) || canEditSpares(u));
    const partKey = (kind, no) => (kind === 'mechanical' ? 'm:' : 'e:') + String(no || '').trim();
    const stockId = (kind, no) => (kind === 'mechanical' ? 'm_' : 'e_') + safeKey(no);

    /** Quantity from a form: a number above 0 (up to 3 decimals). */
    function qtyOf(v, label) {
      const n = numOf(v);
      if (n === null || n <= 0 || n > 1000000) throw new Error((label || 'Quantity') + ' must be a number above 0');
      return round3(n);
    }
    function cleanCost(v) {
      const n = numOf(v);
      if (n === null || n < 0 || n > 10000000) throw new Error('Unit cost must be a number, 0 or more');
      return round3(n);
    }
    const onHandOf = (kind, p) => (kind === 'electrical' ? n0(p.qty) : round3(n0(p.available) - n0(p.used)));
    /** Mechanical: remaining below the required quantity. Electrical: at or under its minimum (no minimum: only when none is left). */
    function partIsLow(kind, onHand, required, min) {
      if (kind === 'mechanical') return required !== null && required !== undefined && required !== '' && onHand < n0(required);
      return min !== null && min !== undefined && min !== '' ? onHand <= n0(min) : onHand <= 0;
    }
    async function partFind(kind, no) {
      kind = kind === 'mechanical' ? 'mechanical' : 'electrical';
      no = clean(no, 60);
      const d = (await getDocs(query(collection(db, 'spares'), where('kind', '==', kind), where('no', '==', no)))).docs
        .filter(x => x.data().status !== 'Deleted')[0];
      if (!d) throw new Error('Part not found');
      const p = d.data();
      const o = { kind, no, id: d.id, key: partKey(kind, no), raw: p };
      if (kind === 'electrical') { o.name = p.desc; o.onHand = n0(p.qty); }
      else { o.name = p.name; o.required = p.required === '' ? null : n0(p.required); o.used = n0(p.used); o.available = n0(p.available); o.onHand = round3(o.available - o.used); }
      return o;
    }
    const stockOut = r => (r ? { cost: r.cost === '' || r.cost == null ? null : Number(r.cost), vendorId: r.vendorId || '',
      min: r.min === '' || r.min == null ? null : Number(r.min), bin: r.bin || '' } : { cost: null, vendorId: '', min: null, bin: '' });
    async function stockOf(kind, no) {
      const s = await getDoc(ref('partStock', stockId(kind, no)));
      return s.exists() ? s.data() : null;
    }

    /** Everything the Parts list needs beyond the spare-part rows: price, vendor, minimum, bin, which parts are low. */
    async function stockBundle(user, spares) {
      const by = {};
      (await getDocs(collection(db, 'partStock'))).docs.forEach(d => { by[d.data().key] = stockOut(d.data()); });
      const low = [];
      ['electrical', 'mechanical'].forEach(kind => (spares[kind] || []).filter(p => !p.deleted).forEach(p => {
        const st = by[partKey(kind, p.no)];
        if (partIsLow(kind, onHandOf(kind, p), kind === 'mechanical' ? p.required : null, st ? st.min : null)) low.push(partKey(kind, p.no));
      }));
      const vendors = (await getDocs(collection(db, 'vendors'))).docs.map(d => vendorOut(d.data())).filter(v => v.active);
      return { stock: by, low, vendors };
    }

    /** One stock movement, in one transaction: the new quantity on the spare part and the movement record that explains it.
     *  The rules check that the quantity changed by exactly the movement, so a technician cannot touch the stock otherwise. */
    async function moveStock(user, p, type, q, extra) {
      extra = extra || {};
      const money = canUseParts(user);
      const st = money ? await stockOf(p.kind, p.no) : null;
      const moveRef = doc(collection(db, 'partMoves'));
      let balance;
      await runTransaction(db, async tx => {
        const s = await tx.get(ref('spares', p.id));
        const cur = s.data();
        if (!cur || cur.status === 'Deleted') throw new Error('Part not found');
        const next = {};
        if (p.kind === 'electrical') {
          const have = n0(cur.qty);
          if (type === 'Used' && q > have + 1e-9) throw new Error('Only ' + have + ' in stock — count the stock first if that is wrong');
          next.qty = round3(type === 'Used' ? have - q : type === 'Count' ? q : have + q);
          balance = next.qty;
        } else {
          let used = n0(cur.used), avail = n0(cur.available);
          if (type === 'Used' && q > round3(avail - used) + 1e-9) throw new Error('Only ' + round3(avail - used) + ' in stock — count the stock first if that is wrong');
          if (type === 'Used') used = used + q;
          else if (type === 'Returned') { if (q > used) avail = avail + (q - used); used = Math.max(0, used - q); }
          else if (type === 'Received') avail = avail + q;
          else avail = q + used;                                    // Count: on hand becomes q
          next.used = round3(used); next.available = round3(avail);
          balance = round3(avail - used);
        }
        const before = onHandOf(p.kind, cur);
        const qty = type === 'Count' ? round3(balance - before) : type === 'Used' ? -q : q;
        tx.set(ref('spares', p.id), Object.assign({}, cur, next, { lastMove: moveRef.id }, stamp(user)));
        tx.set(moveRef, { at: nowText(), ms: now().getTime(), key: p.key, kind: p.kind, no: p.no, name: clean(p.name, 200), type, qty,
          balance, order: extra.order || '', orderAssignee: extra.orderAssignee || '', orderCreator: extra.orderCreator || '',
          cost: extra.cost !== undefined ? extra.cost : (st && st.cost !== '' && st.cost != null ? Number(st.cost) : null),
          by: user.username, note: clean(extra.note, 200), spareId: p.id });
      });
      if (money) await lowStockCheck(user, p, balance).catch(() => {});
      return balance;
    }
    /** A part that has just become low is announced once to the managers; one that recovered may be announced again later. */
    async function lowStockCheck(user, p, onHand) {
      const st = await stockOf(p.kind, p.no);
      const fresh = await partFind(p.kind, p.no);
      const low = partIsLow(p.kind, onHand, p.kind === 'mechanical' ? fresh.required : null, st ? st.min : null);
      const was = !!(st && st.alerted);
      if (low === was) return;
      const b = writeBatch(db);
      b.set(ref('partStock', stockId(p.kind, p.no)), Object.assign({ key: p.key, kind: p.kind, no: p.no, cost: '', vendorId: '', min: '', bin: '' },
        st || {}, { alerted: low }, stamp(user)));
      if (low) (await allUsers()).filter(u => u.active && isManagerRole(u.role))
        .forEach(u => notify(b, user, u.username, { kind: 'lowstock', id: p.key, title: p.name, by: user.name }));
      await b.commit();
    }
    async function upsertStock(user, p, patch) {
      const st = await stockOf(p.kind, p.no);
      const b = writeBatch(db);
      b.set(ref('partStock', stockId(p.kind, p.no)), Object.assign({ key: p.key, kind: p.kind, no: p.no, cost: '', vendorId: '', min: '', bin: '', alerted: false },
        st || {}, patch, stamp(user)));
      await b.commit();
    }

    const moveOut = (r, money) => ({ at: r.at, key: r.key, kind: r.kind, no: r.no, name: r.name, type: r.type, qty: r.qty, balance: r.balance,
      order: r.order, cost: money ? (r.cost == null ? null : r.cost) : null, by: r.by, note: r.note || '' });
    const byTime = (a, b) => String(a.at).localeCompare(String(b.at)) || (a.ms || 0) - (b.ms || 0);
    /** Movements on a work order. People without the stock right only ever ask for the ones they may read. */
    async function movesOnOrder(user, id) {
      const col = collection(db, 'partMoves');
      if (canUseParts(user)) return (await getDocs(query(col, where('order', '==', id)))).docs.map(d => d.data());
      const seen = {}, out = [];
      for (const f of ['orderAssignee', 'orderCreator']) {
        (await getDocs(query(col, where(f, '==', user.username)))).docs.forEach(d => {
          if (!seen[d.id] && d.data().order === id) { seen[d.id] = true; out.push(d.data()); }
        });
      }
      return out;
    }
    const canPartsOnOrder = (user, t) => canUseParts(user) || (lc(t.assignee) === lc(user.username) && t.status !== 'Cancelled');

    async function partUse(user, f) {
      f = f || {};
      const type = f.type === 'Returned' ? 'Returned' : 'Used';
      const order = clean(f.order, 30);
      let task = null;
      if (order) task = await findTask(order, user).catch(err => { throw /someone else/.test(err.message) ? new Error('You do not have permission to log parts') : new Error('Work order not found'); });
      if (task ? !canPartsOnOrder(user, task) : !canUseParts(user)) throw new Error('You do not have permission to log parts');
      const p = await partFind(f.kind, f.no), q = qtyOf(f.qty);
      if (type === 'Returned') {
        if (!order) throw new Error('Choose the work order the part came back from');
        const net = round3((await movesOnOrder(user, order)).filter(m => m.key === p.key && (m.type === 'Used' || m.type === 'Returned')).reduce((a, m) => a - m.qty, 0));
        if (q > net) throw new Error('Only ' + net + ' of this part was used on that work order');
      }
      const balance = await moveStock(user, p, type, q, { order, orderAssignee: task ? task.assignee : '', orderCreator: task ? task.createdBy : '', note: f.note });
      return { ok: true, balance, name: p.name };
    }
    async function partReceive(user, f) {
      if (!canUseParts(user)) throw new Error('You do not have permission to change spare parts');
      f = f || {};
      const p = await partFind(f.kind, f.no), q = qtyOf(f.qty);
      let cost;
      if (f.cost !== undefined && String(f.cost).trim() !== '') { cost = cleanCost(f.cost); await upsertStock(user, p, { cost }); }
      const balance = await moveStock(user, p, 'Received', q, { cost, note: f.note });
      return { ok: true, balance };
    }
    async function partCount(user, f) {
      if (!canUseParts(user)) throw new Error('You do not have permission to change spare parts');
      f = f || {};
      const p = await partFind(f.kind, f.no);
      const n = numOf(f.counted);
      if (n === null || n < 0 || n > 1000000) throw new Error('Counted quantity must be a number, 0 or more');
      const counted = round3(n), diff = round3(counted - p.onHand);
      const balance = await moveStock(user, p, 'Count', counted, { note: f.note || 'Stock count' });
      return { ok: true, balance, difference: diff };
    }
    async function partDetails(user, f) {
      if (!canUseParts(user)) throw new Error('You do not have permission to change spare parts');
      f = f || {};
      const p = await partFind(f.kind, f.no), patch = {};
      if (f.cost !== undefined) patch.cost = String(f.cost).trim() === '' ? '' : cleanCost(f.cost);
      if (f.vendorId !== undefined) {
        const v = clean(f.vendorId, 20);
        if (v) { const s = await getDoc(ref('vendors', v)); if (!s.exists() || s.data().active === false) throw new Error('Vendor not found'); }
        patch.vendorId = v;
      }
      if (f.min !== undefined) {
        if (p.kind === 'mechanical') throw new Error('For mechanical parts the minimum is the Required qty');
        const raw = String(f.min).trim();
        if (raw !== '' && (numOf(raw) === null || numOf(raw) < 0 || numOf(raw) > 1000000)) throw new Error('Minimum must be a number, 0 or more');
        patch.min = raw === '' ? '' : round3(numOf(raw));
      }
      if (f.bin !== undefined) patch.bin = clean(f.bin, 40);
      await upsertStock(user, p, patch);
      await lowStockCheck(user, p, p.onHand).catch(() => {});
      return { ok: true };
    }
    async function partInfo(user, kind, no) {
      if (!canSeeSpares(user)) throw new Error('You do not have access to spare parts');
      const p = await partFind(kind, no);
      const st = stockOut(await stockOf(p.kind, p.no));
      const v = st.vendorId ? await getDoc(ref('vendors', st.vendorId)) : null;
      const log = (await getDocs(query(collection(db, 'partMoves'), where('key', '==', p.key)))).docs.map(d => d.data()).sort(byTime).reverse();
      const cutoff = addDays(todayIso(now()), -90);
      const recent = log.filter(m => String(m.at).slice(0, 10) >= cutoff);
      const used90 = recent.filter(m => m.type === 'Used').reduce((a, m) => a - m.qty, 0) - recent.filter(m => m.type === 'Returned').reduce((a, m) => a + m.qty, 0);
      return { ok: true, part: { key: p.key, kind: p.kind, no: p.no, name: p.name, onHand: p.onHand, required: p.required === undefined ? null : p.required },
        stock: st, vendor: v && v.exists() ? vendorOut(v.data()) : null, low: partIsLow(p.kind, p.onHand, p.required, st.min),
        value: st.cost === null ? null : round3(st.cost * Math.max(0, p.onHand)), used90: round3(used90),
        moves: log.slice(0, 40).map(m => moveOut(Object.assign({}, m, { cost: m.cost == null ? st.cost : m.cost }), true)) };
    }
    /** Search for the "add a part" picker on a work order. */
    async function partsLookup(user, q) {
      const mine = canUseParts(user) || (await getDocs(query(collection(db, 'tasks'), where('assignee', '==', user.username)))).docs
        .some(d => d.data().status === 'Open' || d.data().status === 'In progress');
      if (!mine) throw new Error('You do not have permission to log parts');
      const s = lc(q), sp = await sparesList(false), out = [];
      ['mechanical', 'electrical'].forEach(kind => sp[kind].forEach(p => {
        const name = kind === 'mechanical' ? p.name : p.desc;
        if (s && [p.no, name, kind === 'mechanical' ? p.machine : p.brand].join(' ').toLowerCase().indexOf(s) < 0) return;
        out.push({ kind, no: p.no, name, onHand: onHandOf(kind, p), sub: kind === 'mechanical' ? p.machine : p.brand });
      }));
      return { ok: true, parts: out.slice(0, 25), more: Math.max(0, out.length - 25) };
    }
    async function taskParts(user, id) {
      const task = await findTask(id, user).catch(err => { throw /someone else/.test(err.message) ? new Error('You do not have permission to see the parts of this work order') : err; });
      if (!(canUseParts(user) || lc(task.assignee) === lc(user.username) || lc(task.createdBy) === lc(user.username))) throw new Error('You do not have permission to see the parts of this work order');
      const money = canSeeSpares(user);
      const costs = {};
      if (money) (await getDocs(collection(db, 'partStock'))).docs.forEach(d => { costs[d.data().key] = stockOut(d.data()).cost; });
      const moves = (await movesOnOrder(user, task.id)).filter(m => m.type === 'Used' || m.type === 'Returned').sort(byTime)
        .map(m => moveOut(Object.assign({}, m, { cost: m.cost == null ? (costs[m.key] == null ? null : costs[m.key]) : m.cost }), money));
      const net = {};
      moves.forEach(m => { const n = net[m.key] = net[m.key] || { key: m.key, kind: m.kind, no: m.no, name: m.name, qty: 0, cost: 0 }; n.qty += -m.qty; n.cost += -m.qty * (m.cost || 0); });
      const lines = Object.keys(net).map(k => net[k]).filter(n => round3(n.qty) !== 0);
      lines.forEach(n => { n.qty = round3(n.qty); n.cost = round3(n.cost); if (!money) delete n.cost; });
      return { ok: true, lines, moves, total: money ? round3(lines.reduce((a, n) => a + n.cost, 0)) : null,
               canAdd: canPartsOnOrder(user, task) && task.status !== 'Cancelled' };
    }

    /* ---- vendors ---- */
    const vendorOut = r => ({ id: r.id, name: r.name, phone: r.phone || '', email: r.email || '', notes: r.notes || '', active: r.active !== false });
    async function vendorsList(user) {
      if (!canSeeSpares(user)) throw new Error('You do not have access to spare parts');
      const list = (await getDocs(collection(db, 'vendors'))).docs.map(d => vendorOut(d.data())).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return { ok: true, vendors: list, canEdit: canUseParts(user) };
    }
    async function vendorSave(user, f) {
      if (!canUseParts(user)) throw new Error('You do not have permission to change spare parts');
      f = f || {};
      const name = clean(f.name, 80);
      if (!name) throw new Error('Enter the vendor name');
      const email = clean(f.email, 80);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address');
      const rows = (await getDocs(collection(db, 'vendors'))).docs.map(d => d.data());
      if (rows.some(r => lc(r.name) === lc(name) && r.id !== f.id)) throw new Error('A vendor with this name already exists');
      const old = f.id ? rows.filter(r => r.id === f.id)[0] : null;
      if (f.id && !old) throw new Error('Vendor not found');
      const data = { name, phone: clean(f.phone, 30), email, notes: clean(f.notes, 300), active: f.active !== false, ...stamp(user) };
      if (old) { const b = writeBatch(db); b.set(ref('vendors', old.id), Object.assign({ id: old.id }, data)); await b.commit(); return { ok: true, id: old.id }; }
      const id = await runTransaction(db, async tx => {
        const id = 'V' + String(await nextNo(tx, 'vendors')).padStart(3, '0');
        tx.set(ref('vendors', id), Object.assign({ id }, data));
        return id;
      });
      return { ok: true, id };
    }

    /* ---- procedures: checklists with pass / fail, numbers, and steps that show only after a pass or a fail ---- */
    function cleanSteps(list) {
      if (!Array.isArray(list) || !list.length) throw new Error('Add at least one step');
      if (list.length > 40) throw new Error('A procedure can have up to 40 steps');
      return list.map((s, i) => {
        s = s || {};
        const text = clean(s.text, 200);
        if (!text) throw new Error('Step ' + (i + 1) + ' needs some text');
        const st = { id: 's' + (i + 1), text, type: STEP_TYPES.indexOf(s.type) >= 0 ? s.type : 'passfail', required: !(s.required === false || s.required === 'false') };
        if (st.type === 'number') {
          st.unit = clean(s.unit, 12);
          ['min', 'max'].forEach(k => {
            if (s[k] === undefined || s[k] === null || String(s[k]).trim() === '') return;
            const n = numOf(s[k]);
            if (n === null) throw new Error('Step ' + (i + 1) + ': ' + k + ' must be a number');
            st[k] = n;
          });
          if (st.min !== undefined && st.max !== undefined && st.min > st.max) throw new Error('Step ' + (i + 1) + ': the minimum is above the maximum');
        }
        if (s.showIf && s.showIf.step) {
          const n = Number(String(s.showIf.step).replace(/^s/, ''));
          if (!(n >= 1 && n <= i) || !isFinite(n)) throw new Error('Step ' + (i + 1) + ': a condition must depend on an earlier step');
          if ((list[n - 1].type || 'passfail') !== 'passfail') throw new Error('Step ' + (i + 1) + ': a condition can depend only on a pass/fail step');
          st.showIf = { step: 's' + n, when: s.showIf.when === 'pass' ? 'pass' : 'fail' };
        }
        return st;
      });
    }
    /** Checks a run's answers against the steps (hidden steps are skipped) and lists what failed. */
    function procEvaluate(steps, answers) {
      answers = answers && typeof answers === 'object' ? answers : {};
      const shown = {}, result = {}, out = {}, failed = [];
      steps.forEach(s => {
        if (s.showIf && !(shown[s.showIf.step] && result[s.showIf.step] === s.showIf.when)) { shown[s.id] = false; return; }
        shown[s.id] = true;
        const a = answers[s.id] && typeof answers[s.id] === 'object' ? answers[s.id] : {}, note = clean(a.note, 300);
        let v = a.v, res = 'pass';
        if (s.type === 'passfail') {
          if (v !== 'pass' && v !== 'fail') { if (s.required) throw new Error('Answer this step: ' + s.text); res = 'skip'; v = ''; }
          else if (v === 'fail') { if (!note) throw new Error('Write a note for the failed step: ' + s.text); res = 'fail'; failed.push({ id: s.id, text: s.text, why: note }); }
        } else if (s.type === 'check') {
          v = v === true || v === 'true';
          if (!v) { if (s.required) throw new Error('Tick this step: ' + s.text); res = 'skip'; }
        } else if (s.type === 'number') {
          const raw = String(v == null ? '' : v).trim();
          if (raw === '') { if (s.required) throw new Error('Enter a value: ' + s.text); res = 'skip'; v = ''; }
          else {
            const n = numOf(raw);
            if (n === null) throw new Error('Enter a number: ' + s.text);
            v = n;
            if ((s.min !== undefined && n < s.min) || (s.max !== undefined && n > s.max)) {
              res = 'fail'; failed.push({ id: s.id, text: s.text, why: n + (s.unit ? ' ' + s.unit : '') + ' is outside ' + (s.min !== undefined ? s.min : '…') + ' – ' + (s.max !== undefined ? s.max : '…') });
            }
          }
        } else {
          v = clean(v, 500);
          if (!v && s.required) throw new Error('Write an answer: ' + s.text);
          if (!v) res = 'skip';
        }
        result[s.id] = res; out[s.id] = { v, note };
      });
      return { answers: out, failed, result, shown };
    }
    const procOut = r => ({ id: r.id, name: r.name, category: r.category || '', steps: r.steps || [], active: r.active !== false,
      failAssignee: r.failAssignee || '', updated: r.updatedText || '' });
    async function procedureList(user) {
      const mgr = isManager(user);
      const list = (await getDocs(collection(db, 'procedures'))).docs.map(d => procOut(d.data())).filter(p => mgr || p.active)
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return { ok: true, procedures: list, canEdit: mgr };
    }
    async function procedureSave(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can change procedures');
      f = f || {};
      const name = clean(f.name, 80);
      if (!name) throw new Error('Enter a procedure name');
      const steps = cleanSteps(f.steps);
      const fail = clean(f.failAssignee, 60);
      if (fail && !(await assignableOne(fail))) throw new Error('Choose who gets the work order when a step fails');
      const old = f.id ? await getDoc(ref('procedures', clean(f.id, 20))) : null;
      if (f.id && !old.exists()) throw new Error('Procedure not found');
      const data = { name, category: CATEGORIES.indexOf(f.category) >= 0 ? f.category : '', steps, active: !(f.active === false || f.active === 'false'),
                     failAssignee: fail ? lc(fail) : '', updatedText: nowText(), ...stamp(user) };
      if (old) {
        const r = Object.assign({ id: old.id, createdBy: old.data().createdBy, created: old.data().created }, data);
        const b = writeBatch(db); b.set(old.ref, r); await b.commit();
        return { ok: true, procedure: procOut(r) };
      }
      const r = await runTransaction(db, async tx => {
        const id = 'P-' + String(await nextNo(tx, 'procedures')).padStart(3, '0');
        const r = Object.assign({ id, createdBy: user.username, created: nowText() }, data);
        tx.set(ref('procedures', id), r);
        return r;
      });
      return { ok: true, procedure: procOut(r) };
    }
    const runOut = r => ({ id: r.id, procedureId: r.procedureId, procedure: r.procedure, taskId: r.taskId, assetNo: r.assetNo, asset: r.asset,
      by: r.by, name: r.name, at: r.at, failed: r.failed || 0, result: r.result, order: r.order || '' });
    /** A completed procedure. Failed steps make one work order (and the managers hear about it). */
    async function procedureRun(user, f) {
      f = f || {};
      const ps = await getDoc(ref('procedures', clean(f.procedureId, 20) || '-'));
      if (!ps.exists() || ps.data().active === false) throw new Error('Procedure not found');
      const pr = ps.data();
      let t = null;
      if (f.taskId) {
        t = await findTask(f.taskId, user);
        if (lc(t.assignee) !== lc(user.username) && !isManager(user)) throw new Error('This work order is assigned to someone else');
        if (t.status === 'Done' || t.status === 'Cancelled') throw new Error('This work order is finished');
        if (t.procedure && t.procedure !== pr.id) throw new Error('This work order uses another procedure');
        if ((await getDoc(ref('taskRuns', t.id))).exists()) throw new Error('This procedure was already completed for this work order');
      }
      const no = clean(f.assetNo, 60) || (t ? t.equipmentNo : '');
      const asset = no ? await assetByNo(no) : null;
      const ev = procEvaluate(pr.steps || [], f.answers);
      let pick = null;
      if (ev.failed.length) {
        const pool = await assignable();
        pick = [pr.failAssignee, t ? t.assignee : '', user.username].filter(Boolean).map(lc)
          .map(n => pool.filter(u => lc(u.username) === n)[0]).filter(Boolean)[0] || pool[0] || null;
      }
      const at = nowText();
      const out = await runTransaction(db, async tx => {
        // a transaction reads everything before it writes anything
        if (t && (await tx.get(ref('taskRuns', t.id))).exists()) throw new Error('This procedure was already completed for this work order');
        const rc = await tx.get(ref('counters', 'runs')), tc = pick ? await tx.get(ref('counters', 'tasks')) : null;
        const rn = (rc.exists() ? rc.data().n : 0) + 1;
        tx.set(ref('counters', 'runs'), { n: rn });
        const id = 'RN-' + String(rn).padStart(4, '0');
        let order = '';
        if (pick) {
          const tn = (tc.exists() ? tc.data().n : 0) + 1;
          tx.set(ref('counters', 'tasks'), { n: tn });
          order = 'T-' + String(tn).padStart(4, '0');
          tx.set(ref('tasks', order), { id: order, created: at, createdBy: user.username, creatorName: user.name, assignee: pick.username, assigneeName: pick.name,
            title: ('Failed check: ' + pr.name + (asset ? ' — ' + asset.name : '')).slice(0, 140),
            details: ('Run ' + id + (t ? ' (work order ' + t.id + ')' : '') + ' found ' + ev.failed.length + ' problem(s):\n' + ev.failed.map(x => '- ' + x.text + ': ' + x.why).join('\n')).slice(0, 2000),
            equipment: (asset ? asset.name : (t ? t.equipment : '')).slice(0, 120), priority: 'High', due: '', link: '', status: 'Open', started: '', done: '',
            doneNote: '', donePhoto: '', equipmentNo: no, line: '', location: '', category: pr.category || '', needNote: false, needPhoto: false, approval: '',
            approvalBy: '', hours: '', source: 'Procedure', assets: [], assetNos: [], needSignature: false, signed: false, signedName: '', procedure: '',
            mentioned: [], limitId: '', runId: id, ...taskStamp(user) });
        }
        tx.set(ref('procedureRuns', id), { id, procedureId: pr.id, procedure: pr.name, taskId: t ? t.id : '', assetNo: no, asset: asset ? asset.name : (t ? t.equipment : ''),
          by: user.username, name: user.name, at, answers: ev.answers, failed: ev.failed.length, result: ev.failed.length ? 'Failed' : 'Passed', order,
          atServer: serverTimestamp() });
        if (t) tx.set(ref('taskRuns', t.id), { run: id, by: user.username });
        return { id, order };
      });
      if (ev.failed.length) {
        const b = writeBatch(db);
        if (out.order) addHistory(b, out.order, 'Created', user, 'Failed steps in ' + out.id);
        (await allUsers()).filter(u => u.active && isManagerRole(u.role)).forEach(u => notify(b, user, u.username, { kind: 'procedureFail', id: out.id, title: pr.name, by: user.name }));
        if (out.order) notify(b, user, pick.username, { kind: 'assigned', id: out.order, title: 'Failed check: ' + pr.name, priority: 'High', by: user.name });
        await b.commit();
      }
      return { ok: true, run: out.id, failed: ev.failed.length, order: out.order, problems: ev.failed };
    }
    async function procedureRuns(user, f) {
      f = f || {};
      const col = collection(db, 'procedureRuns');
      let rows = (await getDocs(isManager(user) ? col : query(col, where('by', '==', user.username)))).docs.map(d => d.data());
      if (f.taskId) rows = rows.filter(r => r.taskId === String(f.taskId));
      if (f.procedureId) rows = rows.filter(r => r.procedureId === String(f.procedureId));
      if (f.assetNo) rows = rows.filter(r => r.assetNo === String(f.assetNo));
      rows.sort((a, b) => String(b.at).localeCompare(String(a.at)) || String(b.id).localeCompare(String(a.id)));
      return { ok: true, runs: rows.slice(0, 100).map(runOut) };
    }
    /** Everything a printed audit sheet needs for one run: answers, the work order, its photo and signature. */
    async function procedureAudit(user, f) {
      const s = await getDoc(ref('procedureRuns', clean((f || {}).id, 20) || '-')).catch(() => null);
      if (!s || !s.exists()) throw new Error(s ? 'Run not found' : 'You do not have permission to see this run');
      const r = s.data();
      if (!isManager(user) && lc(r.by) !== lc(user.username)) throw new Error('You do not have permission to see this run');
      const ps = await getDoc(ref('procedures', r.procedureId));
      const steps = ps.exists() ? ps.data().steps || [] : [], answers = r.answers || {};
      const rows = steps.filter(st => answers[st.id] !== undefined).map(st => {
        const a = answers[st.id], v = a.v;
        const res = st.type === 'passfail' ? (v === 'pass' || v === 'fail' ? v : 'skip') : st.type === 'check' ? (v ? 'pass' : 'skip')
          : st.type === 'number' ? (v === '' ? 'skip' : ((st.min !== undefined && v < st.min) || (st.max !== undefined && v > st.max) ? 'fail' : 'pass')) : (v ? 'pass' : 'skip');
        return { text: st.text, type: st.type, unit: st.unit || '', answer: st.type === 'check' ? (v ? 'Done' : '') : v, note: a.note || '', result: res };
      });
      let task = null;
      if (r.taskId) {
        try {
          const t = await findTask(r.taskId, user);
          const sig = t.signed ? await getDoc(ref('signatures', t.id)).catch(() => null) : null;
          task = { id: t.id, title: t.title, status: t.status, done: t.done, photo: t.donePhoto || '', signature: sig && sig.exists() ? sig.data().data : '',
                   signedName: t.signedName || '', assignee: t.assigneeName };
        } catch (err) { task = null; }
      }
      return { ok: true, run: runOut(r), steps: rows, task };
    }

    /* ---- purchase orders: requested → approved → ordered → (partly) received ---- */
    const poOut = r => ({ id: r.id, created: r.created, by: r.by, name: r.name, vendorId: r.vendorId || '', vendor: r.vendor || '', lines: r.lines || [],
      total: r.total || 0, status: r.status, note: r.note || '', decidedBy: r.decidedBy || '', decided: r.decided || '', decisionNote: r.decisionNote || '',
      ordered: r.ordered || '', received: r.received || '' });
    const poTotal = lines => round3(lines.reduce((s, l) => s + l.qty * (l.cost || 0), 0));
    const poSummary = lines => lines.length + ' part' + (lines.length === 1 ? '' : 's');
    async function poFind(id) {
      const s = await getDoc(ref('purchaseOrders', clean(id, 20) || '-'));
      if (!s.exists()) throw new Error('Purchase order not found');
      return s.data();
    }
    async function poPut(user, r) {
      const b = writeBatch(db);
      b.set(ref('purchaseOrders', r.id), Object.assign({}, r, stamp(user)));
      await b.commit();
    }
    async function poList(user) {
      if (!canUseParts(user)) throw new Error('You do not have permission to see purchase orders');
      const open = s => (s === 'Requested' ? 0 : s === 'Approved' ? 1 : s === 'Ordered' || s === 'Partly received' ? 2 : 3);
      const list = (await getDocs(collection(db, 'purchaseOrders'))).docs.map(d => poOut(d.data()))
        .sort((a, b) => open(a.status) - open(b.status) || String(b.created).localeCompare(String(a.created)) || String(b.id).localeCompare(String(a.id)));
      return { ok: true, orders: list.slice(0, 200), canDecide: isManager(user) };
    }
    async function poCreate(user, f) {
      if (!canUseParts(user)) throw new Error('You do not have permission to request parts');
      f = f || {};
      if (!Array.isArray(f.lines) || !f.lines.length) throw new Error('Add at least one part');
      if (f.lines.length > 30) throw new Error('A purchase order can have up to 30 parts');
      const seen = {}, lines = [];
      for (const l0 of f.lines) {
        const l = l0 || {};
        const p = await partFind(l.kind, l.no);
        if (seen[p.key]) throw new Error('Part ' + p.no + ' is listed twice');
        seen[p.key] = true;
        const st = stockOut(await stockOf(p.kind, p.no));
        lines.push({ kind: p.kind, no: p.no, name: p.name, qty: qtyOf(l.qty), cost: l.cost === undefined || String(l.cost).trim() === '' ? (st.cost || 0) : cleanCost(l.cost), got: 0 });
      }
      let vendor = null;
      if (f.vendorId) { const v = await getDoc(ref('vendors', clean(f.vendorId, 20))); if (!v.exists()) throw new Error('Supplier not found'); vendor = v.data(); }
      const r = await runTransaction(db, async tx => {
        const id = 'PO-' + String(await nextNo(tx, 'purchaseOrders')).padStart(4, '0');
        const r = { id, created: nowText(), by: user.username, name: user.name, vendorId: vendor ? vendor.id : '', vendor: vendor ? vendor.name : '',
          lines, total: poTotal(lines), status: 'Requested', note: clean(f.note, 300), decidedBy: '', decided: '', decisionNote: '', ordered: '', received: '' };
        tx.set(ref('purchaseOrders', id), Object.assign({}, r, stamp(user)));
        return r;
      });
      const b = writeBatch(db);
      (await allUsers()).filter(u => u.active && isManagerRole(u.role))
        .forEach(u => notify(b, user, u.username, { kind: 'po', id: r.id, title: poSummary(lines) + (r.vendor ? ' · ' + r.vendor : ''), by: user.name }));
      await b.commit();
      return { ok: true, id: r.id, order: poOut(r) };
    }
    async function poDecide(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can approve purchase orders');
      f = f || {};
      const r = await poFind(f.id);
      if (r.status !== 'Requested') throw new Error('This purchase order was already answered');
      if (f.decision === 'approve') r.status = 'Approved';
      else if (f.decision === 'reject') {
        const note = clean(f.note, 300);
        if (!note) throw new Error('Write the reason for rejecting');
        r.status = 'Rejected'; r.decisionNote = note;
      } else throw new Error('Choose approve or reject');
      r.decidedBy = user.username; r.decided = nowText();
      await poPut(user, r);
      const b = writeBatch(db);
      notify(b, user, r.by, { kind: 'poDecision', id: r.id, title: poSummary(r.lines || []), status: r.status, by: user.name });
      await b.commit();
      return { ok: true, order: poOut(r) };
    }
    async function poOrder(user, f) {
      if (!canUseParts(user)) throw new Error('You do not have permission to change purchase orders');
      const r = await poFind((f || {}).id);
      if (r.status !== 'Approved') throw new Error('Only an approved purchase order can be marked as ordered');
      r.status = 'Ordered'; r.ordered = nowText();
      await poPut(user, r);
      return { ok: true, order: poOut(r) };
    }
    async function poReceive(user, f) {
      if (!canUseParts(user)) throw new Error('You do not have permission to receive parts');
      f = f || {};
      const r = await poFind(f.id);
      if (r.status !== 'Ordered' && r.status !== 'Partly received') throw new Error('This purchase order is not waiting for delivery');
      const lines = r.lines || [];
      const take = Array.isArray(f.lines) && f.lines.length ? f.lines.map(x => ({ i: Number(x && x.index), q: qtyOf(x && x.qty, 'Received quantity') }))
        : lines.map((l, i) => ({ i, q: round3(l.qty - l.got) })).filter(x => x.q > 0);
      if (!take.length) throw new Error('Nothing left to receive');
      for (const x of take) {
        const l = lines[x.i];
        if (!l) throw new Error('Line not found');
        if (x.q > round3(l.qty - l.got)) throw new Error(l.no + ': only ' + round3(l.qty - l.got) + ' still expected');
        await partFind(l.kind, l.no);   // stop before anything changes if a part was deleted
      }
      for (const x of take) {
        const l = lines[x.i];
        await partReceive(user, { kind: l.kind, no: l.no, qty: x.q, cost: l.cost, note: 'PO ' + r.id });
        l.got = round3(l.got + x.q);
      }
      const all = lines.every(l => l.got >= l.qty);
      r.lines = lines; r.status = all ? 'Received' : 'Partly received';
      if (all) r.received = nowText();
      await poPut(user, r);
      return { ok: true, order: poOut(r) };
    }
    async function poCancel(user, f) {
      const r = await poFind((f || {}).id);
      if (['Received', 'Rejected', 'Cancelled'].indexOf(r.status) >= 0) throw new Error('This purchase order is already closed');
      if ((r.lines || []).some(l => l.got > 0)) throw new Error('Some parts were already received — it cannot be cancelled');
      if (!(isManager(user) || (r.status === 'Requested' && lc(r.by) === lc(user.username)))) throw new Error('You do not have permission to cancel this purchase order');
      r.status = 'Cancelled'; r.decidedBy = user.username; r.decided = nowText(); r.decisionNote = clean((f || {}).note, 300);
      await poPut(user, r);
      return { ok: true, order: poOut(r) };
    }

    /* ---- schedule: shifts, time off, workload, job time estimates ---- */
    const weekdayOf = iso => isoNoon(iso).getUTCDay();
    const availOf = (username, rows) => {
      const r = rows[lc(username)];
      return { days: r ? (r.workDays || []).filter(n => n >= 0 && n <= 6) : DEFAULT_WORK_DAYS, hours: r && r.hours !== '' && r.hours != null ? Number(r.hours) : 8 };
    };
    async function availRows() { const m = {}; (await getDocs(collection(db, 'availability'))).docs.forEach(d => { m[d.id] = d.data(); }); return m; }
    async function offRows() { return (await getDocs(collection(db, 'timeOff'))).docs.map(d => d.data()); }
    function dayStatus(username, iso, av, offs) {
      const o = offs.filter(x => lc(x.username) === lc(username) && x.from <= iso && x.to >= iso)[0];
      if (o) return { status: 'off', reason: o.type };
      if (av.days.indexOf(weekdayOf(iso)) < 0) return { status: 'rest', reason: 'Day off' };
      return { status: 'work', reason: '' };
    }
    /** "Tom is not working on 2026-12-04 (Leave)" when a job is due on someone's day off. */
    async function offWarning(username, iso) {
      if (!iso) return '';
      const s = dayStatus(username, iso, availOf(username, await availRows()), await offRows());
      if (s.status === 'work') return '';
      const u = (await getDoc(ref('users', lc(username)))).data();
      return (u ? u.name : username) + ' is not working on ' + iso + ' (' + s.reason + ')';
    }
    async function availabilitySave(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can change shifts');
      f = f || {};
      const who = await assignableOne(f.username);
      if (!who) throw new Error('Choose a person');
      const days = (Array.isArray(f.workDays) ? f.workDays : []).map(Number).filter((n, i, a) => n >= 0 && n <= 6 && Math.floor(n) === n && a.indexOf(n) === i).sort();
      const hours = Number(f.hours);
      if (!isFinite(hours) || hours < 0 || hours > 24) throw new Error('Hours per day must be between 0 and 24');
      const b = writeBatch(db);
      b.set(ref('availability', who.username), { username: who.username, workDays: days, hours, ...stamp(user) });
      await b.commit();
      return { ok: true };
    }
    async function timeOffAdd(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can record time off');
      f = f || {};
      const who = await assignableOne(f.username);
      if (!who) throw new Error('Choose a person');
      const from = cleanDate(f.from), to = cleanDate(f.to || f.from);
      if (!from || !to) throw new Error('Choose the dates');
      if (to < from) throw new Error('The end date is before the start date');
      if (Math.round((isoNoon(to) - isoNoon(from)) / 864e5) > 366) throw new Error('Time off can be up to a year');
      const id = await runTransaction(db, async tx => {
        const id = 'O-' + String(await nextNo(tx, 'timeOff')).padStart(3, '0');
        tx.set(ref('timeOff', id), { id, username: who.username, name: who.name, from, to, type: OFF_TYPES.indexOf(f.type) >= 0 ? f.type : 'Leave',
          note: clean(f.note, 200), by: user.username, created: nowText(), ...stamp(user) });
        return id;
      });
      const clashes = (await getDocs(query(collection(db, 'tasks'), where('assignee', '==', who.username)))).docs.map(d => d.data())
        .filter(t => (t.status === 'Open' || t.status === 'In progress') && t.due >= from && t.due <= to).map(t => t.id).sort();
      return { ok: true, id, clashes };
    }
    async function timeOffDelete(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can record time off');
      const r = ref('timeOff', clean((f || {}).id, 20) || '-');
      if (!(await getDoc(r)).exists()) throw new Error('Time off not found');
      const b = writeBatch(db); b.delete(r); await b.commit();
      return { ok: true };
    }
    async function availabilityList(user) {
      if (!isManager(user)) throw new Error('Only a supervisor can see shifts');
      const av = await availRows(), today = todayIso(now());
      return { ok: true,
        people: (await assignable()).map(u => { const a = availOf(u.username, av); return { username: u.username, name: u.name, role: u.role, workDays: a.days, hours: a.hours }; }),
        timeOff: (await offRows()).filter(r => r.to >= today).sort((a, b) => a.from.localeCompare(b.from))
          .map(r => ({ id: r.id, username: r.username, name: r.name, from: r.from, to: r.to, type: r.type, note: r.note })) };
    }
    /** Typical hours for a job like this one, from finished work orders: same machine and title, then machine, title, category. */
    function estimateFor(t, done) {
      const hrs = r => Number(r.hours);
      const good = r => r.status === 'Done' && r.hours !== '' && isFinite(hrs(r)) && hrs(r) > 0 && r.id !== t.id;
      const pools = [
        ['same machine and job', r => t.equipmentNo && r.equipmentNo === t.equipmentNo && lc(r.title) === lc(t.title)],
        ['same machine', r => t.equipmentNo && r.equipmentNo === t.equipmentNo],
        ['same job', r => t.title && lc(r.title) === lc(t.title)],
        ['same category', r => t.category && r.category === t.category]
      ];
      for (const [basis, match] of pools) {
        const m = done.filter(r => good(r) && match(r));
        if (m.length) return { hours: Math.round(m.reduce((s, r) => s + hrs(r), 0) / m.length * 4) / 4, n: m.length, basis };
      }
      return { hours: null, n: 0, basis: '' };
    }
    /** Finished work orders this person may read (a supervisor: all; someone with the tasks right: the ones they made). */
    async function doneTasks(user) {
      const q = isManager(user) ? collection(db, 'tasks') : query(collection(db, 'tasks'), where('createdBy', '==', user.username));
      return (await getDocs(q)).docs.map(d => d.data()).filter(t => t.status === 'Done');
    }
    async function estimate(user, f) {
      if (!user.perms.tasks) throw new Error('You do not have permission to create tasks');
      f = f || {};
      const e = estimateFor({ id: '', equipmentNo: clean(f.equipmentNo, 60), title: clean(f.title, 140), category: clean(f.category, 40) }, await doneTasks(user));
      return Object.assign({ ok: true }, e);
    }
    async function schedule(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can see the schedule');
      f = f || {};
      const today = todayIso(now()), from = cleanDate(f.from) || addDays(today, -weekdayOf(today));
      const days = []; for (let i = 0; i < 7; i++) days.push(addDays(from, i));
      const all = (await getDocs(collection(db, 'tasks'))).docs.map(d => d.data());
      const done = all.filter(t => t.status === 'Done'), open = all.filter(t => t.status === 'Open' || t.status === 'In progress');
      const av = await availRows(), offs = await offRows();
      const est = {}; open.forEach(t => { est[t.id] = estimateFor(t, done); });
      const card = t => ({ id: t.id, title: t.title, priority: t.priority || 'Normal', status: t.status, equipment: t.equipment, hours: est[t.id].hours,
                           basis: est[t.id].basis, due: t.due, assignee: t.assignee });
      const people = (await assignable()).map(u => {
        const a = availOf(u.username, av), mine = open.filter(t => lc(t.assignee) === lc(u.username));
        const cells = days.map(d => {
          const s = dayStatus(u.username, d, a, offs), here = mine.filter(t => t.due === d);
          return { date: d, status: s.status, reason: s.reason, capacity: s.status === 'work' ? a.hours : 0,
                   load: round3(here.reduce((n, t) => n + (est[t.id].hours || 1), 0)), tasks: here.map(card) };
        });
        return { username: u.username, name: u.name, role: u.role, hours: a.hours, cells,
          overdue: mine.filter(t => t.due && t.due < today).map(card), unscheduled: mine.filter(t => !t.due).map(card),
          later: mine.filter(t => t.due > days[6]).length };
      });
      return { ok: true, from, days, today, people };
    }
    async function scheduleMove(user, f) {
      if (!isManager(user)) throw new Error('Only a supervisor can change the schedule');
      f = f || {};
      const t = await findTask(f.id, user);
      if (t.status !== 'Open' && t.status !== 'In progress') throw new Error('Only open work orders can be moved');
      const due = f.due === '' ? '' : cleanDate(f.due);
      if (f.due !== '' && !due) throw new Error('Choose a date');
      const who = f.assignee || t.assignee;
      if (due) {
        const s = dayStatus(who, due, availOf(who, await availRows()), await offRows());
        if (s.status !== 'work' && !f.force) return { ok: false, conflict: true, reason: s.reason, error: await offWarning(who, due) };
      }
      const out = await taskEdit(user, { id: t.id, due, assignee: lc(who) !== lc(t.assignee) ? who : undefined });
      return { ok: true, task: out.task, warning: due ? await offWarning(who, due) : '' };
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

      // reading pages (layout + the last days, for the "odd reading" hints), daily checklists, limits, causes, running hours
      Object.assign(report, { pages: 0, readingDays: 0, checklists: 0, limits: 0, causes: false, meters: 0, notes: [] });
      for (const p of data.pages || []) {
        if (RECORD_PAGES.indexOf(p.page) < 0) { report.notes.push('Page skipped: ' + p.page); continue; }
        tell('Reading page ' + p.page);
        const pr = ref('pages', p.page);
        let rowIds;
        if (!(await getDoc(pr)).exists()) {
          const rows = (p.rows || []).filter(r => r && (r.section || Number(r.row) >= 1)).slice(0, 600)
            .map(r => (r.section ? { section: clean(r.section, 120) } : Object.keys(r).reduce((o, k) => { o[k] = k === 'row' ? Number(r.row) : clean(r[k], 120); return o; }, {})));
          rowIds = rows.filter(r => r.row).map(r => String(r.row));
          const b = writeBatch(db);
          b.set(pr, { page: p.page, layout: PAGE_LAYOUTS[p.page], refHeader: clean(p.refHeader, 40), rows, rowIds, ...stamp(user) });
          await b.commit();
          report.pages++;
        } else rowIds = (await getDoc(pr)).data().rowIds || [];
        for (const d of p.days || []) {
          const iso = cleanDate(d.iso), dr = ref('readings', dayId(p.page, iso));
          if (!iso || (await getDoc(dr)).exists()) continue;
          const values = {};
          Object.keys(d.values || {}).forEach(k => { if (rowIds.indexOf(String(k)) >= 0) values[String(k)] = clean(d.values[k], 30); });
          const b = writeBatch(db);
          b.set(dr, { page: p.page, iso, values, by: [user.username], updatedAt: serverTimestamp() });
          await b.commit();
          report.readingDays++;
        }
      }
      for (const c of data.checklists || []) {
        if (CHECK_TYPES.indexOf(c.type) < 0 || (await getDoc(ref('checklists', c.type))).exists()) continue;
        const units = (c.units || []).map(u => clean(u, 40)).filter(u => {
          const ok = u && !/[\/]|__/.test(u);
          if (u && !ok) report.notes.push('Unit "' + u + '" skipped: rename it without "/"');
          return ok;
        });
        const items = (c.items || []).map(it => ({ section: clean(it.section, 80), item: clean(it.item, 80), input: it.input === 'reading' ? 'reading' : 'check',
          weekly: !!it.weekly, photo: ['required', 'optional'].indexOf(it.photo) >= 0 ? it.photo : 'no' })).filter(it => it.item);
        const b = writeBatch(db);
        b.set(ref('checklists', c.type), { type: c.type, items, units, ...stamp(user) });
        await b.commit();
        report.checklists++;
      }
      if ((data.limits || []).length && (await limitRows()).length === 0) {
        for (const l of data.limits) {
          if (l.active === false && !l.min && !l.max) continue;
          const r = await limitSave(user, { page: l.page, row: l.row, label: l.label, min: l.min, max: l.max, assignee: l.assignee,
                                            priority: l.priority, active: l.active !== false }).catch(err => ({ ok: false, error: err.message }));
          if (r.ok) report.limits++; else report.notes.push('Limit ' + (l.id || '') + ' skipped: ' + r.error);
        }
      }
      if ((data.causes || []).length && !(await getDoc(ref('settings', 'causes'))).exists()) {
        const r = await causesSave(user, data.causes).catch(() => null);
        report.causes = !!(r && r.ok);
      }
      const eqNames = {};
      (await equipmentList(true)).forEach(e => { if (e.no) eqNames[e.no] = e.name; });
      for (const m of data.hourMeters || []) {
        const no = clean(m.no, 60), v = numOf(m.reading);
        if (!no || v === null || (await meterRows(no)).length) continue;
        const b = writeBatch(db);
        b.set(doc(collection(db, 'meters')), { at: nowText(), ms: now().getTime(), no, equipment: eqNames[no] || no, reading: v, by: user.username,
          note: 'From the old app', meter: '', unit: '', atServer: serverTimestamp() });
        await b.commit();
        report.meters++;
      }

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
      // every page this person can open, so the phone keeps a copy for offline use (as getAll in Code.gs)
      const pages = {};
      for (const name of user.access) {
        try {
          if (RECORD_PAGES.indexOf(name) >= 0) pages[name] = await getSheet(user, name);
          else if (CHECK_TYPES.indexOf(name) >= 0) {
            const first = await getChecklist(user, name);
            const units = {};
            units[first.unit] = first;
            for (const u of first.units) if (!units[u]) units[u] = await getChecklist(user, name, u);
            pages[name] = { ok: true, checklist: true, defaultUnit: first.unit, units };
          }
        } catch (err) { pages[name] = { ok: false, error: friendly(err) }; }
      }
      let tasks = [];
      try { tasks = await myTasks(user); } catch (err) {}
      return { ok: true, today: todayIso(now()), user, pages, tasks, pushKey: '' };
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
        return { ok: true, equipment: await equipmentList(all), offline: await offlineMap() };
      }),
      equipmentSave: b => withUser(u => equipmentSave(u, b.item)),
      equipmentStatus: b => withUser(u => equipmentStatus(u, b.row, b.status)),
      spares: b => withUser(async u => {
        if (!canSeeSpares(u)) throw new Error('You do not have access to spare parts');
        const all = !!b.all && canEditSpares(u);
        const spares = await sparesList(all);
        return Object.assign({ ok: true, spares }, await stockBundle(u, spares));
      }),
      spareSave: b => withUser(u => spareSave(u, b.item)),
      spareStatus: b => withUser(u => spareStatus(u, b.kind, b.row, b.status)),
      itemPhotos: b => withUser(u => itemPhotos(u, b.kind, b.key)),
      itemPhotoSave: b => withUser(u => itemPhotoSave(u, b.kind, b.key, b.slot, b.data)),
      importBasics: b => withUser(u => importBasics(u, b.data, b.progress)),
      // phase 2: work orders
      myTasks: () => withUser(async u => ({ ok: true, tasks: await myTasks(u) })),
      taskCreate: b => withUser(u => taskCreate(u, b.task)),
      taskEdit: b => withUser(u => taskEdit(u, b.task)),
      taskUpdate: b => withUser(u => taskUpdate(u, b)),
      taskApprove: b => withUser(u => taskApprove(u, b)),
      taskHistory: b => withUser(u => taskHistory(u, b.id)),
      taskSignature: b => withUser(u => taskSignature(u, b.id)),
      taskTemplates: () => withUser(u => taskTemplates(u)),
      taskTemplateSave: b => withUser(u => taskTemplateSave(u, b.template)),
      uploadPhoto: b => withUser(u => uploadPhoto(u, b)),
      photoGet: b => withUser(u => photoGet(u, b.url)),
      assetsLookup: b => withUser(u => assetsLookup(u, b.q)),
      requestCreate: b => withUser(u => requestCreate(u, b.request)),
      requestList: () => withUser(u => requestList(u)),
      requestDecide: b => withUser(u => requestDecide(u, b)),
      comments: b => withUser(u => commentsList(u, b.id)),
      commentAdd: b => withUser(u => commentAdd(u, b)),
      voiceGet: b => withUser(u => voiceGet(u, b.url)),
      pushInbox: () => withUser(u => pushInbox(u)),
      // phase 3: readings, daily checks, meters, downtime, limits
      getSheet: b => withUser(u => getSheet(u, b.sheet, b.date)),
      saveReading: b => withUser(u => saveReading(u, b.sheet, b.row, b.value, b.date)),
      complete: b => withUser(u => completeTask(u, b.sheet, b.date)),
      pageSave: b => withUser(u => pageSave(u, b.page)),
      getChecklist: b => withUser(u => getChecklist(u, b.type, b.unit)),
      submitCheck: b => withUser(u => submitCheck(u, b.type, b.unit, b.data, b.date)),
      checklistSave: b => withUser(u => checklistSave(u, b.checklist)),
      meterAdd: b => withUser(u => meterAdd(u, b.meter)),
      meterList: b => withUser(u => meterList(u, b.no)),
      causes: () => withUser(u => causesList(u)),
      causesSave: b => withUser(u => causesSave(u, b.causes)),
      downtimeStart: b => withUser(u => downtimeStart(u, b.downtime)),
      downtimeEnd: b => withUser(u => downtimeEnd(u, b.downtime)),
      downtimeList: b => withUser(u => downtimeList(u, b.no)),
      assetCard: b => withUser(u => assetCard(u, b.no)),
      limits: () => withUser(u => limitsList(u)),
      limitSave: b => withUser(u => limitSave(u, b.limit)),
      // phase 4: stock, vendors, purchase orders, procedures, schedule
      partInfo: b => withUser(u => partInfo(u, b.kind, b.no)),
      partUse: b => withUser(u => partUse(u, b.part)),
      partReceive: b => withUser(u => partReceive(u, b.part)),
      partCount: b => withUser(u => partCount(u, b.part)),
      partDetails: b => withUser(u => partDetails(u, b.part)),
      partsLookup: b => withUser(u => partsLookup(u, b.q)),
      taskParts: b => withUser(u => taskParts(u, b.id)),
      vendors: () => withUser(u => vendorsList(u)),
      vendorSave: b => withUser(u => vendorSave(u, b.vendor)),
      procedures: () => withUser(u => procedureList(u)),
      procedureSave: b => withUser(u => procedureSave(u, b.procedure)),
      procedureRun: b => withUser(u => procedureRun(u, b)),
      procedureRuns: b => withUser(u => procedureRuns(u, b)),
      procedureAudit: b => withUser(u => procedureAudit(u, b)),
      poList: () => withUser(u => poList(u)),
      poCreate: b => withUser(u => poCreate(u, b.po)),
      poDecide: b => withUser(u => poDecide(u, b)),
      poOrder: b => withUser(u => poOrder(u, b)),
      poReceive: b => withUser(u => poReceive(u, b)),
      poCancel: b => withUser(u => poCancel(u, b)),
      availability: () => withUser(u => availabilityList(u)),
      availabilitySave: b => withUser(u => availabilitySave(u, b.availability)),
      timeOffAdd: b => withUser(u => timeOffAdd(u, b.timeOff)),
      timeOffDelete: b => withUser(u => timeOffDelete(u, b)),
      estimate: b => withUser(u => estimate(u, b)),
      schedule: b => withUser(u => schedule(u, b)),
      scheduleMove: b => withUser(u => scheduleMove(u, b)),
      /** Many queued changes from a phone in one go; each gets its own answer (as syncOps in Code.gs). */
      sync: b => withUser(async u => {
        if (!Array.isArray(b.ops)) throw new Error('No changes sent');
        const results = [];
        for (const op of b.ops.slice(0, 200)) {
          let r;
          try {
            switch (op && op.action) {
              case 'saveReading': r = await saveReading(u, op.sheet, op.row, op.value, op.date); break;
              case 'complete':    r = await completeTask(u, op.sheet, op.date); break;
              case 'submitCheck': r = await submitCheck(u, op.type, op.unit, op.data, op.date); break;
              case 'taskUpdate':  r = await taskUpdate(u, Object.assign({}, op, { id: op.task })); break;   // op.id is the change id
              default:            r = { ok: false, error: 'Unknown change ' + (op && op.action) };
            }
          } catch (err) { r = { ok: false, error: friendly(err) }; }
          r.id = op && op.id;
          results.push(r);
        }
        return { ok: true, results };
      }),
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
