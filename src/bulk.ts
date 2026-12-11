import { HrvstError } from "./domain.ts";

/** At most this many rows in one import. */
export const IMPORT_MAX_ROWS = 100;

/** The columns a CSV import understands. Others are refused, so a typo does not drop data silently. */
export const IMPORT_COLUMNS = ["note", "placeLabel", "placeClass", "category", "severity", "tags"] as const;

export type ImportRow = Partial<Record<(typeof IMPORT_COLUMNS)[number], string>>;

/**
 * Parse CSV text (RFC 4180: commas, double-quoted fields, "" for a quote, CRLF or LF) into rows keyed
 * by the header line. Column names are matched without regard to case, spaces or underscores, so
 * "Place class" and "place_class" both mean placeClass. Blank lines are skipped. A file whose header line
 * has semicolons and no commas is read with ";" between fields: Excel saves CSV that way where the comma
 * is the decimal mark (Russian and most European settings).
 */
export function parseCsv(text: string): ImportRow[] {
  const records: string[][] = [];
  // The file line each kept record starts on, so an error names the line a person sees in their editor
  // even after blank lines or a quoted note that runs over several lines.
  const startLines: number[] = [];
  let line = 1;
  let recordLine = 1;
  let field = "";
  let record: string[] = [];
  let quoted = false;
  let i = 0;
  const src = text.replace(/^﻿/, "");
  const sep = delimiterOf(src);
  const endRecord = () => {
    record.push(field);
    field = "";
    if (record.length > 1 || record[0]!.trim() !== "") (records.push(record), startLines.push(recordLine));
    record = [];
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (ch === '"') { quoted = false; i++; continue; }
      if (ch === "\n" || (ch === "\r" && src[i + 1] !== "\n")) line++;
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === "") { quoted = true; i++; continue; }
    if (ch === sep) { record.push(field); field = ""; i++; continue; }
    if (ch === "\r" && src[i + 1] === "\n") { endRecord(); i += 2; recordLine = ++line; continue; }
    if (ch === "\n" || ch === "\r") { endRecord(); i++; recordLine = ++line; continue; }
    field += ch;
    i++;
  }
  if (quoted) throw new HrvstError("the CSV has an unclosed quote");
  if (field !== "" || record.length) endRecord();
  if (!records.length) throw new HrvstError("the CSV is empty");

  const known = new Map(IMPORT_COLUMNS.map((c) => [squash(c), c]));
  const header = records[0]!.map((name) => {
    const column = known.get(squash(name));
    if (!column) throw new HrvstError(`unknown column "${name.trim().slice(0, 40)}"; use ${IMPORT_COLUMNS.join(", ")}`);
    return column;
  });
  if (new Set(header).size !== header.length) throw new HrvstError("a column appears twice");
  if (!header.includes("note")) throw new HrvstError("the CSV needs a note column");
  const rows = records.slice(1).map((values, n) => {
    if (values.length > header.length) throw new HrvstError(`line ${startLines[n + 1]} has more fields than the header`);
    const row: ImportRow = {};
    header.forEach((column, k) => {
      const value = (values[k] ?? "").trim();
      if (value) row[column] = value;
    });
    return row;
  });
  if (rows.length > IMPORT_MAX_ROWS) throw new HrvstError(`at most ${IMPORT_MAX_ROWS} rows in one import`);
  return rows;
}

/** "," unless the header line (the first that is not blank; outside quotes) has semicolons and no commas. */
function delimiterOf(src: string): "," | ";" {
  let quoted = false;
  let started = false;
  let commas = 0;
  let semicolons = 0;
  for (const ch of src) {
    if (ch === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (ch === "\n" || ch === "\r") {
      // Only the header decides: a one-column file ("note") must not take a semicolon typed in a note.
      if (started) break;
    } else if (ch === ",") commas++;
    else if (ch === ";") semicolons++;
    if (ch.trim()) started = true;
  }
  return semicolons && !commas ? ";" : ",";
}

const squash = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "");
