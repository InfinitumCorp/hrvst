import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createCidVerifier } from "../src/cid.ts";
import { csvCell } from "../src/export-csv.ts";
import { createHrvstServer } from "../src/server.ts";

// Spreadsheet programs in many locales (Russian among them) split a .csv on ";" rather than ",".

test("text that a semicolon or tab split would turn into a formula is defused", () => {
  assert.equal(csvCell("queue;=HYPERLINK(1)"), "queue;'=HYPERLINK(1)");
  assert.equal(csvCell("a\t@SUM(A1);+1;-2"), "a\t'@SUM(A1);'+1;'-2");
  // A line break inside a quoted cell ends the row there too, because the quote is not at a field start.
  assert.equal(csvCell("note\r\n=1+1"), "\"note\r\n'=1+1\"");
  assert.equal(csvCell("\n=1+1"), "\"'\n'=1+1\"");
});

test("ordinary punctuation is left as typed", () => {
  assert.equal(csvCell("milk; bread - 2"), "milk; bread - 2");
  assert.equal(csvCell("a=b, c+d"), '"a=b, c+d"');
});

test("over HTTP: every usage spreadsheet starts with a byte-order mark, so Cyrillic reads as UTF-8", async () => {
  const verify = createCidVerifier("https://id.example", async () =>
    new Response(JSON.stringify({ cid: "cid:csv", username: "csv" }), { status: 200 }));
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    for (const [path, token] of [
      ["/v1/harvest/dashboard.csv", "svc"],
      ["/v1/harvest/daily.csv?app=veil", "svc"],
      ["/v1/harvest/overview.csv?app=veil", "svc"],
      ["/v1/usage/export.csv?app=veil", "person"],
    ] as const) {
      const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get("content-type") ?? "", /^text\/csv/, path);
      assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="hrvst-[\w-]+\.csv"$/, path);
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], path);
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("csvCell guards non-finite numbers and bigints that String() would turn into formula-looking text", () => {
  assert.equal(csvCell(Number.NEGATIVE_INFINITY), "'-Infinity");
  assert.equal(csvCell(Number.NaN), "NaN");
  assert.equal(csvCell(-5n), "'-5");
});

test("csvCell writes objects as JSON and dates as ISO, never [object Object]", () => {
  assert.equal(csvCell({ a: 1 }), '"{""a"":1}"');
  assert.equal(csvCell(new Date(Date.UTC(2026, 0, 2))), "2026-01-02T00:00:00.000Z");
  assert.equal(csvCell(new Date(NaN)), "");
  assert.equal(csvCell(["x", "y"]), '"x,y"');
});

test("csvCell does not throw on a Symbol or an array holding one", () => {
  assert.equal(csvCell([Symbol("x")]), "");
  assert.equal(csvCell(Symbol("x")), "Symbol(x)");
});

test("csvCell writes arrays holding objects as JSON, not [object Object]", () => {
  assert.equal(csvCell([{ a: 1 }, "x"]), '"[{""a"":1},""x""]"');
});

test("csvCell keeps bigints nested inside objects instead of dropping the whole cell", () => {
  assert.equal(csvCell({ n: 5n }), '"{""n"":""5""}"');
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.equal(csvCell(loop), "");
});

test("usageEventsCsv does not throw on props JSON.stringify cannot handle", async () => {
  const { usageEventsCsv } = await import("../src/export-csv.ts");
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  const out = usageEventsCsv([{ app: "a", name: "n", at: "t", props: { n: 5n } }, { app: "a", name: "n", at: "t", props: loop }, { app: "a", name: "n", at: "t", props: "x" }]);
  assert.equal(out.split("\r\n")[1], 'a,n,t,"{""n"":""5""}"');
  assert.equal(out.split("\r\n")[2], "a,n,t,");
  assert.equal(out.split("\r\n")[3], 'a,n,t,"""x"""');
});

test("csvCell never throws on hostile values (throwing toString/toJSON, proxies, null-prototype objects)", () => {
  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.a = 1;
  assert.equal(csvCell(nullProto), '"{""a"":1}"');
  assert.equal(csvCell({ toString() { throw new Error("x"); } }), "{}");
  assert.equal(csvCell({ toJSON() { throw new Error("x"); } }), "");
  assert.equal(csvCell(new Proxy({}, { get() { throw new Error("p"); } })), "");
  assert.equal(csvCell(Object.create(null)), "{}");
  assert.equal(csvCell(-0), "0");
});

test("toCsv joins cells with commas, ends every line with CRLF, and escapes header cells too", async () => {
  const { toCsv } = await import("../src/export-csv.ts");
  assert.equal(toCsv(["a", "b,c"], [[1, "x\"y"], [null, undefined]]), 'a,"b,c"\r\n1,"x""y"\r\n,\r\n');
  assert.equal(toCsv(["only"], []), "only\r\n");
  assert.equal(toCsv(["=h"], [["=1+1"]]), "'=h\r\n'=1+1\r\n");
});

test("toCsv writes rows as given (a short row stays short) and a cell that is only a quote is escaped", async () => {
  const { toCsv } = await import("../src/export-csv.ts");
  assert.equal(toCsv(["a", "b"], [["x"], ['"']]), 'a,b\r\nx\r\n""""\r\n');
  assert.equal(csvCell(""), "");
});
