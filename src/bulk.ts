import { HrvstError } from "./domain.ts";

/** At most this many rows in one import. */
export const IMPORT_MAX_ROWS = 100;

/** The columns a CSV import understands. Others are refused, so a typo does not drop data silently. */
export const IMPORT_COLUMNS = ["note", "placeLabel", "placeClass", "category", "severity", "tags"] as const;

export type ImportRow = Partial<Record<(typeof IMPORT_COLUMNS)[number], string>>;

/**
 * Parse CSV text (RFC 4180: commas, double-quoted fields, "" for a quote, CRLF or LF) into rows keyed
 * by the header line. A header line separated by semicolons (Excel where the comma is the decimal sign,
 * as in Russia) or tabs (cells pasted from a spreadsheet) sets that separator instead. Column names are matched without regard to case, spaces or underscores, so
 * "Place class" and "place_class" both mean placeClass. Blank lines are skipped, and so are rows of empty
 * cells; a column with no name is ignored while it stays empty (spreadsheets save both after cells are cleared).
 */
export function parseCsv(text: string): ImportRow[] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  let i = 0;
  const src = text.replace(/^﻿/, "");
  // No column name holds a separator, so the header line says which one the file uses.
  // Found by position, not one pattern over the whole text: that took a minute on 190 KB of spaces.
  const first = src.search(/\S/);
  const headerLine = first < 0 ? "" : src.slice(first).split(/[\r\n]/, 1)[0]!;
  const separator = headerLine.includes(",") ? "," : headerLine.includes(";") ? ";" : headerLine.includes("\t") ? "\t" : ",";
  const endRecord = () => {
    record.push(field);
    field = "";
    if (record.some((value) => value.trim() !== "")) records.push(record);
    record = [];
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (ch === '"') { quoted = false; i++; continue; }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === "") { quoted = true; i++; continue; }
    if (ch === separator) { record.push(field); field = ""; i++; continue; }
    if (ch === "\r" && src[i + 1] === "\n") { endRecord(); i += 2; continue; }
    if (ch === "\n" || ch === "\r") { endRecord(); i++; continue; }
    field += ch;
    i++;
  }
  if (quoted) throw new HrvstError("the CSV has an unclosed quote");
  if (field !== "" || record.length) endRecord();
  if (!records.length) throw new HrvstError("the CSV is empty");

  const known = new Map(IMPORT_COLUMNS.map((c) => [squash(c), c]));
  const header = records[0]!.map((name, k) => {
    if (!name.trim()) {
      if (records.slice(1).some((values) => values[k]?.trim())) throw new HrvstError(`column ${k + 1} has values but no name`);
      return undefined;
    }
    const column = known.get(squash(name));
    if (!column) throw new HrvstError(`unknown column "${name.trim().slice(0, 40)}"; use ${IMPORT_COLUMNS.join(", ")}`);
    return column;
  });
  const named = header.filter((column) => column !== undefined);
  if (new Set(named).size !== named.length) throw new HrvstError("a column appears twice");
  if (!header.includes("note")) throw new HrvstError("the CSV needs a note column");
  const rows = records.slice(1).map((values, n) => {
    if (values.length > header.length) throw new HrvstError(`line ${n + 2} has more fields than the header`);
    const row: ImportRow = {};
    header.forEach((column, k) => {
      const value = (values[k] ?? "").trim();
      if (column && value) row[column] = value;
    });
    return row;
  });
  if (rows.length > IMPORT_MAX_ROWS) throw new HrvstError(`at most ${IMPORT_MAX_ROWS} rows in one import`);
  return rows;
}

const squash = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "");
