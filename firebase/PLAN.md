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

1. **Foundation** — config, rules, sign-in, employees, equipment, spare parts, photos, data export/import. ← *done in this branch*
2. **Work orders** — tasks (create/edit/start/done/approve), history, comments, templates, work requests.
3. **Readings & checks** — readings (new structure, one document per reading), daily checklists, limits & alerts,
   meters, downtime.
4. **Stock & purchasing** — part movements, vendors, purchase orders, procedures, team schedule / time off.
5. **PM, dashboard & reports** — repeating tasks and automation cycle, PM calendar / compliance, dashboard,
   reports and cost per machine (CSV download).
6. **Public fault form, wiring and cutover** — switch in `sync.js`, Firebase Hosting or GitHub Pages, import live data,
   retire Apps Script.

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
