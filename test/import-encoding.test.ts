import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseCsv } from "../src/bulk.ts";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
const start = APP.indexOf("  const decodeImport = ");
const end = APP.indexOf("  /** A place label;", start);
const decodeImport = new Function(`${APP.slice(start, end)}; return decodeImport;`)() as (bytes: ArrayBuffer | Uint8Array, lang: string) => string;

/** The bytes Excel writes in the Russian code page: ASCII as is, А-я from 0xC0, Ё and ё apart. */
const cp1251 = (s: string) =>
  Uint8Array.from([...s], (ch) => {
    const c = ch.codePointAt(0)!;
    if (c < 128) return c;
    if (c >= 0x410 && c <= 0x44f) return c - 0x410 + 0xc0;
    if (ch === "Ё") return 0xa8;
    if (ch === "ё") return 0xb8;
    throw new Error(`not in this table: ${ch}`);
  });
/** Western code page text: every character used here has its Latin-1 byte. */
const cp1252 = (s: string) => Uint8Array.from([...s], (ch) => ch.charCodeAt(0));

const CSV = "note;placeLabel\r\nЯма у входа, и ещё мусор в урне;Остановка Ёлки\r\n";

test("an import file saved by Excel in the Russian code page is read as Russian, whatever the page language", () => {
  for (const lang of ["ru", "en"]) {
    assert.equal(decodeImport(cp1251(CSV), lang), CSV, lang);
  }
  assert.deepEqual(parseCsv(decodeImport(cp1251(CSV), "en")), [{ note: "Яма у входа, и ещё мусор в урне", placeLabel: "Остановка Ёлки" }]);
});

test("western code page text is not turned into Cyrillic", () => {
  const text = "note\nLa porte est cassée, créée hier près du café. Straße gesperrt.\n";
  assert.equal(decodeImport(cp1252(text), "en"), text);
});

test("UTF-8 with or without a byte-order mark, and UTF-16 in either order, are read as they are", () => {
  const text = "note\tseverity\nМусор é 🗑\t3\n";
  const utf8 = new TextEncoder().encode(text);
  assert.equal(decodeImport(utf8, "en"), text);
  assert.equal(decodeImport(Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8]), "ru"), text);
  const le = Buffer.from(`﻿${text}`, "utf16le");
  assert.equal(decodeImport(Uint8Array.from(le), "en"), text);
  assert.equal(decodeImport(Uint8Array.from(Buffer.from(le).swap16()), "en"), text);
  assert.equal(decodeImport(utf8.slice().buffer, "en"), text, "an ArrayBuffer, as File.arrayBuffer() gives");
});
