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

test("a licence from a mission carries the contributor's answers as answer columns", () => {
  const s = new HrvstBackend();
  s.credit("cid:bob", 500, "top up");
  const mission = s.postMission({
    buyer: "cid:bob", title: "Queues", brief: "", rewardCredits: 30, placeClass: "retail",
    questions: [{ text: "Tills open?", kind: "number" }, { text: "Self-checkout working?", kind: "yesno", required: false }],
  });
  const cap = s.capture({ owner: "cid:ann", note: "Long queue at the tills.", placeLabel: "Shop", placeClass: "retail" });
  const p = s.refine(cap.id, false, "cid:ann").packet!;
  s.decide(p.id, "keep", undefined, "cid:ann");
  s.claimMission(mission.id, "cid:ann");
  s.submitMission(mission.id, p.id, "cid:ann", { q1: 2 });
  s.acceptMission(mission.id, "cid:bob");
  // A plain licence alongside it has no answers.
  const other = s.refine(s.capture({ owner: "cid:ann", note: "Short queue.", placeLabel: "Shop", placeClass: "retail" }).id, false, "cid:ann").packet!;
  s.decide(other.id, "list", 10, "cid:ann");
  s.license(other.id, "cid:bob");
  const lines = purchasesCsv(s.purchasesFor("cid:bob")).trim().split("\r\n");
  assert.deepEqual(lines[0]!.split(",").slice(-2), ["answer:Self-checkout working?", "answer:Tills open?"]);
  assert.deepEqual(lines[1]!.split(",").slice(-2), ["", "2"], "the skipped question is empty");
  assert.deepEqual(lines[2]!.split(",").slice(-2), ["", ""]);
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
