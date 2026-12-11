# Security: encryption at rest in HRVST (inf512-v1)

**There is no "AES-512".** inf512-v1 means *512-bit key material*: a 64-byte (512-bit) master
key, AES-256-GCM subkeys derived with HKDF-SHA-512. HRVST uses the shared reference library,
vendored unmodified in `third_party/inf512-v1/` (upstream commit and provenance in
`third_party/UPSTREAM.md`). The envelope is frozen; `third_party/inf512-v1/vectors/inf512-v1.json`
is the contract, and `test/atrest.test.ts` reproduces it on every run.

## What is covered

Everything HRVST persists — it is one JSON document (`HRVST_DATA_FILE`, rewritten atomically
on every change, mode 0600). The sensitive fields are sealed with AES-256-GCM before that
document touches disk:

| Field | Info string (AAD-bound) |
|---|---|
| Capture note (the raw observation text) | `inf512-v1\|hrvst\|capture-note\|<capture id>` |
| Packet observation | `inf512-v1\|hrvst\|packet-observation\|<packet id>` |
| Fault signal goal (it repeats the observation and place) | `inf512-v1\|hrvst\|signal-goal\|<signal id>` |
| Mission answers (the contributor's paid answers) | `inf512-v1\|hrvst\|mission-answers\|<mission id>` |
| Photo bytes | `inf512-v1\|hrvst\|photo\|<capture id>` |
| Usage events per person | `inf512-v1\|hrvst\|usage-events\|<cumulus id>` |

- Each value gets its own fresh 32-byte salt → its own HKDF subkey → its own random 96-bit
  GCM nonce. The record id is bound into the info string and the AAD, so a sealed blob cannot
  be swapped between records.
- A value is sealed when it changes. An unchanged value is written again as the same envelope
  (kept in memory between saves, and taken from the file at start), so a save costs one
  encryption per changed record, not per stored record. A different key seals everything afresh.
- On disk a sealed value reads `"inf5:" + base64(envelope)`. In memory everything stays
  plaintext: the proof chain, market listings, exports, erasure and privacy filter are untouched.
- On disk, non-sensitive structure stays plaintext **by design**: place labels, place classes,
  categories, tags, severities, statuses, prices, credit ledger entries, activity lines, grant
  metadata, checklist answers (`facts`, already through the privacy filter; barcodes included),
  the coarse area (snapped to about 1 km), `observedAt`, follow-up links, and missions' titles,
  briefs and questions. These are what makes the market searchable; sealing them would break search.
  What is sealed: capture notes, packet observations, fault signal goals, photos, mission answers
  and usage events.

## Master key

- From the environment variable `INF512_MASTER_KEY`: exactly 64 bytes, as 128 hex characters
  or base64. Generate: `node -e "console.log(require('node:crypto').randomBytes(64).toString('hex'))"`.
  One per deployment/instance. **Never commit it**; keep it out of the data directory.
- Unset / empty: HRVST writes the data file as plaintext exactly as before, and logs one
  warning at first save. This product does not refuse to start without secrets.
- Set but malformed: startup refuses (`masterKeyFromEnv` throws) rather than silently running
  unprotected or with a degraded key.
- A data file holding `inf5:` values will not open without the same master key; losing it loses
  the notes. Rotation: read the file with the old key (set it in the env), then restart with the
  new key and save once — every write re-seals under the current key, because each value carries
  its own salt/subkey. There is no versioned key store yet; rotation is manual.

## Migration

Values without the `inf5:` marker (files written before inf512-v1) load unchanged as plaintext
and are sealed by the next successful `save()` — migration happens through normal operation, one
field family at a time, nothing all-or-nothing. The reverse also works while a file still has no
sealed values. Sealed values never get wrapped twice (sealing works from plaintext copies only).

Without a key, a plaintext value that itself begins with `inf5:` or `inf5~` (a note typed that
way) is written as `inf5~` + the value, so it is never mistaken for a sealed value on load; the
prefix is removed when the file is read. A file written before this escape existed that holds such
a note in plaintext will still not load under the old rule; edit that note in the file by hand.

## GCM here, XTS deliberately not

The reference library provides AES-256-XTS+HMAC for files, volumes and local databases with
16-byte sectors. HRVST has none of those server-side: its at-rest surface is a structured JSON
document of variable-length records, not a block device. Faking sector boundaries would add
complexity without adding honesty, so **all sealed fields use AES-256-GCM**, with record ids
bound into the info string. There is no browser-side encryption need either: the web app keeps
only capture templates, the offline queue and the Cumulus ID token in localStorage/sessionStorage
(see "Not covered" below).

## Honest scope: what is NOT covered

- **Transport**: HTTPS/TLS termination, traffic to the revenue Worker, Stripe, the Cumulus ID
  issuer, Google Gemini/OmniRoute AI providers. inf512-v1 protects bytes at rest, not bytes in flight.
- **Browser storage** on the contributor's device: capture templates, the offline send queue
  (localStorage) and the Cumulus ID token (sessionStorage). Device security is the device's job.
- **Deliberately searchable fields** (listed above): place labels, tags, categories, statuses,
  ledger reasons, activity titles, checklist answers, coarse areas, mission titles and briefs. They are visible in the data file in plaintext. Anyone who can
  read the file learns *what kind* of observations exist, though not their text content.
- **Derived hashes**: capture `rawDigest` and packet proof-chain hashes are SHA-256 over plaintext
  fields and stay as they are — they are the integrity feature, never committed elsewhere, and do
  not reveal note text on their own (they are unsalted digests of `owner|time|digest|note` chains;
  treat them as pseudonymous).
- **Third-party internals**: geoip/geosite datasets (public v2fly data), Node's own crypto module,
  npm packages. Also keys inside a compromised running process, memory dumps, and anything already
  printed to logs by earlier code paths.
- **Metadata**: file size and field lengths of sealed blobs leak approximate sizes.
- Photos arrive stripped of EXIF/XMP/GPS by `src/photo.ts` before they are ever stored; that
  stripping (not encryption) is what removes identifying metadata.

## Testing

`test/atrest.test.ts` covers: frozen known-answer vectors (GCM + XTS + HKDF/HMAC/SHA-512),
Node-vs-WebCrypto byte parity of envelopes, a round-trip through the real
`capture → refine → save → openBackend` path asserting plaintext never reaches the file,
single-byte tamper refusal, wrong-key and wrong-info failures, legacy-plaintext migration both
ways, double-save/double-seal safety, plaintext fallback with no key configured, and refusal to
open sealed data when the key is missing.
