# HRVST release notes

## MIL edition (13 Dec 2026)

Soldier field observations, off unless `HRVST_EDITION=mil`. Reports stay in their own file until released, then feed ARGUS (JSON, JSONL, CSV) and ODIN, plus Cursor-on-Target events. Callsigns do not leave on the feed. Reports are never sold, and the edition does not task military systems. The commercial marketplace and usage collection are unchanged when the edition is unset. Billing is off on the MIL edition. Tests: `test/mil.test.ts`. See `docs/mil.md`.

## 0.2.0 (release candidate, 3 Dec 2026)

Branch `feat/hrvst-8h-claude-build`. Not yet merged to `main`; William does merges and deploys.

### Added in the 5 Dec build round (quota headroom state)

- **Quota state per app.** Each row of `GET /v1/harvest/quota` now carries `state`: `ok` below 80 percent of the daily limit, `warn` from 80, `full` at 100 (new events are refused past it). Counts only. Tests: `test/usage-quota-status.test.ts` (3 cases now).

### Verification pass, 5 Dec build round (no feature change)

- **Checks.** Typecheck, lint and 483 of 483 tests pass. The Android debug build, unit tests and a launch on a connected device pass with no crash in logcat. Tests: unchanged.

### Added in the 5 Dec build round (event schema lookup)

- **One event's schema.** `GET /v1/usage/catalog?event=search.submit` (or `:v1`) returns that single catalog entry, so a product can check its own event without the whole catalog. An unknown event or version is `404`. Tests: `test/catalog-lookup.test.ts` (2 cases).

### Added in the 5 Dec build round (dashboard CSV)

- **Usage dashboard as a spreadsheet.** `GET /v1/harvest/dashboard.csv?days=` (service only) gives one row per app: events, previous window, change, active days, average, last active day and anomaly count. Counts only. Tests: `test/harvest-dashboard-csv.test.ts` (2 cases).

### Added in the 5 Dec build round (daily quota status)

- **Today's quota use per app.** `GET /v1/harvest/quota` (service only) lists each app's accepted events today against the daily limit, with the percent used. Counts only. Tests: `test/usage-quota-status.test.ts` (2 cases).

### Added in the 5 Dec build round (usage events CSV)

- **One app's usage as CSV.** `GET /v1/usage/export.csv?app=` gives the person's kept events for that app as a spreadsheet, one row per event. Same scope as the JSON export; formula-looking cells are escaped. Tests: `test/usage-export-csv.test.ts` (4 cases).

### Added in the 5 Dec build round (daily CSV)

- **Daily rollups as CSV.** `GET /v1/harvest/daily.csv?app=&days=` gives the same days as `daily` in a spreadsheet: day, people, events, sessions, suppressed. Counts only; service token only. Tests: `test/harvest-daily-csv.test.ts` (2 cases).

### Added in the 5 Dec build round (per-app usage export)

- **Per-app usage export.** `GET /v1/usage/export?app=` lets a signed-in person download one product's usage on its own: the consent for that app and every event kept for it, as an attachment. Other apps are not included. Tests: `test/usage-export.test.ts` (3 cases).

### Added in the 5 Dec build round (usage dashboard)

- **Usage dashboard by app.** `GET /v1/harvest/dashboard?days=` (service only, 1 to 180, default 30) lists every app side by side: events this window and the window before, percent change, active days, average per day, last active day and anomaly count. Built from daily rollups only, so no row names a person. Covered by `test/harvest-dashboard.test.ts` (4 cases).

### Added in the 5 Dec build round (batch dry run and quota)

- **Batch dry run for products.** `POST /v1/usage/validate` (signed-in person, body `{ app, events }`) says what a batch would keep and why, using the same name, schema and privacy rules as a real send. Nothing is stored, no daily quota is used and no event id is remembered. Each event reports `ok`, its `reason` if refused, or the properties the privacy lint would remove. Covered by `test/usage-validate.test.ts` (4 cases).

