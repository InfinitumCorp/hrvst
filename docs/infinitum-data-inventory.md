# Infinitum data inventory

Research date: 29 November 2026. Sources are the public InfinitumCorp GitHub repositories named below, plus this HRVST tree. Russia mirrors (`*-ru`) run the same product on Yandex Cloud or a closed homeserver. They do not add a new data class unless a row says so.

This inventory is what each product can collect or already collects. It is not a claim that HRVST now stores every byte of every product.

## Three places data can sit

**Infinitum user file (HRVST, always on).** `src/collector/hrvst-usage.js` is the official collector. Once a Cumulus ID token is present, `init` sends. There is no product toggle and no off switch. `POST /v1/usage/events` creates the collection record if it is missing, including for VEIL, VEIL VPN, the VEIL browser, AETHER, E(O)N and Infinitum Defense. What that path stores is thin on purpose: an event name, the minute, and at most eight small properties. Identity, contact, location, device and long digit strings are dropped. Raw events last 30 days, at most 5,000 per person (the busiest app gives way first), across at most 100 apps per person. `GET /v1/me/export` and `POST /v1/me/erase` cover them. The next signed-in use collects again.

**Commercial HRVST marketplace (a separate choice).** Listing, licensing, mission pay and packaging a usage summary into a packet are not collection. The privacy filter still strips email, phone, national-id and plate-like text from anything that can be sold. Restricted places (`private_residence`, `school`, `hospital`, `military`, `home_interior`) are never listed, licensed or paid through a mission. HRVST does not task military systems. Group reports need a separate pool yes and only sell group figures of 10 or more people. `HRVST_BILLING=off` still hides billing on a MIL or defense deployment.

**Kept in the product.** Mailboxes, message plaintext, biometric templates, VPN traffic, drone telemetry and the rest stay in that product's own store. They do not ride along in a usage event. A person can still choose, inside commercial HRVST, to package a usage summary or a field capture into a packet.

## HRVST (this repository, and `hrvst-ru`)

| Data | User file via HRVST | Commercial sale side | Already in the product |
|---|---|---|---|
| Cumulus ID of the signed-in person | Account the events are filed under | Owner on packets the person keeps; hidden from buyers | Session token in the tab only |
| Usage events (`app.open` and any `track` name, minute, small props) | Always on for `app: hrvst` and every other product id | A summary of at least 20 actions can be packaged only when the person asks | Collector queue in the browser until flush; unsent events (at most 100, 7 days) wait in the device's localStorage across closes and are cleared on sign-out |
| Capture notes, place label, place class, category, tags, severity | Not copied as usage events | Privacy-filtered into a packet; owner chooses keep, list or delete | Silo until refined or erased |
| Restricted-place notes | Same | Refine into a private packet only with `optedIn`; never sold | On device until that refine |
| Approximate area (0.01° grid), photo, checklist facts, barcode, noise level, follow-up text, observed time | No | Travel onto a non-restricted packet and its listing; area is refused on restricted places | Device measurement or file, then the capture |
| Missions, answers, credits, licences, activity lines | No | The marketplace itself | Ledger |
| Billing plan | No | Stripe Checkout via the revenue Worker; hidden when `HRVST_BILLING=off` | HRVST never holds a card |
| MIL field observations (`HRVST_EDITION=mil` only) | No. Not usage events. The usage collector is unchanged | Never listed, licensed, or paid. No Architect tasking and no weapons release | Separate MIL log. Callsign and Cumulus ID stay there. Released reports feed ARGUS and ODIN without the observer id. Held reports do not leave. The point is the reported observation, not a wearer track |

## Cumulus://ID (`infinitum-nexus` `packages/cid`, `cumulus-id-ru`)

Account and identity: CID, username, passkeys and security keys (WebAuthn), authenticator-app MFA, sessions and revocation, per-app permissions on Firmament, organisation SSO (OIDC), social sign-in with Google, Apple, Microsoft, GitHub and ChatGPT (accounts are not joined by email). Tokens and userinfo are what every other product checks.

User file: sign-in and session events only, if the issuer or a product sends them. The credential itself stays at the issuer. Commercial HRVST does not sell identity documents.

## Cumulus://Mail and Cumulus://Cloud (`cumulus-mail`, `cumulus-mail-ru`, nexus `packages/mail` and `packages/cloud`)

Already collected: mailbox address (`name@cumuluscloud.app`), messages between Cumulus addresses, subjects, addresses, snippets, headers, display names, signatures, authentication results (encrypted in Postgres), attachment bytes, drafts, folders, threads, aliases, calendar, contacts, Architect tasks, SCALVS briefs. Encrypted at rest. Not scanned for ads. External delivery is not in the preview. Cloud stores Drive bytes and file metadata. Share notices and wallet receipts go out as mail.

User file: feature events (open, send, search) only. Message bodies, attachments, contacts and files stay in Mail and Cloud. Commercial sale of message or document content is out of scope for the usage collector.

## FabriC++ (`fabric`, `fabric-ru`)

