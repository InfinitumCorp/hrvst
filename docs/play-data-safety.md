# HRVST: Google Play Data safety answers

Matches the code as of 3 Dec 2026. Update this file in the same change as any code that collects or shares more.
Declared in Play Console, Policy, App content, Data safety.

**Account deletion** (Play account-deletion policy): in app, Settings, Your data, *Erase my data*. Public web page: `https://<HRVST host>/account/delete` (served by the HRVST server; set the real host in the listing, none is invented here). The Cumulus ID account itself is closed at the Cumulus ID issuer.
**Privacy policy URL:** `https://<HRVST host>/privacy`.

## Security practices
- Data is encrypted in transit (HTTPS only; the app refuses a non-https server address except localhost for development).
- People can request that data be deleted (see above).
- No app-local passwords. Sign-in is Cumulus ID (Google and Apple are offered inside Cumulus ID).
- Android backup is off (`allowBackup="false"`), so no app data leaves the device through Google backup.

## Data collected
| Data type (Play) | What it is in HRVST | Collected | Shared | Purpose | Optional |
|---|---|---|---|---|---|
| Personal info: User IDs | Cumulus ID account identifier | Yes | No | App functionality, account management | No (needed to sign in) |
| Photos and videos: Photos | Pictures the person captures; metadata is removed on the server | Yes | Only when the person lists a packet for sale: the buyer gets the licensed packet | App functionality | Yes (capturing is the person's choice) |
| Files and docs / other user content | Text observations the person writes; a privacy filter removes contact details before listing | Yes | Only licensed packets, after the person lists them | App functionality | Yes |
| App activity: App interactions | Which features and screens are used, submitted search text (after the privacy filter) and result counts, session starts | Yes | No | Analytics, app functionality | No (always on, 30-day raw retention) |
| App info and performance: Crash logs, Diagnostics | App errors, crashes, load timings | Yes | No | Analytics | No |
| Device or other IDs | Advertising ID, read by Google AdMob | Yes (by AdMob) | Yes (Google AdMob) | Advertising | Yes: personalised ads need consent (UMP) |
| App activity / other: ad interaction | Ad impressions and clicks, by AdMob | Yes (by AdMob) | Yes (Google AdMob) | Advertising | Yes |

## Not collected
Precise or approximate location, contacts, SMS, calendar, microphone, files outside the app, clipboard, keystrokes, passwords, health data, financial card numbers.

## Ads
Google AdMob (TEST ad units until production ids are supplied). The app shows Google's User Messaging Platform consent form before any ad where the law requires it. Declare "Contains ads: Yes".

## Review notes
HRVST's own usage collection is always on with no opt-out. Play's User Data policy expects disclosure and consent for this; see PROGRESS.md, "Store review: consent gate".
