# Holoul Maintenance PWA — project handoff

Maintenance management app for the Holoul e-waste plant (Jeddah). Owner: Muaz, maintenance
supervisor. Plant operates Sunday–Thursday. App language: English + Arabic (RTL). New feature
strings are English-only unless asked otherwise.

## Architecture

- **Frontend**: static PWA served from GitHub Pages (`https://github.com/Buqais2024/holoul-app`).
- **Backend**: one Google Apps Script web app (`Code.gs`), called as `POST` with form-encoded JSON.
- **Database**: Google Sheets (Users, Equipment, Spares, Tasks, reading sheets, auto-created tabs).
- **Offline first**: every write goes through an outbox in `sync.js`; the UI never blocks on network.

### Files (repo root)

| File | What it is |
|---|---|
| `index.html` | Whole app shell: login, public fault form, home, readings, checklists, settings, task modal. Inline CSS + JS. |
| `dash.js` | Dashboard (supervisor/manager view). IIFE, exports `window.HoloulDash`. Sections: overview, tasks, schedule, requests, procedures, pm, equipment, spares, purchasing, reports, costs, team, monthly. |
| `sync.js` | Offline outbox, `HS.post` / `HS.api` / `HS.kv` / `HS.state`. Loaded by both page and service worker. |
| `sw.js` | Service worker. `CACHE` constant carries the app version. |
| `qr.js` | QR generation/scanning for equipment and spare labels. |
| `Code.gs` | Apps Script backend. `version` field in the ping response is the backend version (now 20). |
| `manifest.json`, `icon*.png`, `icon.svg` | PWA assets. |

## Standing rules (do not break these)

1. **Never** `git commit`, `git push`, merge to `main`, or deploy the Apps Script without Muaz's
   explicit approval, each time.
2. Test on copies, never on the live Sheet or live deployment.
3. Backend and frontend ship **together** — a frontend that calls a route the deployed backend
   lacks is a broken app.
4. Bump the version in **both** places when shipping: `CACHE` in `sw.js` and every `?v=N`
   query string in `index.html` and `sw.js`. Current: **v28** (live on main), backend **20**.

## Deploy procedure (Muaz does this, after approving)

**Backend**: open the Apps Script project → select all in `Code.gs` → paste the new file →
Save → `Deploy` → `Manage deployments` → pencil (edit) → Version: `New version` → `Deploy`.
The web app URL must stay the same.

**Frontend**: push to `main`; GitHub Pages publishes it. Users get it after the service worker
picks up the new `CACHE` name (one reload, sometimes two).

## Test harness

Lives in `test/`. It
runs the **real** `Code.gs` inside a Node `vm` with a mock of the Apps
Script globals, so backend tests exercise production code.

- `gas_mock.js` — mock SpreadsheetApp / PropertiesService / CacheService / MailApp / Utilities.
  Mock clock starts **Sunday 2026-11-29 12:00 Asia/Riyadh**. `rt.advance` / `rt.setNow` move it.
- `world.js` — seed data (users `sup/1111`, `tech1/2222`, `tech2/2223`, equipment, spares, tasks).
- `server.js` — serves the app on `http://127.0.0.1:8788` and proxies `/api` to the mocked backend.
  Control routes: `/ctl/reset`, `/ctl/call`, `/ctl/tasks`, `/ctl/advance`, `/ctl/cycle`, `/ctl/mails`.
- `bt_common.py` — Playwright helpers (`newpage`, `login`, `ctl`, `BASE`).
- `mut7.py`, `mut8.py` — mutation testing: patch `Code.gs`, re-run suites, expect failures.

### Commands

```bash
# start / restart the test server after any code change
cd test && pkill -f "node server.js"; (nohup node server.js > /tmp/server.log 2>&1 &)

# backend suites (213 checks)
for f in backend pm assets parts reports requests plan r8; do node $f.test.js; done

# browser suites (277 checks) — needs playwright for python
for f in bt_suite bt_pm bt_assets bt_parts bt_reports bt_field bt_plan bt_r8 bt_r9; do python3 $f.py; done
```

### Gotchas

- The mock server clock (2026-11-29) is not the browser clock. When a test depends on dates use
  `pg.clock.set_fixed_time('2026-11-29T09:00:00Z')`, or pass dates explicitly to the API.
- Tokens expire when the mock clock advances — log in again after `/ctl/advance`.
- Headless Chromium **has** `SpeechRecognition`; delete it in an init script to test its absence.
- Async saves/messages: wait with `wait_for_function`, not `wait_for_timeout`.
- Server-computed periods (cost report `period`) are intentional — the client clock is untrusted.

## State of the work (as of this handoff)

Branch `release-17-tasks`, **everything uncommitted**. Built and fully tested, not deployed:

- **Releases 1–6**: readings, checklists, offline sync, tasks, roles/permissions, equipment and
  spare-part editing with photos, QR labels, dashboard, PM calendar, reports, repeating tasks.
- **Release 7**: procedures (checklists/audits with steps), purchase orders, team scheduling.
- **Release 8**: cost per machine (labor + parts + downtime, supervisor-only), settings sheet
  (labor rate, downtime rate, public form switch), public fault-report form reachable by QR with
  rate limits and honeypot, odd-reading alerts, voice dictation for notes.
- **v25 home redesign**: reading modules collapsed into one "Readings & checks" picker tile;
  "Your access" lists every feature the user's rights allow; per-user show/hide ("Show / hide"
  sheet, stored in `localStorage` as `holoul_hidden:<username>`); profile icon in the header
  opening a speech-bubble popover (name, role, ID, equipment, date, open/late work orders, last
  update, sync state); "New work order" only on Overview/Tasks/Schedule; Refresh is now an icon.

