# Holoul on Firebase — migration plan

Decisions (Muaz, 2026-11-28): **Spark plan only** (free, no Cloud Functions, no Cloud Storage),
**move the basics** (users, equipment, spare parts). Old tasks / readings stay in Google Sheets as an archive.

## Approach

The UI (`index.html`, `dash.js`) talks to the backend through one door: `HS.api(action, body)` in `sync.js`.
We keep the UI and every action name and answer shape, and replace what is behind the door:

```
today:     UI → sync.js → POST Apps Script (Code.gs) → Google Sheets
firebase:  UI → sync.js → fbapi.js (in the browser)  → Firestore   (rules in firestore.rules enforce who may do what)
```

With no server, business logic runs in the browser and **`firestore.rules` is the security boundary**:
every rule that protects data in `Code.gs` (`withUser`, `isManager`, permission flags) must exist in the rules too.

## Accounts (username + PIN on Firebase Auth)

- Email/password accounts. Email = `<username>@g<gen>.holoul.app` (never receives mail). Password = `holoul-<PIN>`
  (Firebase needs 6+ characters; PINs stay 4–8 digits for the user).
- `users/<username>` holds name, role, permissions, `active`, and `uid` of the account that is valid now.
  The rules accept a request only when the signed-in account's uid matches and `active == true`.
- The client cannot change another person's password on Spark, so **"reset PIN" creates a fresh account**
  (`gen + 1`) and points `users/<username>.uid` at it; the old account no longer matches and is useless.
  `logins/<username>` (readable one at a time, never listable) tells the sign-in screen the current `gen`.
- Accounts are created from the supervisor's phone through a second Firebase app instance, so the supervisor
  stays signed in.
- First start: the sign-in screen offers "first-time setup" while `meta/setup` does not exist; the person who
  completes it becomes Supervisor and the door closes.

## What Spark cannot do, and the replacement

| Today (Apps Script) | On Spark |
|---|---|
| Photos in Drive | Photos shrunk in the browser and stored as Firestore documents (`photos/`), under 1 MB each |
| Daily 06:00 trigger (repeats, PM, low stock, reminders) | Runs when a supervisor / manager opens the app; a `meta/cycle` document makes sure it runs once a day |
| Weekly report e-mails | Report downloaded as CSV / printed from the app (optional: keep a tiny Apps Script that only e-mails) |
| Web Push notifications | In-app alerts while the app is open (live Firestore listener); real push needs a server |
| Server clock for costs / periods | `serverTimestamp()` on writes and `request.time` in rules |
| Rate limits on the public fault form | Rules: write-only collection, size limits, honeypot; weaker than today |

## Phases

1. **Foundation** — config, rules, sign-in, employees, equipment, spare parts, photos, data export/import. ← *done*
2. **Work orders** — tasks (create/edit/start/done/approve), history, comments, templates, work requests. ← *done*
3. **Readings & checks** — reading pages (one document per page per day), daily checklists, limits & alerts,
   meters, downtime. ← *done*
4. **Stock & purchasing** — part movements, vendors, purchase orders, procedures, team schedule / time off. ← *done*
5. **PM, dashboard & reports** — repeating tasks and automation cycle, PM calendar / compliance, dashboard,
   reports and cost per machine (CSV download). ← *done*
6. **Public fault form, wiring and cutover** — switch in `sync.js`, Firebase Hosting or GitHub Pages, import live data,
   retire Apps Script. ← *built and tested; the cutover itself is in `CUTOVER.md` (needs the real project)*

Each phase ships with its tests (Firestore + Auth emulators, `firebase/test`).

## Collections (phase 1)

| Path | Fields |
|---|---|
| `users/{username}` | id, name, username, role, equipment, active, perms{tasks,equipment,spares}, uid, gen, updated, updatedBy |
| `logins/{username}` | gen |
| `meta/setup` | by, at |
| `meta/counters` | user (last U-number) |
| `equipment/{id}` | name, no, line, loc, cat, status (Active/Deleted), auto, seq, updated, updatedBy |
| `spares/{id}` | kind (electrical/mechanical), no, brand, desc, qty / name, required, available, used, machine, status, seq, … |
| `photos/{kind}__{key}__{slot}` | kind (equipment/spare), key, slot, data (data: URL), thumb, updated, updatedBy |

## Collections (phase 2)

