# HRVST MIL edition

Soldier field observations for ARGUS and ODIN. This edition is off unless `HRVST_EDITION=mil`. The commercial marketplace, billing, and usage collection are unchanged when the variable is unset.

Mission data is never sold. A report is not a capture, a packet, a listing, or a licence. HRVST does not task military systems: there is no engagement, no weapons release, and no Architect fault for these reports. `potentialThreat` is only what the soldier marked. It is not an order.

## What is stored

Each report has a class ARGUS already understands (`unknown`, `person`, `vehicle`, `uas`, `jammer`, `anomalous`, `friendly`), a note, and the point the soldier reported.

- The note goes through the same privacy filter as a commercial capture. Email, phone, and the other commercial patterns are replaced before anything is stored.
- The point is snapped to 0.0001° (about 11 m). It is the reported observation, not a wearer track. Device health, battery, and EMCON are not collected.
- The callsign and the Cumulus ID stay in the MIL log. They are not copied onto the ARGUS or ODIN feeds. The feed's sensor name is `HRVST-SOLDIER`.
- A report stays `held` until the soldier or a service releases it. Held reports are not on either feed. Hold pulls a released report back off the feed.
- The log is a separate file, `HRVST_MIL_DATA_FILE`. It is not the commercial board. At most 10,000 reports are kept; the next one is refused.

Usage collection (`src/collector/hrvst-usage.js`, `POST /v1/usage/events`) is not part of this path and is not changed.

## Feeds

A service token reads the feeds. A soldier does not.

| Method | Path | Body |
|---|---|---|
| GET | `/v1/mil/feed/argus` | JSON batch. `observations[]` matches the ARGUS dataset: `detection_id`, `sensor`, `timestamp`, `lat`, `lon`, `alt_m`, `velocity_mps`, `heading_deg`, `raw_class`, `confidence`, `spectrum_anomaly`, `is_potential_threat`, plus `remarks`. |
| GET | `/v1/mil/feed/argus.jsonl` | One ARGUS observation per line. `python main.py` on ARGUS can load this file. |
| GET | `/v1/mil/feed/argus.csv` | The same columns. No byte-order mark, so the ARGUS CSV loader keeps the `detection_id` header. |
| GET | `/v1/mil/feed/odin` | The same released detections. No observer, callsign, device, wearer position, or engagement. |
| GET | `/v1/mil/feed/cot` | Cursor on Target 2.0 events, human-entered (`how="h-g-i-g-o"`). Types are unknown ground, unknown air for `uas`, unknown ground vehicle, or friendly ground. No weapon type. |

`since` (a time) and `limit` (1 to 500, default 500) apply to every feed. Newest released reports come first.

## Recording

`GET /mil` is a field page for a signed-in soldier (the access token stays in the tab). The API:

| Method | Path | |
|---|---|---|
| GET | `/v1/mil` | Edition card. `billing` and `sold` are false. `tasking` is false. |
| POST | `/v1/mil/observations` | `{ class, lat, lon, note?, callsign?, clientRef?, altM?, velocityMps?, headingDeg?, confidence?, spectrumAnomaly?, potentialThreat?, observedAt? }`. A person is the owner. A service sends `owner`. The same `clientRef` returns the first report. |
| GET | `/v1/mil/observations` | A person sees their own. A service sees the log. `status=held` or `released`. |
| POST | `/v1/mil/observations/:id/release` | Put it on the feeds. |
| POST | `/v1/mil/observations/:id/hold` | Take it off the feeds. |
| DELETE | `/v1/mil/observations/:id` | Remove it. |

`GET /healthz` adds `edition: "mil"`, `billing: false`, and `milStorage` only when this edition is on. The commercial health check is unchanged.

Billing is off on this edition even if `HRVST_BILLING` is left on. `GET /v1/account/plan` is not found.

## Run

```bash
docker build -t hrvst .
docker run -p 7340:7340 \
  -e HRVST_EDITION=mil \
  -e HRVST_API_TOKEN=change-me \
  -e HRVST_DATA_FILE=/data/hrvst.json \
  -e HRVST_MIL_DATA_FILE=/data/mil.json \
  -v hrvst-mil:/data hrvst
```

`deploy/docker-compose.mil.yml` is the same shape. The image is the commercial image; the edition is selected at run time. Do not bake the token into the image.

The Cursor on Target events are written in this repository from the public event shape. No CoT library is vendored.