- **Per-app daily quota.** `UsageLedger` caps the events one product (app id) may store per UTC day, across all people (`USAGE_APP_DAILY_EVENTS`, default 500,000). Events past the cap in a batch are dropped and counted under `rejected.app_quota`, so one runaway collector cannot fill the store or crowd out other apps. Counters are memory only, reset at the UTC day change, and track at most 500 apps. Covered by `test/usage-quota.test.ts` (3 cases).

### Added in the 4 Dec build round

- **Usage anomaly detection.** `GET /v1/harvest/anomalies?app=&days=` (service only) flags days that break the recent 14-day baseline for an app: a whole-app spike or drop in events, and a spike in one event name. A day needs at least 7 baseline days, 3 standard deviations, and 50 events, so noise is not reported. It reads the daily rollups only, so nothing names a person. Covered by `test/harvest-anomaly.test.ts` (6 cases).

- **Usage privacy lint.** `lintProps` in `src/usage.ts` keeps the same property rules as before and reports every dropped property with a reason (bad key, identity key, over limit, too precise, too long, digits, private data, empty, not scalar, too many). `cleanProps` uses the same rules. Covered by `test/usage-prop-lint.test.ts`.

### What HRVST does

- **Silo**: capture, refine (opt-in for restricted places), keep, list, delete, and report a fault to Architect.
- **Market**: listed packets with place, category, tags, severity, quality and price. Filters and paging.
- **Missions**: buyers post rewarded requests held in escrow; people claim, submit, and get paid on accept. Deadlines, reject and cancel rules.
- **Purchases and Credits**: licences with proof; Harvest Credit balance and ledger.
- **Plans**: HRVST Free, Pro Contributor, and Buyer Access. Billing runs through Infinitum's revenue Worker; HRVST holds no Stripe key. `HRVST_BILLING=off` hides billing.
- **Your data**: export and erase, in the web app under Credits.
- **Usage collection**: first-party product usage for HRVST itself, app id `hrvst`, through the official collector. See the disclosure note below.

### Sign-in and accounts

- Sign-in is **Cumulus ID only** (PKCE). No app-local password or PIN.
- Google and Apple are named on the sign-in screen only when the issuer's `GET /api/auth/providers` offers them.
- Amazon Cognito is removed from shipped code, settings and docs. A test fails if it returns.
- In-app account deletion is available from the web app.

### Ads (Android and iOS shells)

- Google AdMob with **Google TEST ad unit ids** in `mobile/admob.json`. They are marked `"test": true` and must be replaced with HRVST's production ids before release. `npm run admob -- check` keeps the manifest, Info.plist and `src/app/ads.js` in step.
- Google's UMP consent form runs before any ad where the law requires it. No ad is requested if consent says ads may not be requested.

### Android and iOS

- Capacitor shell in `mobile/`, loading the HRVST web app from the server.
- Declared permissions: `RECORD_AUDIO` and `ACCESS_COARSE_LOCATION` (Android); microphone, location-when-in-use and camera purpose strings (iOS). Nothing else.
- `targetSdkVersion` comes from `mobile/android/variables.gradle`.
- iOS `PrivacyInfo.xcprivacy` is present; Play data-safety draft is in `docs/play-data-safety.md`.

### Known limits in this release

- The Cumulus ID issuer at `id.cumuluscloud.app` runs an older build that still lists Amazon Cognito and has no Apple provider. It needs a redeploy before Apple sign-in works in production.
- HRVST's always-on usage collection has no opt-in. App Store 5.1.1/5.1.2 and Google Play's User Data policy require disclosure and consent for it. This is a decision pending from William; see `PROGRESS.md`, Ship checklist.
- Production AdMob ids, Apple and Google Play credentials, the public HRVST host and the signing keystore are not in the repo and are not invented here.
- Android release bundle builds but is **unsigned**; no keystore is committed.

### Checks

- `npm run typecheck`, `npm run lint`, `npm test`: see `PROGRESS.md` for the latest counts.
- Android: `assembleDebug`, `testDebugUnitTest`, `bundleRelease` run per `PROGRESS.md`.

- Usage collector: failed sends and consent requests now back off (30 s, doubling to 15 min, with jitter), and a scheduled retry can arm the next one. Tests: `test/collector-backoff.test.ts`.