Already collected: Matrix-style end-to-end encrypted messages, including text, photos, files and voice; read receipts, typing, reactions, replies, edits, deletes, forwards; pinned, muted and archived chats; groups; linked phone numbers; device keys and QR device linking; sealed sender; post-quantum session setup; voice and video calls (mesh, then SFU) with optional screen share; burner numbers; on-device translation; backups and a vault; an opt-in data-economy flag in the product README. `fabric-ru` is a closed homeserver with no federation.

User file: usage events only. Message and call plaintext stay on the devices and the homeserver. The commercial HRVST path does not receive Fabric rooms.

## VEIL VPN (`veil-vpn`, `veil-ru`)

Already collected, and deliberately not traffic: anonymous session, optional Cumulus ID as an HMAC (no name or email), short-lived VPN credential and node lease, WireGuard public key (private key stays on device), reward minutes and heartbeats, in-app ad views and clicks (counts, not which sites), Solana wallet link, keyed hash of an install id, keyed hash of a network block (deleted after 3 days), daily blocked-tracker count. The README states the servers do not keep traffic or DNS query logs, site lists, Wi-Fi names, or Tor destinations. IP is not written to disk. Geo routing and Tor-over-VPN are settings, off or explicit.

User file: always-on usage events (`connect`, protocol, and similar non-identifying props). Destination, DNS and packet contents are not usage props and are dropped if a product tried to send them as identity or location keys. Commercial HRVST must not sell those observations. Collection does not task anything.

## VEIL browser (`veil-phase1`)

Already collected: Tor-first browser state, Cumulus ID sign-in over Tor, start-page choices, optional ad-blocker and geo lists kept on disk, side-panel SCALVS and Conductor commands (the README says commands are not sent to a search engine or saved). The anonymity guard takes the browser offline rather than leak past Tor.

User file: usage events only. Browsing history, page contents and Tor circuits stay in the browser. There is no product opt-in for the usage events.

## ÆTHER (`aether`, also nexus `packages/aether`)

Already collected on the device and, where a registry is configured, in the `aether` Supabase schema: hardware-backed identity key, mesh peer addresses, end-to-end text, device certificates, safety-number verification, Key Drop codenames, burner numbers, offline map tracks, waypoints, GPX/KML, and field packets (contact details redacted; hospital, school and residence stay on device). No commercial token edition.

User file: usage events are accepted. The product's messages, tracks and keys stay in ÆTHER. Commercial HRVST does not list them and does not task military systems. ÆTHER Field tasking is device-to-device, not an HRVST mission.

## E(O)N (`eon`, nexus `packages/eon`)

Exercise data, synthetic: wearer id, bearings, emitter fixes, EMCON, battery, device-integrity score (root, hook, emulator, debugger — outcome only), engagement requests and orders, Access email of who acted, ledger entries, optional geo country on an engagement IP or domain when routing is on. Wearer positions, device health, EMCON and undecided engagements do not leave in the ODIN feed. Supabase stores team-lead emails and a finished-run archive (times, tick count, ledger head), not detections. The wearable core in nexus is X25519 pairing, AES-256-GCM voice and text frames, on-device intents, and an aggregate-only usage meter.

User file: usage events are accepted. Spectrum, positions and engagements stay in the exercise. They are not sold and are not an HRVST military task.

## ei·det·ic (`eidetic`, and THRONE `eidetic-cam`)

Already collected: subject CID, consent purpose, legal basis, dataset, expiry, search requests, match confidence and evidence, reviewer decision, hash-chained audit (no template bytes), sealed biometric templates and embeddings in a separate store, optional synthetic portraits, access reports. Military workflows are refused. The camera app captures a frame only for an enrolled person with consent, then a human reviews it.

User file: usage events only (search opened, review completed). Templates, images and embeddings are not usage properties and must not be posted as events. They are not a commercial packet.

## ODIN°, Command Core, DAEMON, ARGUS, SLUG, METATRON (`odin`, `odin-command-core`, `odin-daemon`, `argus-*`, nexus `packages/argus`, `packages/hardware`, `packages/autonomy`)

Exercise and simulation stores: roles and clearances, field notes, tracks, courses of action, approvals, Fabric messages held for a relay, operator ids, WebAuthn or browser signing keys, session cookies, feed batches (JSON and Cursor-on-Target), aircraft and station telemetry (Flower/POLLEN), mission polygons, H3 cells, firmware hashes, capture manifests (Cloud URI and sha256). METATRON in Command Core is the track correlator, not a separate consumer database. `scalvs-ai-metatron-bot` is an icon generator and collects nothing. DAEMON engagements need a person; ROE HOLD blocks resolution. SLUG is the land-asset act layer after commander approval. ARGUS is sensor fusion and stays out of the public data exchange. Phase 1 Command Core does not model weapons release.

User file: usage events are accepted. Sensor tracks, telemetry and orders stay in the exercise store. HRVST does not sell them and does not task the systems.

## Flower and POLLEN (`flower-pollen`)

