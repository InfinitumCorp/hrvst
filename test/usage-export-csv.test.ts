import assert from "node:assert/strict";
import test from "node:test";
import { usageEventsCsv } from "../src/export-csv.ts";
import { UsageLedger } from "../src/usage.ts";

// A person's kept events for one app as a spreadsheet. Same rows as the JSON export, one line per event.

test("the CSV has a header and one line per kept event, oldest first", () => {
  const u = new UsageLedger();
  const now = Date.parse("2026-12-05T10:00:00Z");
  u.grant("cid:ada", "veil", now);
  u.record("cid:ada", "veil", [{ name: "connect" }, { name: "connect", props: { region: "ru" } }], now);
  const out = u.exportApp("cid:ada", "veil", now);
  const lines = usageEventsCsv(out.events).trimEnd().split("\r\n");
  assert.equal(lines[0], "app,name,at,props");
  assert.equal(lines.length, 1 + out.events.length);
  assert.ok(lines.slice(1).every((l) => l.startsWith("veil,connect,")));
});

test("props are JSON in one cell, with commas and quotes escaped", () => {
  const csv = usageEventsCsv([{ app: "veil", name: "search", at: "2026-12-05T10:00:00.000Z", props: { note: 'a, "b"' } }]);
  assert.equal(csv.split("\r\n")[1], 'veil,search,2026-12-05T10:00:00.000Z,"{""note"":""a, \\""b\\""""}"');
});

test("a formula-looking value cannot run in a spreadsheet", () => {
  const csv = usageEventsCsv([{ app: "veil", name: "=HYPERLINK(\"x\")", at: "2026-12-05T10:00:00.000Z" }]);
  assert.ok(csv.split("\r\n")[1].includes("'=HYPERLINK"), "a leading = is prefixed with an apostrophe");
});

test("a bare numeric props value stays a number, not apostrophe-prefixed text", () => {
  const csv = usageEventsCsv([{ app: "veil", name: "temp", at: "2026-12-05T10:00:00.000Z", props: -5 }]);
  assert.equal(csv.split("\r\n")[1], "veil,temp,2026-12-05T10:00:00.000Z,-5");
});

test("an app the person never used gives only the header", () => {
  const u = new UsageLedger();
  const out = u.exportApp("cid:nobody", "veil");
  assert.equal(usageEventsCsv(out.events), "app,name,at,props\r\n");
});

test("a string props value that looks like a formula is JSON-quoted, so it cannot run as one", () => {
  const csv = usageEventsCsv([{ app: "veil", name: "note", at: "2026-12-05T10:00:00.000Z", props: "=1+1" }]);
  const cell = csv.trimEnd().split("\r\n")[1]!.split(",").slice(3).join(",");
  assert.equal(cell, '"""=1+1"""', "JSON.stringify wraps the text in quotes, so the cell starts with a quote, not =");
});

test("an event without props leaves that cell empty, and a formula-like name or app is defused", () => {
  const csv = usageEventsCsv([
    { app: "veil", name: "open", at: "2026-12-05T10:00:00.000Z" },
    { app: "=cmd", name: "@x", at: "2026-12-05T10:00:01.000Z", props: null },
  ]);
  assert.deepEqual(csv.trimEnd().split("\r\n"), [
    "app,name,at,props",
    "veil,open,2026-12-05T10:00:00.000Z,",
    "'=cmd,'@x,2026-12-05T10:00:01.000Z,",
  ]);
});
