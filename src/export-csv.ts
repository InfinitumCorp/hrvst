import type { CreditEntry, Delivery } from "./types.ts";

/**
 * One CSV cell. Quoted when it holds a comma, quote or line break. A cell that a spreadsheet would run as
 * a formula (starting with =, +, -, @, tab or carriage return) gets a leading apostrophe, so an
 * observation someone typed cannot execute in the buyer's spreadsheet. A real finite number (a western
 * longitude, a negative temperature) is left as it is: it cannot hold a formula, and an apostrophe would turn
 * it into text the spreadsheet can no longer sort or sum.
 *
 * Where the list separator is ";" (Russian and most European locales) a spreadsheet also splits a .csv at
 * ";", tab and line breaks that are inside our cell, so a formula character right after one of those gets
 * the apostrophe too.
 */
/** Text for a non-string cell: a Date as ISO, a plain object as JSON (never "[object Object]"), the rest as String. */
function cellText(value: unknown): string {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  const hasObject = Array.isArray(value) && value.some((v) => v !== null && typeof v === "object");
  if (value !== null && typeof value === "object" && (!Array.isArray(value) || hasObject)) {
    try { return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? ""; } catch { return ""; }
  }
  try { return String(value); } catch { return ""; } // e.g. an array holding a Symbol makes join() throw
}

export function csvCell(value: unknown): string {
  if (value === undefined || value === null) return "";
  // Numbers (a negative longitude, a count) are written as numbers; only text can carry a formula.
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  let text = typeof value === "string" ? value : cellText(value);
  if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
  text = text.replace(/[;\t\r\n](?=[=+\-@])/g, "$&'");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

const FIXED = [
  "grantId", "packetId", "issuedAt", "terms", "priceCredits", "placeLabel", "category", "tags", "severity",
  "observedAt", "createdAt", "areaLat", "areaLon", "followUp", "thread", "quality", "observation", "proof", "proofCheck",
] as const;

/**
 * Everything a buyer licensed, one row per licence. Checklist answers become `fact:<field>` columns (the
 * union over all rows, sorted), so a spreadsheet can sort and filter on them directly.
 */
export function purchasesCsv(deliveries: Delivery[]): string {
  const factKeys = [...new Set(deliveries.flatMap((d) => Object.keys(d.packet.facts ?? {})))].sort();
  const rows = deliveries.map(({ grant, packet, check }) => [
    grant.id, grant.packetId, grant.issuedAt, grant.terms, grant.priceCredits, packet.placeLabel, packet.category ?? "other",
    (packet.tags ?? []).join(" "), packet.severity, packet.observedAt, packet.createdAt, packet.area?.lat, packet.area?.lon,
    packet.followsUp?.status, packet.followsUp?.thread ?? packet.id, packet.quality, packet.observation, packet.proof, check,
    ...factKeys.map((k) => (packet.facts && Object.hasOwn(packet.facts, k) ? packet.facts[k] : undefined)), // own keys only: "toString" must not leak Object.prototype
  ]);
  return toCsv([...FIXED, ...factKeys.map((k) => `fact:${k}`)], rows);
}

/**
 * One app's kept usage events as a spreadsheet: one row per event, oldest first as stored. Props are
 * written as JSON in one cell so nothing is lost; csvCell escapes the quotes and commas inside it.
 */
export function usageEventsCsv(events: Array<{ app: string; name: string; at: string; props?: unknown }>): string {
  const header = ["app", "name", "at", "props"];
  return toCsv(header, events.map((e) => [e.app, e.name, e.at, typeof e.props === "string" ? JSON.stringify(e.props) : e.props]));
}

/**
 * One account's credit lines, oldest first, with the balance after each: what a contributor earned and a
 * buyer spent. `from` and `to` (times in ms, both included) cut the rows shown; the running balance still
 * counts everything before them.
 */
export function statementCsv(entries: CreditEntry[], range: { from?: number; to?: number } = {}): string {
  // A NaN bound (e.g. Date.parse of a bad query value) means "unbounded"; otherwise every comparison fails and the statement is silently empty.
  const from = typeof range.from === "number" && !Number.isNaN(range.from) ? range.from : -Infinity;
  const to = typeof range.to === "number" && !Number.isNaN(range.to) ? range.to : Infinity;
  let balance = 0;
  const rows: unknown[][] = [];
  for (const e of entries) {
    if (Number.isFinite(e.delta)) balance += e.delta; // a corrupt delta must not turn every later balance into NaN
    const at = Date.parse(e.at);
    // An unparseable time compares false against any bound; without a range it must still be listed, or the
    // statement would omit a line that the running balance already counts.
    if ((from === -Infinity && to === Infinity) || (at >= from && at <= to)) rows.push([e.at, e.delta, balance, e.reason, e.ref]);
  }
  return toCsv(["at", "credits", "balance", "reason", "paymentRef"], rows);
}