Already collected: stations, aircraft state, battery, health, telemetry points (up to 5,000 per batch, raw points kept 30 days), mission plans, no-go breaches, alerts, signed commands, device certificates, firmware hashes, offloaded capture manifests, hash-chained ledger. API keys are stored hashed.

User file: usage events only. Flight tracks stay in the fleet database.

## Nøde (`node`)

Already collected: Cumulus ID for hosts, hotspot name and whether it is sharing, router key hash, router temperature and data used, guest problem counts, consent ledger, analytics rows with a rotating session id, a about-5 km area and an hour (never joined to the account; groups under 10 dropped; counts rounded; deleted after 100 days). Amplitude page views and sessions only. Guest map location stays in the browser.

User file: usage events. The coarse analytics product is Nøde's own consented data product, not an HRVST packet, unless someone later packages a summary.

## SCALVS.ai (`scalvs-ai`, `scalvs-ru`)

Already collected or able to collect: Cumulus ID, agent definitions, instructions, Context Vault text, chat tasks, model prompts and outputs, connector tokens (Gmail, Calendar, Drive, Microsoft 365, Slack, GitHub and other MCP servers — sealed, not sent to the browser), search queries and fetched public pages, Conjure forecast jobs, local plan and credit state. The in-browser data-exchange prototype can describe usage counts, interest labels, purchase intent and coarse region, and refuses message content, precise location, biometrics, health, financial and ID data, ODIN or military data, and minors. That exchange is still simulated and starts with consent off.

User file: usage events. Prompts, mail and files stay in SCALVS and the connected account. Selling them is not the HRVST usage path.

## Conjure (`Conjure`, `conjure-ru`, nexus `packages/conjure`)

Already collected: the question, context, product key, user CID, source, forecast rounds, agent personas and the written forecast, staff list, hashed product keys, token usage. Deliverables of the builder (files, `transcript.jsonl`) sit on the Conjure disk.

User file: that a forecast was asked, not the seed material, unless a product puts that text in a short non-identifying prop (long text is dropped).

## Architect / Conductor (`architect`)

Already collected: the goal text, plan, tool actions, evidence, screenshots on handoff, token spend, Cumulus ID of owners, saved plans, schedules, signal payloads from other products (flattened into the goal). Android counts screen views and sessions in Amplitude with taps, text, replay, IP, location and advertising ids off. Browser and workspace contents are whatever the run was allowed to read.

User file: usage events. Goals, files and page contents stay in the Architect data directory.

## THRONE][OS and Nether (`throne-os`)

Design plus phone apps: launcher, guard, vault notes, suite catalog, Nether password vault (AES-256-GCM, Argon2id, optional biometric unlock, no INTERNET permission), eidetic camera frames, Harvest camera packets in an encrypted silo shared only with an explicit grant.

User file: usage events from a sold phone build. Vault secrets, biometrics and frames stay on the phone. Nether has no network path into HRVST.

## Firmament, revenue, exchange (`infinitum-revenue`, `firmament-launch`, `cumulus-exchange`, nexus `packages/firmament`)

Already collected: billing org, Cumulus ID, plan, usage meters, credit balance, Stripe customer and checkout ids (card data stays at Stripe), hardware orders, consented data-licence grants, marketplace assets, mission submissions, payout account, referral codes, Solana wallet for the genesis drop, signed licence documents. Firmament holds hash-chained identity, provenance, licensing and audit entries. Cumulus Exchange is the opt-in licence console (85% to the owner).

User file: usage events. Payment instruments are not HRVST properties (card keys are dropped). `HRVST_BILLING=off` still hides the commercial plan card on defense deployments.

## Other InfinitumCorp repos checked

| Repo | What it holds | User file | Stays in the product |
|---|---|---|---|
| `infinitum-nexus` | Shared CID, mail, cloud, Spectre CRM (companies, contacts, deals, activities), Labyrinth private files, hardware and autonomy profiles | Usage events from apps that embed the collector | CRM records, files, mission fences |
| `cumulus-vault` | Encrypted backups to Filecoin for small organisations | Usage events only | Backup ciphertext |
| `zerkalo`, `zerkalo-ru` | Synthetic publics and message rehearsal | Usage events only | Simulation inputs |
| `1mind` | Internal command platform, not client-facing | Staff usage events if it embeds the collector | Internal records |
| `infinitum-corporation-site`, `infinitum-site-ru`, `infinitum-defense-site` | Product pages | None unless a form is added | Page content |
| `infinitum-academy`, `vyral-london`, `prpgnd`, `aleph-pr`, `capital-chronicles` | Studio and news sites | None by default | Editorial content |
| `legal` | Draft legal documents | None | Documents |
| `RULES`, `infinitum-build-progress` | Engineering reports | None | Reports |

## What must not move onto the commercial market

- Observations from `private_residence`, `school`, `hospital`, `military` and `home_interior`.
- Any instruction that tasks a military system. Missions already refuse those place classes, and a military packet cannot start an Architect signal.
- Biometric templates, message and mail bodies, VPN destinations, and precise tracks. The usage collector drops the property keys that would carry them, and packaging a summary uses the privacy filter.
