# [HRVST]

Personal data exchange. A capture is refined, privacy-filtered, and packaged. The owner keeps it in the silo or lists it. Buyers pay in Harvest Credits. Contributors receive 85 percent. The platform keeps 15. A restricted place (`private_residence`, `school`, `hospital`, `military`, `home_interior`) stays on the device unless the owner opts in to a private packet. That observation is never sold. Opt-in to refine is `POST /v1/captures/:id/refine` with `{ "optedIn": true }`. Without that flag it is excluded. Raw contact details are still stripped. Usage collection into Infinitum user files is separate and always on; see Usage collection.

## Anchor buyer

**Premise** ([premise.com](https://premise.com)) is the data buyer to approach. They already pay people for retail-shelf audits and public-place inspections. Status: prospective. There is no contract, no Harvest Credit balance, and no licence until a person signs one. A mission from Premise may ask only for `retail`, `street`, `public_building`, or `field`.

A kept or listed packet can emit a `fault` signal for :\ARCHITECT\. The signal is a service request. Architect still stops before any irreversible step. The standalone bridge is `examples/architect-signal.ts`. `deliverPending` posts each undelivered fault to `POST /v1/signals/hrvst` on the Architect server, then marks it delivered in HRVST so it is never sent twice. Signalling a packet again while its fault is still waiting returns that same signal, so a double tap does not open two service requests.

## API

`HRVST_API_TOKEN` is required whenever the process is reachable by anyone else. Services send it as `Authorization: Bearer`. People sign in with Cumulus ID in a product and send their Cumulus ID token instead; HRVST checks it at `CID_ISSUER` (default `https://id.cumuluscloud.app`, can be a mirror that loads in Russia) and lets them act only as their own CID.

| Method | Path | |
|---|---|---|
| GET | `/healthz` | liveness |
| GET | `/v1/board` | captures, packets, missions, grants, ledger, signals |
| POST | `/v1/captures` | `{ owner, note, placeLabel, placeClass }`, optionally `category`, `tags` (up to 5) and `severity` (1 to 5); see Structured captures. Opt-in `area: { lat, lon }`, snapped to about 1 km; see Approximate area |
| POST | `/v1/captures/:id/refine` | filter, or exclude a restricted place unless `{ "optedIn": true }`; refining again returns the packet already made, never a second one |
| POST | `/v1/packets/:id/decide` | `{ action: keep|list|delete, priceCredits? }` |
| GET | `/v1/market` | listed packets: place, category, tags, severity, quality, uses, price; no owner, no observation. Filters: `q` (place text), `minQuality` (0 to 1), `maxPrice`, `use`, `category`, `tag`, `minSeverity` (1 to 5), `near=lat,lon` with `within` km; `sort` = `newest`, `cheapest`, `quality` or `urgent`. For one page of results add `limit` (1 to 500) and `offset`; the `x-total-count` header then says how many match |
| POST | `/v1/packets/:id/license` | `{ licensee }` |
| GET | `/v1/grants/:id` | the licensee collects the observation and its proof, with `check`: `verified`, `linked` or `broken`; the contributor stays anonymous |
| GET | `/v1/proof` | walk the proof chain: `{ ok, packets, sealed, tip, brokenAt?, reason? }` |
| GET | `/v1/books` | service only: do the money books hold? `{ ok, accounts, credits, escrow, held, problems }`: every balance must match its credit lines, and escrow the rewards still to be decided. The server also warns at startup if they do not |
| POST | `/v1/packets/:id/signal` | queue an Architect fault |
| POST | `/v1/missions` | buyer posts a rewarded request; the reward is held in escrow; restricted places are refused; with `clientRef` (8 to 64 letters, digits, `-` or `_`) the same buyer sending it again gets what was posted (`200`), nothing escrowed twice |
| POST | `/v1/missions/:id/claim` | `{ owner }`; one person holds at most 10 claimed (not yet submitted) missions at a time, the 11th is `409` |
| POST | `/v1/missions/:id/submit` | `{ packetId }` |
| GET | `/v1/missions/:id/submission` | the buyer previews a submission before paying: place, quality, uses, age; the observation comes with the licence that accepting creates |
| POST | `/v1/missions/:id/accept` | pays the claimer from escrow; a packet the buyer already holds (e.g. sent again to the next round) is `409`, nothing charged, and the buyer rejects it to reopen the mission |
| POST | `/v1/missions/:id/cancel` | buyer withdraws an open mission, or one claimed over 7 days ago with no submission; the reward comes back |
| POST | `/v1/missions/:id/release` | claimer gives the mission back; they can claim that same mission again after 10 minutes (`429` before) |
| POST | `/v1/missions/:id/reject` | buyer turns a submission down; the mission reopens, the reward stays held, and that packet cannot be sent again |
| GET | `/v1/signals` | service only: the Architect faults; `?pending=1` for only those not yet handed over |
| POST | `/v1/signals/:id/delivered` | service only: the Architect bridge marks a fault handed over, `{ architectScoreId? }` |
| GET | `/v1/stats` | service only: uptime, requests by status class, rate-limited count, save timings, board counts and whether the credits add up; no account ids |
| POST | `/v1/credits` | service only: issue Harvest Credits after payment, `{ account, credits, reason, ref? }`; with `ref` (the payment's reference, letters, digits, `.` `_` `:` `-`, up to 120) a repeat for the same account is not credited again and answers `duplicate: true` |
| GET | `/v1/me/statement.csv` | your credit statement as a spreadsheet: every earning, purchase, hold and refund with the balance after it; `from` and `to` (`YYYY-MM-DD`, UTC, both included) narrow the dates. A service adds `?owner=` |
| GET | `/v1/firm` | the FIRM Suite links (FIRM Wallet, Firmament Network) and settlement status; for a person (or a service with `?owner=`), their Harvest Credits awaiting settlement |
| GET | `/v1/account/plan` | person only: the plan card, with the HRVST plans, the current plan, and a note after a return from Checkout (`?billing=success|cancelled`) |
| POST | `/v1/account/plan/checkout` | person only: `{ planId, returnUrl, orgName? }` (an empty `returnUrl` uses `HRVST_RETURN_URL`; `orgName` is text up to 120 characters) returns `{ status: "checkout", url }` for Stripe Checkout |
| POST | `/v1/account/plan/portal` | person only: `{ returnUrl }` returns `{ url }` for the Stripe customer portal (Manage billing) |
| GET | `/v1/firm` | the FIRM Suite card (FIRM, FIRM Wallet, Firmament Network, $HRVST; settlement `coming_soon`); with `?owner=`, that account's Harvest Credits |
| POST | `/v1/conjure` | `@conjure` forecast for the signed-in person (`{ text, context?, source? }`); `GET /v1/conjure/<ticket>` reads it. Off until `CONJURE_URL` and `CONJURE_PRODUCT_KEY` are set; see `src/conjure/README.md` |
| POST | `/v1/openclaw` | `@scalvs` question to the SCALVS agent (`{ text, context? }`). Off until `OPENCLAW_GATEWAY_URL` and `OPENCLAW_GATEWAY_TOKEN` are set; see `src/openclaw/README.md` |
| POST | `/v1/search` | `@search` web answer with numbered sources (`{ query }` or `{ text }`). Off until a search engine is set; see `src/search/README.md` |

A person only acts on what they own: refine their own captures, keep, list, delete or signal their own packets, license for themselves, submit missions they claimed, and accept missions they posted. Anything else is `403`. For a person, `GET /v1/board` shows their own silo, credits, grants and signals, plus open missions and their own missions. Other people stay anonymous in that view: a contributor sees what each sale earned but not who bought, and missions show `anonymous` in place of anyone else who posted or claimed them, and only a mission's buyer sees which packets were turned down on it. A service with `HRVST_API_TOKEN` sees the whole board. A service may act for any person, but never as HRVST's own `escrow` or `platform` account (`403`).

## Plans and billing

The plans are [HRVST] Free, Pro Contributor (`hrvst_pro`, self-serve) and Buyer Access (`hrvst_buyer`, sales-assisted, for organisations only). Payment runs through Infinitum's revenue Worker (`REVENUE_URL`, default `https://infinitum-revenue.infinitumcorp.workers.dev`). HRVST forwards the person's Cumulus ID token to it and never holds a Stripe key. A product renders the plan card from `GET /v1/account/plan`. Subscribe opens the `url` from `/checkout`. Manage billing opens the `url` from `/portal`. Buyer Access first switches the person's account to a business (`POST /v1/me/org`). Checkout opens once Infinitum approves the organisation. Until then the answer is `{ status: "pending_approval", message }`. If the revenue Worker is down or answers with something unusable (no web address to open, a damaged catalog entry), the reply is a 502 and damaged plans are left off the card; a 4xx from the Worker keeps its status. Set `HRVST_BILLING=off` on any MIL or defense deployment to hide billing.

## Web app

`GET /` serves the HRVST web app: Silo (capture, refine, keep, list, delete, report a fault), Market, Missions (post, claim, submit, give back, accept, reject, cancel), Purchases (open what you bought, with its proof) and Credits. People sign in with **Cumulus ID**; signed out, the page offers "Sign in with Cumulus ID" and "Create a Cumulus ID" (the same flow with `prompt=create`, so a new account comes straight back signed in). There is no HRVST password or PIN.

The app is in Russian and English. It follows the browser's languages (Russian if any of them is Russian) and has a switch in the header that remembers the choice on that device. Translations live in `src/app/i18n.js`, keyed by the English text; `test/i18n.test.ts` fails if any string the app shows has no Russian version. Messages from the server stay in English.

- `HRVST_CID_CLIENT` (default `hrvst`): HRVST's client id at the issuer. **HRVST must be registered as a client** (with its production origin) in the issuer's client list before sign-in works.
- `HRVST_RATE_AUTH_FAILS` (default 30, `0` off): failed sign-ins allowed per client per minute. IPv4 is counted per address, IPv6 per /64. Behind a reverse proxy set `HRVST_TRUST_PROXY=1`, or every client shares the proxy's budget.
- `CID_ISSUER` (default `https://id.cumuluscloud.app`): used by both the page and the server's token check. Point it at a mirror that loads in Russia for a Russian deployment.

The page loads only its own files (`src/app/`) under `script-src 'self'; style-src 'self'; connect-src 'self'`, builds every element with `textContent`, and keeps the token in the tab's `sessionStorage`. No analytics: HRVST is excluded from Amplitude.

## Android and iOS apps

`mobile/` is a Capacitor shell that loads the HRVST web app from the server (`HRVST_MOBILE_URL`, set at `cap sync`), with Google AdMob: a bottom banner and an occasional interstitial after a finished action, behind Google's consent form. **The AdMob ids in `mobile/admob.json` are Google's TEST ids** until HRVST's own replace them; `npm run admob -- check` keeps the manifest, Info.plist and `src/app/ads.js` in step. In a browser `ads.js` does nothing and the CSP is unchanged. See `mobile/README.md`.

## Expiry

A mission may carry `deadlineDays` (1 to 90). Once a minute the server sweeps: an open or claimed mission past its deadline is cancelled and the reward goes back to the buyer; a submitted one waits for the buyer to accept or reject. Claiming or submitting after the deadline is refused even before the sweep runs. A packet past its expiry (180 days after packaging) is retired: its owner keeps the text (and can still delete it), but it leaves the market and cannot be used for a mission.

## Your data

- **Delete a packet** (`decide` with `delete`): the capture's note and place and the packet's observation, place and tags are wiped (also where an activity line repeats the place), a fault signal still waiting for Architect is dropped and the text of one already sent is blanked; proof hashes stay so the chain still verifies. If someone already bought a licence, their copy stays with them.
- **Download** (`GET /v1/me/export`): everything HRVST holds about you as JSON.
- **Erase** (`POST /v1/me/erase` with `{ "confirm": "erase" }`): wipes all your captures and packets and your app usage data, cancels the missions you posted that are open, claimed or awaiting your decision (reward refunded, the contributor told), stops your repeating missions, and gives back missions you claimed. The title, brief, questions and area of every mission you posted (finished ones too) are wiped, also from repeat templates and other people's activity lines. Licences already sold, your credit balance and the ledger stay.

A person can only export or erase their own data. Both are in the web app under Credits.

## Limits and errors

Each signed-in person may make 300 reads and 60 writes a minute (`HRVST_RATE_READS`, `HRVST_RATE_WRITES`; `0` turns a limit off). Over the limit the reply is `429` with `Retry-After: 60`. Services using `HRVST_API_TOKEN` are not limited. One person holds at most 25,000 captures at a time (deleted ones do not count); the next is `409` until some are deleted, and a CSV import reports it per row. API replies carry `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. An unexpected failure answers `500 {"error":"internal error"}`; the detail goes to the server log only. On `SIGTERM` or `SIGINT` the server stops taking requests and writes the data file one last time. `GET /healthz` says whether data is kept in a `file` or only in `memory`.

## Structured captures

A contributor can say what a capture is about and how urgent it is:
- `category`: one of `hazard`, `accessibility`, `maintenance`, `cleanliness`, `price`, `availability`, `queue`, `environment` or `other`.
- `severity`: 1 (minor) to 5 (urgent).
- `tags`: up to 5 lower-case labels of letters, digits and hyphens, at most 24 characters each.

A tag holding five or more digits in a row is refused, so a phone or ID number cannot slip past the note's privacy filter. All three are optional and travel to the packet and its market listing, where buyers filter and sort by them. A categorised packet scores slightly higher on quality, capped at 0.99. They are not part of the proof hash, so existing proofs still verify.

## Approximate area (opt-in)

A capture can carry an approximate area, but only when the contributor asks for it. In the web app that means ticking "Add the approximate area".
- The browser asks for permission, and the page rounds the position to two decimals before sending it.
- The server snaps whatever it receives to a 0.01-degree grid (about 1 km) with `coarseArea`, so a precise point is never stored.
- A restricted place (home, school, hospital, military site, home interior) can never carry an area, even with an opt-in.

The area travels to the packet and its listing. Buyers search with `near=lat,lon` and `within` (1 to 100 km, default 5). The search point is snapped the same way, and packets without an area are left out of a near search. Erasing removes the area from captures and from packets nobody licensed. A buyer who already paid keeps the copy they bought. The area is not part of the proof hash.

## Mission questionnaires

A buyer can attach up to 10 questions to a mission (`questions` on `POST /v1/missions`). Each question is `{ text, kind, options?, required? }`:
- `kind` is `yesno`, `number`, `choice` (2 to 8 `options`) or `text`.
- Questions are required unless `required: false`.

In the web app the buyer writes one question per line. A line ending in "(yes/no)" or "(number)" sets the kind, "Question: a / b / c" makes a choice, and "(optional)" lets the contributor skip it. Russian markers such as "(да/нет)" work too.

The contributor answers when submitting (`answers` on `POST /v1/missions/:id/submit`, keyed `q1`, `q2`, and so on).
- **Checking.** Every required question needs an answer of the right kind, and unknown keys are refused.
- **Privacy.** Text answers (up to 300 characters) go through the same privacy filter as a capture's note.
- **Who sees answers.** The buyer's preview shows how many questions were answered. The answers themselves are part of what the buyer pays for: they appear on the mission and with the licence in `GET /v1/grants/:id` only once the buyer accepts. The claimer always sees their own.
- **Turned down.** Turning a submission down drops its answers.

## Privacy filter

Every note, place name, text answer and text fact goes through the privacy filter before it can be sold (number plates are not looked for in place names, where "Gate A12" is ordinary). It replaces:

| What | Becomes |
|---|---|
| Email addresses, in Latin or Cyrillic (иван@почта.рф) | `[email]` |
| Handles that name a person on Telegram, VK, Instagram and the like (@ivan_petrov), and links to their profile or chat (t.me/ivan_petrov, vk.com/id123456, wa.me/…, ok.ru pages, chat.whatsapp.com invites, max.ru/u/ and max.ru/join/) | `[handle]` |
| Payment card numbers (13 to 19 digits that pass the Luhn check; with dots, as four groups of four) | `[card]` |
| Phone numbers, including Russian spellings such as +7 (912) 345-67-89, 8 912 345 67 89, 89123456789 and 912-345-67-89, dotted ones such as 8.912.345.67.89, and any number written with a + and a country code (+44 20 7946 0958) | `[phone]` |
| US-style ID numbers, Russian SNILS (112-233-445 95) and passport series and number (4510 123456) | `[id]` |
| Bank account numbers written as an IBAN (checked with its mod-97 check digits) | `[account]` |
| Number plates, including Russian plates in Cyrillic or look-alike Latin letters (А123ВС77) | `[plate]` |

Ordinary counts, prices, times and sizes stay as written. The capture lists what was removed.

## Category checklists

Each category except "other" has a short checklist of typed fields (`GET /v1/checklists`). A few examples:
- queue: people waiting, open tills, wait in minutes;
- accessibility: step-free entrance, steps, ramp, door width, accessible toilet;
- price: item, price, currency, unit.

A capture or follow-up sends the answers as `facts: { field: value }`.
- **Checking.** The server checks each answer against the category's fields: known fields only, yes/no as true or false, numbers within bounds, and choices from the list. Text answers (60 characters at most) go through the privacy filter. Empty answers are left out.
- **Packets and market.** Facts travel to the packet and add up to 0.03 to its quality. A listing shows only which fields are filled (`facts: ["people", ...]`); the values come with the licence. `GET /v1/market?fact=people` finds packets that answer that field.
- **Follow-ups.** A follow-up brings its own answers. The earlier checklist is not copied forward, since things change.
- **Erasing.** Erasing drops the facts, unless a buyer holds a licence to that packet.

### Checklist summaries

A buyer can buy figures over many listed packets instead of reading them one by one, for example the median queue at supermarkets near them this week. A summary covers one category with a checklist and takes the same search parameters as the market (`q`, `tag`, `minSeverity`, `near` and `within`, `barcode`).
- **Offer.** `GET /v1/summaries?category=queue&...` is free. It says how many packets and people it would cover, how many answered each field, and the price, with no figures.
- **Buying.** `POST /v1/summaries/buy?category=queue&...` returns, per field: number fields as median, min and max; yes/no fields as the share that said yes; choice fields as counts per option. Free text and barcodes are left out. Price figures are in one currency (`currency`, the most common of RUB, USD and EUR among the answers); prices in other currencies count only in the currency field.
- **Minimums.** A summary needs at least 5 packets from at least 3 people. A field answered fewer than 5 times, or by fewer than 3 people, shows only its count. The newest 500 packets count, never the buyer's own. A buyer cannot buy a summary whose packets differ from one they bought in the last 30 days by only 1 to 4 packets (`409`), so two summaries cannot be subtracted to reveal a few packets' own answers; 5 or more different is fine as long as the packets that differ come from at least 3 people (otherwise also `409`), and exactly the same packets again within those 30 days are handed back at no charge (`priceCredits: 0`), so a double tap or a retry never pays twice.
- **No subtracting.** A buyer cannot buy a summary whose packets differ from one they bought in the last 30 days by 1 to 4 packets, overall or among the packets that answered any one field (`409`); the difference would give those packets' answers. Erasing an account drops the sale records that name it. The same pool again, or one that differs by 5 or more, is fine. The newest 500 packets count, never the buyer's own.
- **Payment.** The price is 4 credits per packet. After the platform fee, each packet's owner gets an equal share per packet and an Activity line, without learning who bought.

### Purchases as CSV

`GET /v1/grants/export.csv` gives everything the signed-in person licensed as a spreadsheet, one row per licence. A service names the licensee with `?licensee=`. The row holds the observation, place, category, tags, urgency, times, area, follow-up thread, quality, proof and proof check. Each checklist field gets its own `fact:<field>` column. The contributor never appears.
- **Encoding.** The file is UTF-8 with a byte-order mark, so Cyrillic opens correctly in Excel.
- **Formula guard.** A cell starting with =, +, -, @, tab or carriage return gets a leading apostrophe, so text someone typed cannot run as a formula. Real numbers (a western longitude, a negative reading) stay numbers.
- **Web app.** Purchases has "Download as CSV".

### Product barcodes

The price and availability checklists have a `barcode` field: a GTIN (EAN-8, UPC-A, EAN-13 or GTIN-14). The server checks the check digit and keeps only the digits; spaces and hyphens are dropped. A barcode names a product, not a person, so it is not run through the privacy filter. Buyers search with `GET /v1/market?barcode=4600605027349`.

In the web app, the field has a "Scan" button where the browser has a built-in barcode detector (Chrome on Android and macOS). The person takes or picks a picture, the code is read on the device, and only the digits go into the field; the picture is never sent. Elsewhere the digits are typed.

### Noise meter

The environment checklist has a **Loudness (dB, approximate)** field. In the app, **Measure for 5 seconds** listens through the microphone, works out an average level on the phone, and puts the number in the field. The sound is never recorded or sent: only the number leaves the device, and the microphone is released when the 5 seconds are over. Phone microphones are not calibrated, so the figure is a rough guide (about ±10 dB). People can also type a figure or leave it empty.

## Missions for several people

A buyer who wants the same thing seen by several people sends `copies` (2 to 20) with `POST /v1/missions`. The answer is `{ batch, missions }`: one ordinary mission per copy, each carrying `batch: { id, index, size }`.
- **Reward.** The reward is held for every copy up front (reward × copies). If the buyer cannot cover all of them, nothing is posted.
- **One per person.** Someone holding a copy (claimed, submitted or accepted) cannot claim another copy of the same batch. Giving a copy back, or having it turned down, frees them to take one again.
- **Each copy stands alone.** Claiming, submitting, accepting, rejecting, cancelling and deadlines work per copy, exactly as for a single mission.
- **Web app.** The form has "How many people". Contributors see one open copy per batch with how many are still open; the buyer sees every copy.

Without `copies`, or with `copies: 1`, the endpoint answers with the single mission as before.

## Repeating missions

A buyer can ask for the same observation again and again, for example the queue at one supermarket every week for 8 weeks. Send `everyDays` (1 to 30) and `times` (2 to 12) with `POST /v1/missions`. The answer is `{ recurrence, mission }`, and the first round is posted straight away.

- The sweep posts each later round when it falls due. Each round is an ordinary mission with its own held reward, for one person at a time, and is marked `series: { id, index, size }`.
- A round lapses before the next one comes: its deadline is the gap, or shorter if the buyer set one. A round the sweep posts more than an hour late keeps its whole window, and the next round is a full gap after it.
- The buyer pays only for rounds that were actually posted, and at most one reward per round is held at a time.
- If the buyer cannot cover a round when it falls due, the repeating mission stops and the buyer hears how much was needed (`recurring_stopped`). Each posted round shows up in their Activity (`recurring_posted`).
- A sweep that ran late posts one round, not a backlog.
- `POST /v1/recurrences/:id/stop` stops it; rounds already posted stay. Erasing the account stops it too.
- The buyer sees their repeating missions on their board as `recurrences`. Nobody else sees them.
- A mission can repeat or have several copies, not both.

## Look-again reminders and follow-up requests

Things change, and repeat observations of the same place are worth more than one look.
- **Reminders.** The owner of a kept or listed packet can ask to be reminded to look again with `POST /v1/packets/:id/remind` and `{ days }` (1 to 90; `null` clears it). When it is due, the minute sweep puts a "look again" line in their Activity, once. Buyers never see the reminder, and erasing the packet drops it.
- **Follow-up requests.** A licensee can ask the contributor for a follow-up with `POST /v1/grants/:id/ask-follow-up`, at most once a week per licence. The contributor sees "a buyer would like a follow-up" without learning who asked. When the contributor lists a follow-up anywhere later in that packet's history, the buyer gets an Activity line pointing at it, and can ask again. Nothing can be asked once the contributor erased the packet.
- **Web app.** Packets get "Remind me" (in 1 day, 3 days, a week or a month). Purchases get "Ask for a follow-up".

## Missions in an area

A buyer can tie a mission to an approximate area: `area: { lat, lon }`, snapped to the 1 km grid, and `withinKm` (1 to 50, default 5) on `POST /v1/missions`. The area is public to everyone who sees the mission, so the web app says so before it asks the browser for a position.
- **Submitting.** A submission must come from a packet with an area within `withinKm` of the mission's area. A packet without an area is refused with a hint to turn the area on.
- **Copies.** Copies of a batch all carry the area.
- **Web app.** The mission form has "Tie it to my approximate area" and a radius. Contributors can tick "Only missions near me" to see only missions they can reach, with how far each is. Their position stays in the page and is never sent.

## Bulk import

`POST /v1/captures/import` adds up to 100 captures in one go, for notes kept elsewhere. The body holds one of:
- `csv`: a header line, then one capture per line. Fields are separated by commas, or by semicolons or tabs when the header line is (Excel in a Russian locale saves semicolons). The columns are `note`, `placeLabel`, `placeClass`, `category`, `severity` and `tags`, with tags separated by `;`. Only `note` is required, and the place defaults to `street`. Column names ignore case, spaces and underscores. An unknown column is refused, so a typo cannot drop data silently. Rows of empty cells are skipped and not counted, and a column with no name is ignored while it is empty, as spreadsheets save both after cells are cleared. `placeClass` and `category` values ignore case too, and a space or hyphen stands for `_` ("Public Building" is `public_building`).
- `rows`: an array of objects with the same fields.

The request body may be up to 600,000 bytes, so that a file within the web app's 190,000 characters fits in any alphabet; beyond that the reply is `413`.

How it behaves:
- **Each row stands alone.** Good rows go in. Bad rows come back as `errors`, each with its row number (counting from 1, the first data row) and the reason.
- **No double counting.** A row whose note and place match a capture the person already has is skipped and listed under `duplicates`, so importing the same file twice adds nothing.
- **No location.** An import cannot carry an area.
- **Optional refine.** With `refine: true`, each new capture goes through the privacy filter into a packet straight away. Restricted places still stay on the device, because an import cannot opt in for them.

In the web app, the import sits under the capture form. Choose a CSV or JSON file, or paste CSV. A chosen file may be UTF-8, UTF-16 with a byte-order mark (Excel's "Unicode text"), or a Windows code page as Excel's plain "CSV" saves it: 1251 for Russian, 1252 for western languages. Save any other encoding as UTF-8. The API itself takes UTF-8 only.

## Photos

A capture can carry one photo, added before it is refined: `POST /v1/captures/:id/photo` with `{ image, confirmClear: true }`. `image` is base64 or a `data:` URL of a JPEG or PNG, at most 1.5 MB and 4096 pixels a side.
- **Metadata is stripped twice.**
  - The web app redraws the picture on the device, at most 1600 pixels a side, so the camera's metadata never leaves the phone.
  - The server then rewrites the file again. It keeps only what is needed to show the picture, and removes EXIF (camera, time, GPS), XMP, IPTC, embedded thumbnails, colour profiles, comments, PNG text and time chunks, and any bytes hidden after the image. PNG chunk checksums are written afresh, and a display chunk (gamma, colour, density) of the wrong size, a second copy or one after the image data is removed too, so none of them can carry hidden data. A PNG's image data must be one zlib stream that ends with the last image-data chunk and holds exactly the rows its header describes (a valid colour type and bit depth); bytes after the stream or extra rows are refused as damaged.
  - The capture's `photo` lists what was removed, along with the size and a SHA-256 of the stored file.
- **The person confirms what is in it.** HRVST cannot see faces, number plates or screens, so the owner must confirm there are none (`confirmClear`). Restricted places take no photo at all.
- **It travels with the packet.** The photo adds 0.02 quality, the listing shows `hasPhoto`, and the market filters with `withPhoto=1`.
- **Who can fetch it.** The licensee fetches it at `GET /v1/grants/:id/photo` and can check it against the digest. The owner sees theirs at `GET /v1/captures/:id/photo`.
- **How it is served.** Images are never cached, are sandboxed, and are only ever served as images.
- **Removing.** `DELETE /v1/captures/:id/photo` removes a photo before refining.
- **Export and erase.** The export includes the files. Erasing deletes them, except a photo a buyer already paid for.
- **Limit.** At most 50 photos per person.

## Follow-ups

A person can go back to something they reported and say what changed: `POST /v1/packets/:id/follow-up` with `{ note, status }`.
- `status` is one of `same`, `better`, `worse` or `fixed`.
- The new capture takes the place, its kind, category, tags and area from the earlier one. The person can set a new severity, category or tags.
- It is refined like any capture.

How follow-ups work:
- **Sending again.** With a `clientRef` (8 to 64 letters, digits, `-` or `_`), the same follow-up sent again answers 200 with the first one instead of making a copy. The web app does this when a reply is lost.
- **Who can follow up.** Only the owner of the earlier packet, and not once that packet was deleted.
- **One history per fault.** Every follow-up of a fault shares the first packet as its `thread`. Listings show `thread`, `threadSize` and `followUp` (the status). `GET /v1/market?thread=<any packet in it>` lists the whole history, so a buyer can see when something appeared, got worse and was fixed.
- **Quality.** A follow-up adds 0.02 quality.
- **Privacy.** A buyer can tell that the packets in one history come from the same person, but not who that person is.

In the web app, a kept or listed packet has a **Follow up** section. In the market, a listing that is part of a longer history has a **History** button.

## Capture templates

People who report the same places again and again can save a template from the capture form: place, kind of place, category, tags and urgency, never the note. Picking it fills the form and puts the cursor in the note. Templates stay in the browser (localStorage, per Cumulus ID, at most 10). They are never sent to HRVST, and erasing your data clears them on that device.

## Offline capture

Field work often has no signal, so the web app keeps working without one.
- **Kept on the device.** A capture made offline stays on the device under **Waiting to send**. It is stored for that person only, and at most 50 can wait. A capture sent just as the sign-in ends (the token ran out, or the server refused it) is kept there too, even past 50, and goes out after the same person signs in again.
- **Sent automatically.** Waiting captures go out by themselves when the connection is back, oldest first, or right away with **Send now**. A reply the app cannot read (a Wi-Fi sign-in page, a proxy's page, a reply cut off on the way) is not taken as sent: the capture waits, and sending it again cannot make two.
- **Refusals stay visible.** A capture the server turns down stays listed with the reason, until the person sends it again or discards it. **Copy to the form** puts its text, place, category, tags, urgency and checklist answers back into the capture form, to be captured as seen now (the way out for one that waited over 7 days); the time and area are not copied, and the old one stays listed until discarded.
- **Erase clears it too.** Erasing your data, or deleting your account, also clears the waiting list, the saved capture templates and the Activity "last seen" mark kept on the device under your Cumulus ID.

Two optional fields on `POST /v1/captures` make this safe:
- **`clientRef`** (8 to 64 letters, digits, `-` or `_`) is the device's own id for the capture. Sending the same one again returns the first capture with `200` instead of making a second, so a reply lost on a bad connection is safe to retry. Erasing drops it. The web app keeps it while the capture is unchanged; an edited one is sent under a new `clientRef`, so the edit is not lost.
- **`observedAt`** is when the person saw it. It can be at most 7 days back and not in the future. It is kept to the minute, and only when it is more than 2 minutes earlier than receipt. It travels to the packet and the listing ("seen …") and is not part of the proof. The web app reads the server's `Date` header and takes a device clock that is off by more than a minute out of the time it sends, so a wrong clock does not get captures refused.

## Usage collection (always on)

Every product sold by Infinitum collects usage into the signed-in person's Infinitum user file. Collection is built in. There is no opt-in switch in the commercial HRVST app, in `src/collector/hrvst-usage.js`, or in any other Infinitum product, and there is no product-level off switch.

The commercial marketplace is separate. A person still chooses to list, license, or package a summary into a market packet. The privacy filter still runs on anything that can be listed or sold. A restricted place (`private_residence`, `school`, `hospital`, `military`, `home_interior`) can be refined into a private packet only when the owner opts in; that observation is never listed, licensed, or paid through a mission. HRVST does not task military systems. `HRVST_BILLING=off` still hides billing on a MIL or defense deployment of the commercial product.

**What is kept.** An event name (one with five or more digits in a row is dropped, so an order or phone number cannot ride in it), the minute it happened, and at most 8 small properties:
- Keys made of identity or location words are dropped: email, phone, name, address, IP, coordinates, device, user or session ID, SIM, tax, social-security or bank account numbers, and the like.
- Text values go through the privacy filter. Values over 80 characters, or with five or more digits in a row, are dropped.
- No IP address or browser string is stored.
- Raw events are kept for 30 days, at most 5,000 per person (past that, the oldest events of the app holding the most go first, so a busy app cannot push out a quieter one), then pruned when the server starts and hourly after that. Collection covers at most 100 apps per person; a batch for a 101st app is refused (`409`).
- The first batch from a signed-in product creates the collection record. `POST /v1/usage/events` does not answer `403` for lack of a toggled consent.
- Sold Infinitum products are accepted, including VEIL, VEIL VPN, the VEIL browser, AETHER, E(O)N and Infinitum Defense. There is no deny-list on this path.

**What the person can do.**
- See, per product, what is kept.
- Read a summary: active days, sessions (a 30-minute gap starts a new one), median session length, and top actions.
- Choose to turn a summary of at least 20 actions into a packet. That packet is a refined capture of the `digital` kind, part of the proof chain. Keeping or listing it is the usual marketplace choice, with the usual 85% share. The collector never does this by itself.
- Export (`GET /v1/me/export`) and erase (`POST /v1/me/erase`) include usage. Erase deletes what HRVST holds. The next time the person uses a product while signed in, collection runs again, because it is built in.

**Group reports.** Pooling is not collection. It is a separate yes for a report buyers can purchase (`POST /v1/usage/consents/:app/pool { pooled }`). Collection alone does not put anyone in a group report.
- `GET /v1/usage/cohorts` lists apps with at least 10 pooled people active in the window. Smaller groups are not mentioned.
- `POST /v1/usage/cohorts/:app/buy { days?, buyer? }` sells a report holding only group figures:
  - people, rounded down to a multiple of 5;
  - median active days, sessions and session length;
  - for each action, the share of people who used it, to one decimal so it does not give the exact count away (only actions at least 10 people used).
- The buyer pays 10 credits per person shown (the rounded-down count, so the price does not reveal the exact number). The platform keeps 15%. Each person in the report gets the same share, worked out as if the group were the largest size shown the same way (shown + 4), so a member's payout does not reveal the exact head count; what is left goes to the platform. Each of them gets an activity line. Someone inside the group cannot buy it. A buyer can buy each app's report once per window (at least 14 days), so they cannot compare two reports to single someone out; asking again for the same window in that time returns the report they already bought, unchanged and free (`priceCredits: 0`), so a double tap or a retry never pays twice. These sale records are dropped after 30 days.

| Method | Path | |
|---|---|---|
| GET | `/v1/usage` | the person's collection records and, per product, how many events are kept |
| POST | `/v1/usage/consents` | `{ app }`: create the collection record. Products call this on launch when a Cumulus ID token is present. It is not a person-facing switch. |
| POST | `/v1/usage/consents/:app/pool` | `{ pooled }`: join or leave group reports for that product. This is a sale choice, not collection. |
| GET | `/v1/usage/cohorts?days=` | group reports on sale (10+ people only) |
| POST | `/v1/usage/cohorts/:app/buy` | `{ days?, buyer? }`: buy one; a service may name the buyer |
| POST | `/v1/usage/consents/:app/revoke` | delete stored events for that product. The next send collects again. |
| POST | `/v1/usage/events` | `{ app, events: [{ name, at?, props? }] }`, up to 100 per batch. Accepted for a signed-in person, and the collection record is created when missing (a refused batch creates nothing). A number prop with 5 or more digits, or more than 2 decimals, is dropped like text that could be a phone or a coordinate. An `Idempotency-Key` header (8–40 of `A-Za-z0-9_-`) stores a resent batch once (`{ duplicate: true }`). One person may have at most 600 events accepted per app in any one minute; the rest of a batch is refused under `rejected.person_rate`. |
| GET | `/v1/usage/checkpoint?app=` | SHA-256 over the person's events for one app, with count and latest time; unchanged by a resend. A service or admin names `owner=`. |
| GET | `/v1/usage/export?app=` | the person downloads one product's usage on its own: its consent and kept events, as a JSON file (`GET /v1/me/export` still gives everything) |
| GET | `/v1/usage/export.csv?app=` | the same kept events as a spreadsheet: one row per event (app, name, at, props as JSON); a formula-looking cell is escaped |
| GET | `/v1/usage/summary?app=&days=` | the summary over 1 to 30 days |
| POST | `/v1/usage/package` | `{ app, days? }`: the person chooses to make a packet from the summary (`409` under 20 actions); the same figures again return the packet already made |
| GET | `/v1/usage/journeys?app=&days=` | the person's own sessions for one app (30-minute gap), step by step, latest 100 |
| POST | `/v1/usage/assign` | `{ app, experiment, variants, weights? }`: a stable variant for this person (hash, nothing stored); the exposure is recorded. Collector: `assign(experiment, variants)` (control when signed out or offline) |
| GET | `/v1/usage/catalog` | the event catalog: typed, versioned schemas for the standard harvest events; `?event=search.submit` (or `:v1`) returns one schema, `404` if unknown |

These calls take a person's Cumulus ID token. The service token cannot collect for them.

**Browser apps on other origins.** List the origins in `HRVST_USAGE_ORIGINS` (comma separated, exact). Only those get CORS headers, and only on `/v1/usage/`.

**HRVST's own usage.** The HRVST web app (and the Android and iOS apps, which load it) embeds the same collector as app `hrvst`: `app.open` (with `platform`), `tab.<name>`, and `do.<route>` for each change a person makes, with ids removed and only `ok`/`status` as properties. It sends to this server's `/v1/usage` unless `HRVST_USAGE_ENDPOINT` names another HRVST server (https, ending in `/v1/usage`; the page's CSP then allows that origin, and that server must list this site in `HRVST_USAGE_ORIGINS`). A bad value stops the server at start.

**For product teams.** Copy `src/collector/hrvst-usage.js` into the product, and add the HRVST origin to the product's CSP `connect-src`. Events that cannot be sent before the page or app closes wait in the device's `localStorage` (`hrvst-usage:q:<app>`, at most 100, none older than 7 days) and go out on the next launch with their original event ids, so the server drops any that already arrived. They are kept with the signed-in person's Cumulus ID (pass `owner: () => cid`) and go out only when that same person is signed in again; under anyone else they are dropped. Without `owner`, nothing is kept on the device. Sign-out and `clear()` empty it, and a send still under way at that moment is not queued again if it fails; `storage: null` keeps the queue in memory only.
- `HRVSTUsage.init({ app, endpoint, token })` starts sending once `token()` returns a Cumulus ID token. `track(name, props)` records one action. A batch that fails (offline, server busy, signed out) goes back in the queue (at most 100 waiting) and is tried again after 30 seconds; a batch the server calls malformed is dropped.
- `enable()` may be called on launch with no UI. `init` already calls it when a token is present. It creates the collection record and does not draw a switch.

- Typed helpers for the event catalog: `screen(route)`, `search(query, results, scope)` (on submit, never per keystroke), `searchClick(position)`, `feature(name)`, `exposure(experiment, variant)`, `convert(experiment, goal)`, `error(kind, { message, source, line, route, fatal })` (the message is sent only as an 8-hex hash), `timing(metric, value, route)`, `campaign()` (UTM tags and the referring host). Routes lose ids and queries on the page. Every event carries a random `eid`, so a batch sent twice is stored once.
- Errors, unhandled rejections and web vitals (FCP, LCP, CLS, INP, TTFB, load) are captured automatically; `auto: false` turns that off for a product that reports them itself. An error loop sends at most 20 per page. Nothing reads keystrokes, the clipboard or form values.

**Event catalog.** Names in the reserved namespaces `app.` `screen.` `search.` `feature.` `exp.` `error.` `perf.` `campaign.` must match a catalog schema (`src/harvest-catalog.ts`, `GET /v1/usage/catalog`); a versioned name is `search.submit:v2`. Unknown props are stripped; a wrong type, an out-of-range value, a missing required prop, an unknown event or version drops the event, and the batch reply counts it under `rejected` by reason. Free-text values (queries, UTM tags) go through the privacy filter and are dropped when anything personal is found.

**Harvest reports (service token).** Aggregates over one app's people, never a list of people; every row covers at least 5 people and smaller rows are left out.

| Method | Path | What |
|---|---|---|
| GET | `/v1/harvest` | the report names and the apps with collected events |
| GET | `/v1/harvest/:report?app=&days=` | `overview`, `live` (last 5, 15, 60 minutes), `funnel` (`steps=a,b[key=value],…&within=` minutes), `retention`, `cohorts` (weekly, `by=utm_source|utm_medium|utm_campaign|referrer_host|install_source|platform|os|app_version`), `sessions` (length, depth, frequency, entry/exit, stickiness), `paths` (`start=`), `features`, `experiments`, `errors`, `performance`, `search`, `navigation`, `attribution`, `devices` (platform, OS, app version, build, install source and interface language), `activity` (people and events per UTC hour and weekday), `engagement` (people by number of active days, and the share active on 4 or more), `recency` (people by days since last active), `intensity` (people by number of events), `breadth` (people by number of different event names), `tenure` (people by days between first and last event), `activation` (people by days from first event to first feature use, or never), `gaps` (people by their longest gap between two events), `streaks` (people by their longest run of consecutive active days), `trend` (this window against the one before it, with people active in both, only now (`arrived`) or only before (`lapsed`); `days` up to half the retention) |
| GET | `/v1/harvest/:report.csv?app=&days=` | the same report as CSV |
| GET | `/v1/harvest/ingest` | per app since start: batches, accepted, dropped, duplicates, rejected by reason |
| GET | `/v1/harvest/dashboard.csv?days=` | the usage dashboard as a spreadsheet: one row per app (events, previous window, change, active days, average, last active day, anomalies); counts only |
| GET | `/v1/harvest/policy` | the retention and privacy thresholds in force (raw event days, rollup days, per-person and per-app caps, batch size, minimum people in each report); numbers only, for the store disclosures |
| GET | `/v1/harvest/quota` | today's accepted events per app against the daily quota (used, limit, percent, `state`: `ok`, `warn` from 80 percent, `full` at 100); counts only |
| GET | `/v1/harvest/export?app=&days=` | every report for the app in one JSON file (the funnel too when `steps=` is given), same 5-person rule |
| GET | `/v1/harvest/daily?app=&days=` | daily rollups (people, events, sessions, events by name), kept 400 days, past the 30-day raw retention; days under 5 people are suppressed |
| GET | `/v1/harvest/daily.csv?app=&days=` | the same days as CSV (day, people, events, sessions, suppressed); no names, no people; service only |

**Admins.** The deployment names Infinitum admins in env, never in source: `INFINITUM_ADMIN_CIDS` / `HRVST_ADMIN_CIDS` (Cumulus IDs, the firmest match) and `INFINITUM_ADMIN_EMAILS` / `HRVST_ADMINS` (emails, matched only when the issuer reports `email_verified: true`). A username never matches. An admin may name another owner (`?owner=`) and call the service routes above; nobody, admin or service, can write into another person's usage. Unset: no admins.

In the Android app, crashes and ANRs of earlier runs (Android 11+, `HrvstExitPlugin`) are sent once as `error.app` with their kind only.

What each Infinitum product already collects, and what of that enters the user file versus the marketplace, is in [docs/infinitum-data-inventory.md](docs/infinitum-data-inventory.md).

## Activity

Each person has an activity feed in their board (`activity`, newest first, latest 50). It covers:
- a packet sold, with what they earned;
- a packet expired;
- a mission of theirs claimed, given back, submitted to or lapsed (with the refund);
- a submission of theirs accepted (with what they earned) or turned down;
- a claim of theirs cancelled after 7 days without a submission.

Lines carry the packet's place or the mission's title, never another person's ID. The web app shows them in an Activity tab, with a badge counting what is new since the person last looked. Erasing an account clears its feed. The store keeps at most 200 lines per person (older ones go first) and 20,000 in all, so a flood of lines to one person does not push out other people's.

## Proof chain

Each packet's proof is a SHA-256 over the previous packet's proof, the capture's owner, time, raw digest and filtered text, so packets form one chain. `GET /v1/proof` walks it. Every packet must point at the proof before it, the last proof must be the stored tip, and wherever the capture still holds its text, the proof is recomputed and the packet's observation must match. A buyer opening a purchase sees the result:
- `verified`: recomputed and linked.
- `linked`: the contributor erased the original, so only the link can be checked.
- `broken`: the chain does not hold.

On start, a data file whose chain does not hold is logged as a warning.

## Ontology (Databricks-style)

A governed semantic layer over the board, for AI agents: typed object types (Account, Capture, Packet, Mission, Grant, CreditEntry, Signal), typed links with cardinality, governed metrics with one canonical computation each, lineage and impact analysis (object- and field-level), governed action types with RBAC/ABAC row and column policies, pre-conditions, dry-run planning and an append-only, SHA-256 hash-chained audit log. Served under `/v1/ontology` with the service token (describe + MCP-style tool descriptors, search, traverse, aggregate, lineage, actions, audit); committed actions change the real backend. A signed-in person gets the same model scoped to their own slice under `/v1/ontology/me/...` (own objects only, other people anonymous, audit limited to their own entries). The projection never copies notes, observations, briefs, answers, photos or areas. Set `HRVST_ONTOLOGY_AUDIT_FILE` to persist the action audit log as JSON Lines (re-verified on start). See [docs/ONTOLOGY.md](docs/ONTOLOGY.md).

## Storage

Set `HRVST_DATA_FILE` (for example `data/hrvst.json`) to keep captures, packets, missions, grants, the credit ledger and the proof-chain tip across restarts. Each successful change is written before the reply goes out, to a temporary file that is flushed to disk and then renamed over the old one, with owner-only permissions. A save that fails (a full disk) leaves the old file as it was. A new data file starts empty; set `HRVST_SEED=1` once to load the demo data. Without `HRVST_DATA_FILE` everything lives in memory with the demo data, and a restart loses it. The file holds personal data, so keep it out of git (`data/` is ignored) and on an encrypted disk. One process per data file.

**Encryption at rest (inf512-v1).** Notes, observations, mission answers, photos and usage events are sealed in the data file with AES-256-GCM under 512-bit key material when `INF512_MASTER_KEY` (64 bytes, hex or base64) is set; without it the file stays plaintext as before. Legacy files migrate on save. See [SECURITY-ENCRYPTION.md](SECURITY-ENCRYPTION.md) for what is covered, how to generate and rotate the key, and what is deliberately not covered.

### Backups and checking a data file

Set `HRVST_BACKUP_DIR` (with `HRVST_DATA_FILE`) and the server copies the data file and its photos into a new folder there at start (once it has its port; a port that is taken stops the server with a message and no backup; none is added at start when the newest backup is less than that interval old and already holds the same data, so a crash loop does not rotate older ones out) and every `HRVST_BACKUP_HOURS` (1 to 168, default 6), keeping the newest `HRVST_BACKUP_KEEP` (default 28, a week at the default interval). Erased data stays in backups, so each new backup also removes any older than 30 days, and hours × keep may not cover more than that; while no backups are being taken (server stopped, backups switched off) nothing is removed, so delete old ones yourself. Each backup, `hrvst-<UTC time>/`, is itself a complete data file location: to restore, stop the server and copy its contents back over the data file and `<data file>.photos/` (or point `HRVST_DATA_FILE` at the copy). Photo files never change once written, so they are hard-linked where the disk allows it. A backup is built under a `.partial` name and renamed when complete; one that fails (a full disk) is removed at once, and no earlier backup is removed for it. Backups hold personal data too: keep them on the same encrypted disk, and note that something erased stays in backups until they age out, so `HOURS × KEEP` may cover at most 30 days (the server refuses to start otherwise). Off unless the folder is set.

- `npm run check -- <data file>` reads a data file (or a backup) without changing anything, and exits non-zero if a photo it names is missing, the proof chain does not hold, or the credits do not add up.
- `npm run backup -- <data file> <backup dir> [keep]` takes one backup, for example from a cron job on a host where the server runs without `HRVST_BACKUP_DIR`.

```bash
npm run typecheck && npm run lint && npm test
npm run smoke   # starts the real server on a free port, runs one sale, restarts it, checks it all came back
HRVST_API_TOKEN=change-me HRVST_DATA_FILE=data/hrvst.json npm start
```

The server refuses to start without `HRVST_API_TOKEN`: unset, every anonymous request would be
treated as a full-privilege service and the whole board exposed. For local development only,
`HRVST_ALLOW_OPEN=1` starts it without a token (with a warning). There is no build step — the
server runs TypeScript directly on Node's native type stripping (needs Node >= 22.18) and has no
runtime dependencies.

A container image is provided. Supply the token at run time and mount a volume for the data file:

```bash
docker build -t hrvst .
docker run -p 7340:7340 \
  -e HRVST_API_TOKEN=change-me \
  -e HRVST_DATA_FILE=/data/hrvst.json \
  -v hrvst-data:/data hrvst
```

## Geo routing

Geo routing is off unless the saved preference and `INFINITUM_GEO_ENABLED` are both on. Captures, the privacy filter, licenses, and missions are unchanged while it is off.

HRVST has no settings screen. The preference is `.hrvst/settings.json` (`geoRouting`, default off):

```bash
node --experimental-strip-types src/settings.ts
node --experimental-strip-types src/settings.ts --geo-routing on
node --experimental-strip-types src/settings.ts --no-geo-routing
npm start -- --geo-routing off
```

With both switches on, HRVST reads `data/geoip.dat` and `data/geosite.dat`, logs the client country and the request host's site categories, and adds that note to an Architect fault. `npm run geo:fetch` downloads the pinned v2fly releases, checks them against `geo.lock.json` and the official `.sha256sum` assets, and stops on a mismatch. The `.dat` files are not committed. See `THIRD_PARTY_NOTICES`.

Proof of perspective is a SHA-256 chain over owner, capture time, raw digest, and the filtered observation. Raw media is not stored.

This is the civilian product. It does not sell observations from restricted places, and it does not task military systems.

## MIL edition

Set `HRVST_EDITION=mil` for the military edition: soldier field observations that feed ARGUS and ODIN. It is a separate log (`HRVST_MIL_DATA_FILE`), not the commercial board. A report stays held until it is released. Released reports leave as an ARGUS observation batch (JSON, JSONL, and CSV) and as an ODIN batch and Cursor-on-Target events. The callsign and the Cumulus ID stay in the log; the feed's sensor name is `HRVST-SOLDIER`. Nothing on this path is listed, licensed, or paid. The edition does not task military systems and does not model weapons release. Billing is off. Usage collection is unchanged. The field page is `GET /mil`. See [docs/mil.md](docs/mil.md). Unset, the routes are not found and this product stays the civilian one.

## Google free AI models

Search answers (`/v1/search`) use Google's Gemini API free tier first when `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) is set on the server. The key is a Google AI Studio key on the theinfinitumcorp@gmail.com project; it never goes to a client. The model is chosen automatically ("auto/best") from Google's model list, cached about 6 hours. On 429, 403, 404, 5xx or timeout the next ranked Google model is tried, then the existing `AI_BASE_URL` / OmniRoute chain. `GEMINI_SMART_MODEL`, `GEMINI_FAST_MODEL` and `GEMINI_MODELS_JSON` override the choice. Code: `src/ai/google.mjs`.

- Google's Gemini API does not serve Russia. Nothing is proxied; a "User location is not supported" reply is treated as a fail-over and Google is skipped for an hour.
- Never send end-to-end-encrypted content or keys to a model. On the free tier Google may use prompts to improve its products.

## Add any LLM

Search answers go through a provider chain: Google first (priority 10), then any providers you add, then the existing `AI_BASE_URL` / OmniRoute fallback. Add a provider with config only. Set `AI_PROVIDERS_JSON` (or `AI_PROVIDERS_FILE` to a JSON file) to an array of entries:

| Field | Meaning |
|---|---|
| `name` | Unique id (`google` and `default` are reserved). |
| `kind` | `openai` (any OpenAI-compatible server: OpenRouter, Groq, Together, DeepSeek, Mistral, xAI, vLLM, Ollama, LM Studio, OmniRoute), `anthropic` (Messages API), or `gemini`. |
| `baseUrl` | Required for `openai`. https, or http only for localhost. |
| `apiKeyEnv` | The NAME of the env var holding the key. Entries that embed a key (`apiKey`, `token`, an Authorization header, or a key as `apiKeyEnv`) are rejected. |
| `smart`, `fast` | A list of model ids tried in order, or `"auto"` to discover them from `GET /models` (the first 8 chat models found are tried). |
| `priority` | Lower runs first. Default 50, so custom providers sit between Google (10) and the existing fallbacks (100+). `AI_PROVIDER_ORDER` still overrides. |
| `headers`, `enabled` | Extra non-secret headers (an object, at most 16, values up to 512 characters, no line breaks; names that look like credentials such as `Cookie` or `X-Auth-Token` are rejected); `enabled: false` turns the entry off. |

A provider that fails (429, 5xx, timeout, bad key) is cooled and the next one is tried, ending on the existing fallbacks. A bad entry is skipped with one warning; it never stops the server. Keys are never logged.

```sh
# 1. An OpenAI-compatible host (Mistral)
AI_PROVIDERS_JSON='[{"name":"mistral","kind":"openai","baseUrl":"https://api.mistral.ai/v1","apiKeyEnv":"MISTRAL_API_KEY","smart":["mistral-large-latest"],"fast":["mistral-small-latest"],"priority":20}]'

# 2. Anthropic
AI_PROVIDERS_JSON='[{"name":"claude","kind":"anthropic","apiKeyEnv":"ANTHROPIC_API_KEY","smart":["claude-sonnet-5-5"],"fast":["claude-haiku-5-5"],"priority":30}]'

# 3. A local Ollama (no key; models discovered from /models)
AI_PROVIDERS_JSON='[{"name":"ollama","kind":"openai","baseUrl":"http://localhost:11434/v1","smart":"auto","fast":"auto","priority":40}]'
```

## Other configuration

Everything below is optional; a feature whose variables are unset stays off.

| Variable | Meaning |
|---|---|
| `PORT` | Listening port (default `7340`). A value that is not a whole number from 0 to 65535 stops startup with a message. |
| `HRVST_RETURN_URL` | Default page billing returns to when a checkout or portal call sends no `returnUrl`. Once set, a `returnUrl` that is sent must be on the same origin or one in `HRVST_RETURN_ORIGINS`. |
| `HRVST_RETURN_ORIGINS` | More sites billing may return to, comma separated (for example a mirror: `https://ru.hrvst.example`). With this or `HRVST_RETURN_URL` set, no other site is accepted. An entry without `https://` or `http://` stops startup. |
| `HRVST_SETTINGS_PATH` | Where the saved preferences live (default `.hrvst/settings.json`). |
| `INFINITUM_GEO_DIR` | Folder holding `geoip.dat` and `geosite.dat` (default `data/`). |
| `SEARXNG_URL`, `BRAVE_SEARCH_API_KEY`, `YANDEX_SEARCH_API_KEY` + `YANDEX_FOLDER_ID` | Web search engines for `/v1/search`; search is off until at least one is set. |
| `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` | The OpenAI-compatible fallback for search answers. |
| `OMNIROUTE_BASE_URL`, `OMNIROUTE_API_KEY`, `OMNIROUTE_SMART_MODEL` | OmniRoute as the fallback when `AI_BASE_URL` is unset (default base `http://localhost:20128/v1`). |
| `SEARCH_MODEL` | Model for search answers, ahead of `AI_MODEL` / `OMNIROUTE_SMART_MODEL`. `SEARCH_ANSWERS=off` turns off this `AI_BASE_URL` / OmniRoute fallback (Google and providers you add still answer). |
| `CONJURE_URL`, `CONJURE_PRODUCT_KEY` | Turn on `/v1/conjure`. |
| `OPENCLAW_GATEWAY_URL`, `OPENCLAW_GATEWAY_TOKEN`, `OPENCLAW_AGENT` | Turn on `/v1/openclaw` (the SCALVS agent). |

Keys stay in the server's environment; never commit them.

A Cumulus ID token the issuer rejects is remembered as rejected for 15 seconds, so a bad token cannot make every request call the issuer. Issuer outages are not remembered. When the issuer cannot answer (unreachable, timed out, busy, a 5xx, a 404/405 from a mirror set up wrong, or a reply that is not JSON) the call is `503` with `Retry-After: 30`, never `401`, so a product does not sign people out over an issuer blip.
