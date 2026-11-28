import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { CHECKLISTS } from "../src/checklists.ts";

const base = { owner: "cid:ann", note: "Long queue at the tills, two of six open.", placeLabel: "Supermarket", placeClass: "retail" as const };

test("checklist answers are checked against the category's fields", () => {
  const s = new HrvstBackend();
  const c = s.capture({ ...base, category: "queue", facts: { people: 14, openCounters: 2, waitMinutes: "" as unknown as number } });
  assert.deepEqual(c.facts, { people: 14, openCounters: 2 }, "an empty answer is simply left out");
  const bad: Array<[Record<string, unknown>, RegExp, string?]> = [
    [{ people: 2.5 }, /whole number/],
    [{ people: -1 }, /from 0 to 1000/],
    [{ people: "14" }, /from 0 to 1000/],
    [{ stepFree: true }, /not on the queue checklist/],
  ];
  for (const [facts, error] of bad) assert.throws(() => s.capture({ ...base, category: "queue", facts: facts as never }), error);
  assert.throws(() => s.capture({ ...base, facts: { people: 3 } }), /has no checklist/, "no category means no checklist");
  assert.throws(() => s.capture({ ...base, category: "accessibility", facts: { stepFree: "yes" } as never }), /true or false/);
  assert.throws(() => s.capture({ ...base, category: "hazard", facts: { kind: "lava" } }), /one of trip/);
  assert.throws(() => s.capture({ ...base, category: "queue", facts: [1] as never }), /must be an object/);
});

test("text answers go through the privacy filter, numbers keep two decimals", () => {
  const s = new HrvstBackend();
  const c = s.capture({ ...base, category: "price", facts: { item: "Milk, call 555-123-4567", price: 89.999, currency: "RUB", unit: "litre" } });
  assert.equal(c.facts!.item, "Milk, call [phone]");
  assert.equal(c.facts!.price, 90);
  assert.throws(() => s.capture({ ...base, category: "price", facts: { unit: "x".repeat(21) } }), /longer than 20/);
});

test("facts travel to the packet, show as field names on the market, values only with the licence", () => {
  const s = new HrvstBackend();
  s.credit("cid:bob", 500, "top up");
  const plain = s.capture({ ...base, category: "queue" });
  const rich = s.capture({ ...base, category: "queue", facts: { people: 20, openCounters: 2, waitMinutes: 15 } });
  const p1 = s.refine(plain.id, false, "cid:ann").packet!;
  const p2 = s.refine(rich.id, false, "cid:ann").packet!;
  assert.ok(p2.quality > p1.quality, "a filled checklist raises quality");
  s.decide(p1.id, "list", 40, "cid:ann");
  s.decide(p2.id, "list", 40, "cid:ann");
  const listing = s.market().find((l) => l.id === p2.id)!;
  assert.deepEqual(listing.facts, ["people", "openCounters", "waitMinutes"]);
  assert.ok(!JSON.stringify(s.market()).includes("\"people\":20"), "no values before paying");
  assert.deepEqual(s.market({ fact: "waitMinutes" }).map((l) => l.id), [p2.id]);
  const grant = s.license(p2.id, "cid:bob");
  assert.deepEqual(s.delivery(grant.id, "cid:bob").packet.facts, { people: 20, openCounters: 2, waitMinutes: 15 });
});

test("erasing drops the facts unless a buyer holds a licence; follow-ups bring their own", () => {
  const s = new HrvstBackend();
  s.credit("cid:bob", 500, "top up");
  const a = s.refine(s.capture({ ...base, category: "queue", facts: { people: 9 } }).id, false, "cid:ann").packet!;
  const b = s.refine(s.capture({ ...base, note: "Another queue somewhere else today.", category: "queue", facts: { people: 4 } }).id, false, "cid:ann").packet!;
  s.decide(b.id, "list", 40, "cid:ann");
  s.license(b.id, "cid:bob");
  s.decide(a.id, "keep", undefined, "cid:ann");
  const next = s.followUp(a.id, { note: "Shorter now, four tills open.", status: "better", facts: { people: 3, openCounters: 4 } }, "cid:ann");
  assert.deepEqual(next.facts, { people: 3, openCounters: 4 });
  assert.equal(next.category, "queue");
  const bare = s.followUp(a.id, { note: "Looked again, about the same.", status: "same" }, "cid:ann");
  assert.equal(bare.facts, undefined, "an earlier checklist is not copied forward");
  s.decide(a.id, "delete", undefined, "cid:ann");
  s.decide(b.id, "delete", undefined, "cid:ann");
  assert.equal(s.packets.get(a.id)!.facts, undefined);
  assert.deepEqual(s.packets.get(b.id)!.facts, { people: 4 }, "the licensed copy stays for its buyer");
  assert.equal(s.captures.get(s.packets.get(b.id)!.captureId)!.facts, undefined);
});

test("GET /v1/checklists lists the fields; POST /v1/captures takes facts; market filters by fact", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const headers = { authorization: "Bearer svc", "content-type": "application/json" };
  try {
    const lists = await (await fetch(`${root}/checklists`, { headers })).json();
    assert.deepEqual(lists, JSON.parse(JSON.stringify(CHECKLISTS)));
    const made = await fetch(`${root}/captures`, { method: "POST", headers, body: JSON.stringify({ ...base, owner: "cid:retail", category: "accessibility", facts: { stepFree: false, steps: 3 } }) });
    assert.equal(made.status, 201);
    assert.deepEqual((await made.json()).facts, { stepFree: false, steps: 3 });
    const refused = await fetch(`${root}/captures`, { method: "POST", headers, body: JSON.stringify({ ...base, owner: "cid:retail", category: "accessibility", facts: { steps: 1000 } }) });
    assert.equal(refused.status, 400);
    assert.equal((await fetch(`${root}/market?fact=steps`, { headers })).status, 200);
    assert.equal((await fetch(`${root}/market?fact=shoeSize`, { headers })).status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
