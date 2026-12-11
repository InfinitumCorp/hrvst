import type { Delivery } from "./types.ts";

/**
 * One CSV cell. Quoted when it holds a comma, quote or line break. A cell that a spreadsheet would run as
 * a formula (starting with =, +, -, @, tab or carriage return) gets a leading apostrophe, so an
 * observation someone typed cannot execute in the buyer's spreadsheet. A real finite number (a western
 * longitude, a negative temperature) is left as it is: it cannot hold a formula, and an apostrophe would turn
 * it into text the spreadsheet can no longer sort or sum.
 */
export function csvCell(value: unknown): string {
  if (value === undefined || value === null) return "";
  let text = typeof value === "string" ? value : String(value);
  if (!(typeof value === "number" && Number.isFinite(value)) && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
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
 * union over all rows, sorted), so a spreadsheet can sort and filter on them directly. A licence that came
 * from a mission carries the contributor's answers, which the buyer paid for too: one `answer:<question>`
 * column per question text (the union, sorted), empty where a row was not asked it or it was skipped.
 */
export function purchasesCsv(deliveries: Delivery[]): string {
  const factKeys = [...new Set(deliveries.flatMap((d) => Object.keys(d.packet.facts ?? {})))].sort();
  const asked = [...new Set(deliveries.flatMap((d) => (d.questions ?? []).map((q) => q.text)))].sort();
  const answerOf = (d: Delivery, text: string) => {
    const q = d.questions?.find((x) => x.text === text);
    return q ? d.answers?.[q.id] : undefined;
  };
  const rows = deliveries.map((d) => {
    const { grant, packet, check } = d;
    return [
      grant.id, grant.packetId, grant.issuedAt, grant.terms, grant.priceCredits, packet.placeLabel, packet.category ?? "other",
      (packet.tags ?? []).join(" "), packet.severity, packet.observedAt, packet.createdAt, packet.area?.lat, packet.area?.lon,
      packet.followsUp?.status, packet.followsUp?.thread ?? packet.id, packet.quality, packet.observation, packet.proof, check,
      ...factKeys.map((k) => packet.facts?.[k]),
      ...asked.map((text) => answerOf(d, text)),
    ];
  });
  return toCsv([...FIXED, ...factKeys.map((k) => `fact:${k}`), ...asked.map((text) => `answer:${text}`)], rows);
}