| Path | Fields |
|---|---|
| `tasks/{T-0001}` | the same fields as `taskOut` in Code.gs, plus updatedAt (server time), updatedBy, mentioned[] |
| `tasks/{id}/history/{auto}` | at, ms (order), action, by, note — managers read |
| `tasks/{id}/comments/{auto}` | at, by, name, text, mentions[], audio (`fbvoice:<id>`) |
| `signatures/{taskId}` | data (PNG), name, by, at — kept apart so task lists stay small |
| `uploads/{id}` | photos taken in the app; referenced as `fbphoto:<id>`; create-only |
| `voice/{id}` | voice notes (max ~700 KB); create-only |
| `requests/{R-0001}` | as `requestOut` in Code.gs, plus createdAt |
| `templates/{TP-001}` | as `templateOut`, plus active, createdBy |
| `counters/{tasks,requests,templates}` | n — the rules only let it go up by one |
| `inbox/{username}/items/{auto}` | in-app messages instead of phone pushes; only the owner reads them |

Who sees a work order: managers, the assignee, the creator, anyone @mentioned in its comments (the rules check this
for every read, so a technician's phone can only query `where assignee == me`). The assignee may only move it
Open → In progress → Done (with the note / photo / signature it needs; approval becomes Pending) and touch up a
finished job; title, assignee, flags and approval are the supervisor's.

## Notes for phase 6 (wiring the screens)

- Photos and voice notes are no longer `https://` links: `fbphoto:<id>` / `fbvoice:<id>`. The screens that test
  `/^https?:/` (dash.js work-order detail, index.html task sheet) must show them through `photoGet` / `voiceGet`.
- Creating anything numbered (task, request, template) needs a connection, as it does today. Start / Done are plain
  writes: offline, Firestore shows the change at once and sends it later, but the call only answers when the server
  has it — so the outbox in sync.js must treat a pending Firestore write as "queued", not as a timeout.
- `offWarning` (person not working on the due day) comes back with the schedule in phase 4.

## Collections (phase 3)

| Path | Fields |
|---|---|
| `pages/{Amp Rec,Vibration Rec,Thermo Rec}` | layout, refHeader, rows[] (the rows of the old sheet; each keeps its number), rowIds[] — supervisor writes |
| `readings/{page}__{yyyy-MM-dd}` | values { "<row>": "reading" }, by[] — each reading is a one-field merge (offline, two people per day) |
| `readingLogs/{page}__{day}__{username}` | "Complete task": filled, total, at |
| `checklists/{Bobcat,Forklift}` | items[] (section, item, input, weekly, photo), units[] — supervisor writes |
| `checks/{type}__{unit}__{day}` | one daily check: values, answers, status, faults, faultTask — the operator of that equipment |
| `meters/{auto}` | at, no, reading, meter, unit, note — people with the equipment right |
| `settings/causes` | list[] of failure causes (a starter list until the supervisor saves one) |
| `downtime/{D0001}` | as `downtimeOut`, plus key and via (the work order that gave a technician the right) |
| `offline/{asset}` | marker while an asset is offline; create-only, so an asset is never offline twice |
| `limits/{LM-001}` | page, row, label, min, max, assignee, priority, active, openTask |

- Readings may be written up to 7 days back (rules: `recentDay`), as `MAX_BACK_DAYS` in Code.gs. Only an import
  writes older days.
- A failed daily check and a reading outside its limit make a numbered work order, which needs a connection. Offline,
  the check or reading is still saved and no work order is made; the supervisor's daily run (phase 5) must sweep
  `checks` with faults and no `faultTask`, and readings over a limit with no open work order.
- The import also brings the reading layouts with their last 10 days (for the "odd reading" hints), the checklists,
  limits (renumbered), failure causes and each asset's latest running hours. Production needs the composite index in
  `firestore.indexes.json` (readings: page ↑, iso ↓).

## Collections (phase 4)

| Path | Fields |
|---|---|
| `spares/{id}` (+ `lastMove`) | the quantity still lives on the part (qty / available, used) |
| `partMoves/{auto}` | at, key, type (Used / Returned / Received / Count), qty (signed), balance, order, orderAssignee, orderCreator, cost, by, spareId |
| `partStock/{e_<no>, m_<no>}` | cost, vendorId, min, bin, alerted — parts people only (prices stay hidden from technicians) |
| `vendors/{V001}` | name, phone, email, notes, active |
| `purchaseOrders/{PO-0001}` | as `poOut` in Code.gs; the rules allow only the next step of Requested → Approved → Ordered → (Partly) received, or Cancelled |
| `procedures/{P-001}` | name, category, steps[], failAssignee, active |
| `procedureRuns/{RN-0001}` | as `runOut`, plus answers |
| `taskRuns/{taskId}` | run, by — create-only; a work order with a procedure cannot be Done without it (rules) |
| `availability/{username}` | workDays[], hours |
| `timeOff/{O-001}` | username, from, to, type, note |

- A stock movement is one transaction: the part's new quantity plus the movement record. A technician without the
  stock right may only Use / Return on their own open work order; the rules check that the quantity changed by exactly
  the movement, never below zero, and that "available" (what was received) does not drop. Their movements carry no
  price: the price is filled in from `partStock` when someone with the right reads the work order.
- Parts on a work order are found through `orderAssignee` / `orderCreator` on the movement, so a technician's phone can
  ask only for the movements it may read.
- Job time estimates for someone with the tasks right (not a manager) use only the work orders they made.

## Collections (phase 5)

| Path | Fields |
|---|---|
| `taskRules/{R-0001}` | a repeating task: title, …, repeat (Period / Hours), period or hours, assignees[], dueDays, active, started, hoursAtStart, openTasks[] |
| `autoLog/{asset reading}` | progress of the reading schedule set on a piece of equipment ("Automation task") |
| `meta/cycle` | day, by, at — the daily run happened today |
| `settings/app` | laborRate, downtimeRate, publicForm |

- **The daily run** (`dailyCycle`, action `cycle`): Spark has no scheduler, so the first supervisor / manager to open
  the dashboard each day runs it (a transaction on `meta/cycle` makes it once a day; the `cycle` action runs it again
  by hand). It makes due repeats and reading schedules, sends due / late reminders (once a day per job), catches up
  fault work orders for daily checks saved offline and limit work orders for readings saved offline, and announces
  low stock. If nobody with a manager role opens the app on a day, that day's jobs happen the next time one does.
- Work orders it makes are created by that manager's account and shown as "Automation".
- **Reports**: the same figures as Code.gs, with `csv: true` for a download. E-mail actions answer that e-mail is not
  available in this version (Spark has no server to send mail).
- Equipment history for someone with the equipment right who is not a manager lists only the work orders they made
  (the rules do not let them read the others).

## Phase 6: how the screens use Firebase

- `firebase/config.js` decides the backend: `null` = Apps Script (today, the live app is unchanged), or the
  `firebaseConfig` of the project. It is loaded by the page and the service worker.
- `firebase/fbload.js` (a module) loads the Firebase SDK 11.10.0 from gstatic (cached by the service worker for offline
  use), builds `fbapi.js` with a persistent local cache, and resolves `window.HoloulFBReady`. It also adds: the
  first-time setup card under the sign-in form, "Import from the old app" in Settings (supervisors), a viewer for
  `fbphoto:` / `fbvoice:` links, and signs out of Firebase when the app signs out.
- `sync.js` `post()` calls `fbapi.js` instead of Apps Script when the config is set. Offline, or no answer in time, is
  a network error as before, so the outbox keeps the change; every change is safe to send twice. The service worker
  does not upload in the Firebase version (it cannot load the SDK); the open page does.
- `index.html` / `dash.js`: only the link checks changed (`/^(https?|fbphoto):/`), plus the script tags. Version v26.
- **Public fault form**: `publicAssets/{no}` (number, name, line; one at a time, never listed), `public/form` (on/off
  for the form to read), `publicRate/h<hour>` and `h<hour>_<machine>` (hourly counters the rules check: 20 in all,
  4 per machine; the hour is checked against the server clock). A visitor needs no account. No per-phone limit and no
  instant message to managers (a visitor may not write to anyone's inbox): managers see the pending count.
- Push actions answer that phone notifications are not available; the app hides the switch (no push key).

## Collections (phase 6)

| Path | Fields |
|---|---|
| `public/form` | on — readable by anyone |
| `publicAssets/{no}` | no, name, line — one at a time while the form is on |
| `publicRate/{h<hour>[_<machine>]}` | n, hour |
| `requests/{R-0001}` (+ `assetKey`, `hour`) | a report from the open form: by "(public)", never Urgent |
