import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { csvCell, purchasesCsv } from "../src/export-csv.ts";

test("cells are quoted when needed and never run as spreadsheet formulas", () => {
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell('say "hi", then go'), '"say ""hi"", then go"');
  assert.equal(csvCell("two\nlines"), '"two\nlines"');
  for (const risky of ["=HYPERLINK(\"x\")", "+1+1", "-2", "@SUM(A1)"]) assert.equal(csvCell(risky).replace(/^"/, "")[0], "'", risky);
  assert.equal(csvCell(undefined), "");
  assert.equal(csvCell(false), "false");
  assert.equal(csvCell(-3), "-3", "a number HRVST wrote cannot carry a formula; only text is guarded");
});

test("one row per licence, with checklist answers as fact columns", () => {
  const s = new HrvstBackend();
  s.credit("cid:bob", 500, "top up");
  const mk = (note: string, category: "queue" | "price", facts: Record<string, number | string>) => {
    const cap = s.capture({ owner: "cid:ann", note, placeLabel: "Магазин, касса", placeClass: "retail", category, facts });
    const p = s.refine(cap.id, false, "cid:ann").packet!;
    s.decide(p.id, "list", 40, "cid:ann");
    return s.license(p.id, "cid:bob");
  };
  mk("Очередь 12 человек, =2 кассы", "queue", { people: 12 });
  mk("Milk price checked", "price", { price: 89.5, currency: "RUB" });
  const csv = purchasesCsv(s.purchasesFor("cid:bob"));
  const lines = csv.trim().split("\r\n");
  assert.equal(lines.length, 3);
  const header = lines[0]!.split(",");
  assert.deepEqual(header.slice(-3), ["fact:currency", "fact:people", "fact:price"]);
  assert.ok(lines[1]!.includes('"Магазин, касса"'));
  assert.ok(!lines.some((l) => l.includes("cid:ann")), "the contributor stays anonymous");
  const rows = csv.trim().split("\r\n").slice(1).map((l) => l.split(",").slice(-3));
  assert.deepEqual(rows, [["", "12", ""], ["RUB", "", "89.5"]]);
  assert.equal(s.purchasesFor("cid:ann").length, 0);
});

test("GET /v1/grants/export.csv answers text/csv with a BOM for the signed-in licensee", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/grants/export.csv`;
  try {
    const res = await fetch(`${root}?licensee=cid:nobody`, { headers: { authorization: "Bearer svc" } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /^text\/csv/);
    assert.match(res.headers.get("content-disposition")!, /attachment/);
    const body = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual([...body.slice(0, 3)], [0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(body);
    assert.ok(text.includes("grantId,packetId"));
    assert.equal((await fetch(root, { headers: { authorization: "Bearer svc" } })).status, 400, "a service must name the licensee");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("numbers stay numbers: a negative longitude is not turned into text by the formula guard", () => {
  assert.equal(csvCell(-73.99), "-73.99");
  assert.equal(csvCell(0), "0");
  assert.equal(csvCell("-73.99"), "'-73.99", "typed text starting with - is still guarded");
  assert.equal(csvCell(Number.NaN), "NaN");
});
