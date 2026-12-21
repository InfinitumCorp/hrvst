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
  assert.equal(csvCell(-3), "-3", "a real negative number stays a number (western longitude, frost)");
  assert.equal(csvCell(-73.98), "-73.98");
  assert.equal(csvCell("-3"), "'-3", "the same characters typed as text are still guarded");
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

test("purchasesFor walks the proof chain once, and each purchase matches its single delivery", () => {
  const s = new HrvstBackend();
  s.credit("cid:bob", 5000, "top up");
  for (let i = 0; i < 30; i++) {
    const cap = s.capture({ owner: "cid:ann", note: `Queue at till ${i}, a few people.`, placeLabel: "Shop", placeClass: "retail", category: "queue", facts: { people: i } });
    const p = s.refine(cap.id, false, "cid:ann").packet!;
    s.decide(p.id, "list", 10, "cid:ann");
    s.license(p.id, "cid:bob");
  }
  const walks = { n: 0 };
  const proto = Object.getPrototypeOf(s) as { walkChain: () => unknown };
  const original = proto.walkChain;
  (s as unknown as { walkChain: () => unknown }).walkChain = function (this: unknown) {
    walks.n++;
    return original.call(this);
  };
  let finds = 0;
  const find = s.grants.find.bind(s.grants);
  s.grants.find = ((...args: Parameters<typeof find>) => (finds++, find(...args))) as typeof s.grants.find;
  const all = s.purchasesFor("cid:bob");
  assert.equal(finds, 0, "each grant is used as found, not searched for again among all grants");
  s.grants.find = find as typeof s.grants.find;
  assert.equal(walks.n, 1);
  assert.equal(all.length, 30);
  assert.ok(all.every((d) => d.check === "verified"));
  assert.deepEqual(all[7], s.delivery(all[7]!.grant.id, "cid:bob"));
});

test("purchasesCsv writes boolean facts as true/false and guards formula-like fact text", () => {
  const d = (facts: Record<string, boolean | number | string>) => ({
    grant: { id: "g1", packetId: "p1", issuedAt: "2026-01-01T00:00:00Z", terms: "t", priceCredits: 1 },
    packet: { id: "p1", placeLabel: "Shop", severity: 1, observedAt: "a", createdAt: "b", quality: 1, observation: "o", proof: "x", facts },
    check: "ok",
  }) as unknown as Parameters<typeof purchasesCsv>[0][number];
  const csv = purchasesCsv([d({ open: true, closed: false, note: "=HYPERLINK(1)", temp: -4 })]);
  const [header, row] = csv.trim().split("\r\n");
  assert.ok(header!.endsWith("fact:closed,fact:note,fact:open,fact:temp"));
  assert.ok(row!.endsWith("false,'=HYPERLINK(1),true,-4"));
});

test("purchasesCsv with no licences writes only the fixed header, and a standalone packet is its own thread", () => {
  const empty = purchasesCsv([]).trim().split("\r\n");
  assert.equal(empty.length, 1);
  assert.ok(empty[0]!.startsWith("grantId,packetId,issuedAt") && !empty[0]!.includes("fact:"));

  const s = new HrvstBackend();
  s.credit("cid:bob", 500, "top up");
  const cap = s.capture({ owner: "cid:ann", note: "Plain note", placeLabel: "Yard", placeClass: "retail" });
  const p = s.refine(cap.id, false, "cid:ann").packet!;
  s.decide(p.id, "list", 40, "cid:ann");
  s.license(p.id, "cid:bob");
  const row = purchasesCsv(s.purchasesFor("cid:bob")).trim().split("\r\n")[1]!;
  assert.ok(row.includes(`,other,`), "a packet without a category is written as other");
  assert.ok(row.includes(`,,${p.id},`), "no follow-up: the thread column is the packet itself");
});

test("a fact column named like an Object.prototype member is empty, not that member's source, for rows without it", () => {
  const mk = (id: string, facts: Record<string, unknown>) => ({
    grant: { id: `g-${id}`, packetId: id, issuedAt: "2026-01-01T00:00:00Z", terms: "t", priceCredits: 1 },
    packet: { id, placeLabel: "x", severity: 1, observedAt: "", createdAt: "", observation: "o", proof: "", quality: 1, facts },
    check: "ok",
  }) as never;
  const lines = purchasesCsv([mk("a", { toString: "yes" }), mk("b", { other: 1 })]).trim().split("\r\n");
  assert.match(lines[0]!, /fact:other,fact:toString$/);
  assert.match(lines[1]!, /,,yes$/);
  assert.match(lines[2]!, /,1,$/);
});

test("an own fact named __proto__ becomes its own column, and an object-valued fact is written as JSON", () => {
  const facts = JSON.parse('{"__proto__":"p","box":{"a":1,"b":"x,y"}}');
  const d = {
    grant: { id: "g", packetId: "p1", issuedAt: "2026-01-01T00:00:00Z", terms: "t", priceCredits: 1 },
    packet: { id: "p1", placeLabel: "x", severity: 1, observedAt: "", createdAt: "", observation: "o", proof: "", quality: 1, facts },
    check: "ok",
  } as never;
  const lines = purchasesCsv([d]).trim().split("\r\n");
  assert.match(lines[0]!, /fact:__proto__,fact:box$/);
  assert.ok(lines[1]!.endsWith(',p,"{""a"":1,""b"":""x,y""}"'), lines[1]);
});

test("a fact key with a comma, quote or formula character is quoted in the header and cannot run as a formula", () => {
  const facts = { 'a,"b"': "=1+1", "=cmd": "-5" };
  const d = {
    grant: { id: "g", packetId: "p1", issuedAt: "2026-01-01T00:00:00Z", terms: "t", priceCredits: 1 },
    packet: { id: "p1", placeLabel: "x", severity: 1, observedAt: "", createdAt: "", observation: "o", proof: "", quality: 1, facts },
    check: "ok",
  } as never;
  const lines = purchasesCsv([d]).trim().split("\r\n");
  assert.ok(lines[0]!.endsWith(',fact:=cmd,"fact:a,""b"""'), lines[0]);
  assert.ok(lines[1]!.endsWith(",'-5,'=1+1"), lines[1]);
});

test("purchasesCsv: a fact present on only some licences leaves the other rows' cell empty, and a multi-line fact stays in one quoted cell", () => {
  const d = (id: string, facts?: Record<string, string>) => ({
    grant: { id, packetId: id, issuedAt: "2026-01-01T00:00:00Z", terms: "t", priceCredits: 1 },
    packet: { id, placeLabel: "Shop", severity: 1, observedAt: "a", createdAt: "b", quality: 1, observation: "o", proof: "x", ...(facts ? { facts } : {}) },
    check: "ok",
  }) as unknown as Parameters<typeof purchasesCsv>[0][number];
  const csv = purchasesCsv([d("g1", { note: "line1\nline2" }), d("g2")]);
  const [header, ...rest] = csv.split("\r\n");
  assert.ok(header!.endsWith(",fact:note"));
  assert.ok(rest[0]!.includes('ok,"line1\nline2"') || csv.includes('"line1\nline2"'));
  const last = rest.filter(Boolean).at(-1)!;
  assert.ok(last.startsWith("g2,g2,") && last.endsWith(",ok,"), "the row without the fact ends in an empty cell");
});