Preview artifact (test data, runs `Code.gs` in-page via `preview/mockgas.js`):
https://claude.ai/artifact/5tHdFYaFgkm7KkkmoB3BuQ

### Open items

- Ticked but unbuilt: **in-app chat** (feature 55). Comments on tasks/requests cover most of it.
- Decide whether to commit R7 + R8 + v25 to `release-17-tasks` and deploy.

## Firebase version (in progress, `firebase/`)

Muaz decided (2026-11-28) to move to Firebase on the **free Spark plan** (no Cloud Functions, no Storage), moving
only the basics (users, equipment, spare parts); old tasks and readings stay in Sheets. The live app is untouched.
Plan, phases and data model: `firebase/PLAN.md`. Phase 1 (sign-in, employees, equipment, spares, photos,
export/import), phase 2 (work orders, requests, comments, templates, in-app inbox), phase 3 (reading pages,
daily checks, meters, downtime, reading limits), phase 4 (stock movements, vendors, purchase orders, procedures,
shifts / time off / schedule), phase 5 (repeating tasks, the daily run, PM calendar / compliance, dashboard,
reports with CSV, settings, cost per machine) and phase 6 (public fault form, the screens wired to Firebase) are
built and tested. The real project exists (2026-11-28): **Maintain Holoul**, `maintain-holoul-12bd1`, Spark plan,
Firestore in Dammam (`me-central2`, delete protection on), email/password sign-in on, rules + index published, web
app registered; its config is in `firebase/config.js` (alias `prod` in `.firebaserc`; tests stay on `demo-holoul`).
The app switches to Firebase for users only when this reaches `main` (Muaz's approval). First-time setup on the live
project is still open: only Muaz should do it. Rollback = `config.js` back to `null`. Steps: `firebase/CUTOVER.md`
(Arabic, for Muaz). Publishing rules: Firebase MCP `firebase_deploy` with `only: firestore` from `firebase/`.

- `firebase/config.js` — `null` = Apps Script; the project's `firebaseConfig` = Firebase. Loaded by page and service worker.
- `firebase/fbload.js` — module: loads the SDK from gstatic, builds fbapi, adds setup card / import / media viewer.
- `sync.js` `post()` routes to fbapi when the config is set (see "Phase 6" in PLAN.md).

- `firebase/fbapi.js` — the backend running in the browser; same action names and answers as `Code.gs`.
- `firebase/firestore.rules` — the security boundary (no server). Every new action needs its rules + raw-write tests.
- `firebase/export.gs` — read-only exporter, added as a second file to the Apps Script project at cutover.
- Tests: `cd firebase/test && npm install && npm test` (Firestore + Auth emulators, project `demo-holoul`).
  Suites: `api.test.mjs` (phase 1), `tasks.test.mjs` (phase 2), `readings.test.mjs` (phase 3), `stock.test.mjs`
  (phase 4), `pm.test.mjs` (phase 5; moves the app clock with `device({ now })`), `public.test.mjs` (phase 6).
  `npm run test:browser`: `browser.test.mjs` (the real pages in Chromium on Firebase, SDK served from node_modules)
  and `browser.gas.test.mjs` (config `null`: still Apps Script, via `test/server.js`). Shared plumbing in
  `helpers.mjs`. Rule mutants should each fail a suite. Never edit `firestore.rules` to make a mutant: write it to
  `mutant.rules` with a `mutant.json` config pointing at it (both git-ignored), so a killed run leaves the real rules intact.

## MaintainX-style redesign (2026-11-29, v27, Firebase only, live: rules published, on main as 59eb883)

Muaz asked to follow MaintainX's page layout and sections, **keeping the app's own colours**. New things work only in the
Firebase version (`FB()` in `dash.js` hides them when `config.js` is `null`; Code.gs has no routes for them).
- Sidebar in groups WORK / OPTIMIZE / MANAGE, groups fold, the whole menu folds to icons (`localStorage`).
- Work orders: filter chips + My Filters (per device), views Board (with On hold) / List (detail beside the list) / Table
  (chosen columns) / Workload; fields work type, start date, estimated time, vendors, other costs; On hold with a reason
  (`taskHold`), Copy, Export PDF. Custom categories must exist on the Categories page.
- Assets: criticality, type, manufacturer, model, serial, parent (sub-assets), location, team, vendors, description.
- New pages: Messages (`chats/`), Automations, Locations (tree), Categories, Vendors (contacts); Teams tab under Teams / Users;
  notifications bell (`alerts`, `prefs/`); report chart Created vs Completed, by work type, recent activity.
- Tests: `firebase/test/mx.test.mjs` (emulator) and `browser.mx.test.mjs` (screens).
- **The rules must be published before this frontend reaches `main`** (the new rules still accept the old app).

## Create an account (v28, Firebase only)

"New here? Create an account" under the sign-in form (`signupCard` in `fbload.js`). The person picks name, username, PIN,
job, mobile, note; `signupRequest` makes their own `<username>@g1` sign-in account and writes `signups/<username>`
(Pending). They cannot sign in until a supervisor approves it under Teams / Users → Account requests (`signupDecide`:
job + rights; creates `users/` and `logins/`), or declines it with a reason they see at sign-in. On by default; switch in
Settings (`public/signup`). Tests: `signup.test.mjs`, last test in `browser.mx.test.mjs`. Rules first, then `main`.

## Conventions

- No build step, no framework, no npm dependencies in the app itself. Plain HTML/CSS/JS.
- Every new backend route goes through `withUser` (signed token) unless it is deliberately public.
- `locked()` wraps writes that must not interleave.
- Strings go through `t()` / the `I18N` tables; add English and Arabic keys together for existing
  features, English-only for new ones.
