import { toCsv } from "../export-csv.ts";
import type { FieldObservation, MilClass } from "./store.ts";

/** ARGUS dataset columns (argus-military-reference `dataset.py`). Extra remarks are ignored by that loader. */
export const ARGUS_SENSOR = "HRVST-SOLDIER";

export interface ArgusObservation {
  detection_id: string;
  sensor: typeof ARGUS_SENSOR;
  timestamp: string;
  lat: number;
  lon: number;
  alt_m: number;
  velocity_mps: number;
  heading_deg: number;
  raw_class: MilClass;
  confidence: number;
  spectrum_anomaly: boolean;
  is_potential_threat: boolean;
  remarks: string;
}

/**
 * One released field report as an ARGUS observation.
 * The point is the place the soldier reported, not a wearer track.
 * The observer's id and callsign are not copied.
 */
export function toArgusObservation(obs: FieldObservation): ArgusObservation {
  return {
    detection_id: obs.id,
    sensor: ARGUS_SENSOR,
    timestamp: obs.observedAt,
    lat: obs.lat,
    lon: obs.lon,
    alt_m: obs.altM,
    velocity_mps: obs.velocityMps,
    heading_deg: obs.headingDeg,
    raw_class: obs.rawClass,
    confidence: obs.confidence,
    spectrum_anomaly: obs.spectrumAnomaly,
    is_potential_threat: obs.potentialThreat,
    remarks: obs.note,
  };
}

const ARGUS_COLUMNS = [
  "detection_id", "sensor", "timestamp", "lat", "lon", "alt_m", "velocity_mps", "heading_deg",
  "raw_class", "confidence", "spectrum_anomaly", "is_potential_threat", "remarks",
] as const;

export function argusCsv(rows: ArgusObservation[]): string {
  return toCsv([...ARGUS_COLUMNS], rows.map((row) => ARGUS_COLUMNS.map((key) => row[key])));
}

export function argusJsonl(rows: ArgusObservation[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : "");
}

/** Cursor on Target atom type for a reported class. No weapon or engagement type is used. */
export function cotType(rawClass: MilClass): string {
  if (rawClass === "friendly") return "a-f-G";
  if (rawClass === "uas") return "a-u-A";
  if (rawClass === "vehicle") return "a-u-G-E-V";
  return "a-u-G";
}

function xmlText(value: string): string {
  // Characters outside the XML 1.0 Char production make the whole document ill-formed.
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "").replace(/[&<>"']/g, (ch) => {
    if (ch === "&") return "&amp;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    if (ch === '"') return "&quot;";
    return "&apos;";
  });
}

function addHours(iso: string, hours: number): string {
  const t = Date.parse(iso);
  return new Date((Number.isFinite(t) ? t : Date.now()) + hours * 3_600_000).toISOString();
}

/**
 * Released observations as Cursor-on-Target 2.0 events.
 * `how` is human-entered. The event goes stale six hours after it was seen.
 */
export function cotEvents(rows: ArgusObservation[]): string {
  const events = rows.map((row) => {
    const remarks = xmlText(row.remarks ? `${row.raw_class}: ${row.remarks}` : row.raw_class);
    return [
      `<event version="2.0" uid="${xmlText(row.detection_id)}" type="${cotType(row.raw_class)}" time="${xmlText(row.timestamp)}" start="${xmlText(row.timestamp)}" stale="${xmlText(addHours(row.timestamp, 6))}" how="h-g-i-g-o">`,
      `<point lat="${row.lat}" lon="${row.lon}" hae="${row.alt_m}" ce="11" le="9999999"/>`,
      `<detail><remarks>${remarks}</remarks></detail>`,
      `</event>`,
    ].join("");
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<events>${events.join("")}</events>\n`;
}
