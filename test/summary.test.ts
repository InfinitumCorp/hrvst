import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { SUMMARY_PRICE_PER_PACKET, summarise } from "../src/summary.ts";

/** One listed queue packet with the given answers. */
function queue(s: HrvstBackend, owner: string, facts: Record<string, number>, placeLabel = "Supermarket tills") {
  const cap = s.capture({ owner, note: `Queue at the tills, ${facts.people ?? "some"} people waiting.`, placeLabel, placeClass: "retail", category: "queue", facts });
  const p = s.refine(cap.id, false, owner).packet!;
  s.decide(p.id, "list", 40, owner);
  return p;
}

test("summarise: medians, ranges and counts; figures only for fields enough packets answered", () => {
  const s = new HrvstBackend();
  const ps = [3, 9, 14, 5, 7].map((n, i) => queue(s, `cid:p${i % 3}`, { people: n, ...(i < 2 ? { waitMinutes: 10 } : {}) }));
  const sum = summarise("queue", ps);
  assert.deepEqual([sum.packets, sum.contributors], [5, 3]);
  const people = sum.fields.find((f) => f.key === "people")!;
  assert.deepEqual([people.answered, people.median, people.min, people.max], [5, 7, 3, 14]);
  const wait = sum.fields.find((f) => f.key === "waitMinutes")!;
  assert.deepEqual(wait, { key: "waitMinutes", kind: "number", answered: 2 }, "two answers: no figures");

  const a = new HrvstBackend();
  const access = ["a", "b", "c", "d", "e", "f"].map((o, i) => {
    const cap = a.capture({ owner: `cid:${o}`, note: "Entrance checked for access today.", placeLabel: "Library", placeClass: "public_building", category: "accessibility", facts: { stepFree: i < 2, ramp: i % 2 === 0 } });
    return a.refine(cap.id, false, `cid:${o}`).packet!;
  });
  const acc = summarise("accessibility", access);
  assert.equal(acc.fields.find((f) => f.key === "stepFree")!.yesShare, 0.33);
  assert.equal(acc.fields.find((f) => f.key === "ramp")!.yesShare, 0.5);
});

test("the offer is free and figure-less; buying needs 5 packets from 3 people and pays each contributor", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  queue(s, "cid:ann", { people: 4 });
  queue(s, "cid:ann", { people: 6 });
  queue(s, "cid:bob", { people: 12 });
  queue(s, "cid:bob", { people: 8 });
  let offer = s.summaryOffer({ category: "queue" }, "cid:buyer");
  assert.equal(offer.available, false);
  assert.match(offer.reason!, /at least 5 packets/);
  assert.throws(() => s.buySummary({ category: "queue" }, "cid:buyer"), /at least 5 packets from 3 people/);
  queue(s, "cid:ann", { people: 5 });
  assert.match(s.summaryOffer({ category: "queue" }, "cid:buyer").reason!, /at least 3 people/);
  queue(s, "cid:cat", { people: 20 }, "Pharmacy");
  offer = s.summaryOffer({ category: "queue" }, "cid:buyer");
  assert.deepEqual([offer.available, offer.packets, offer.contributors, offer.priceCredits], [true, 6, 3, 6 * SUMMARY_PRICE_PER_PACKET]);
  assert.ok(!JSON.stringify(offer).includes("median"), "no figures before paying");

  const before = { ann: s.balance("cid:ann"), bob: s.balance("cid:bob"), cat: s.balance("cid:cat") };
  const { summary, priceCredits } = s.buySummary({ category: "queue" }, "cid:buyer");
  assert.equal(priceCredits, 24);
  assert.equal(summary.fields.find((f) => f.key === "people")!.median, 7);
  assert.equal(s.balance("cid:buyer"), 1000 - 24);
  const per = Math.floor((24 - Math.round(24 * 0.15)) / 6);
  assert.deepEqual([s.balance("cid:ann") - before.ann, s.balance("cid:bob") - before.bob, s.balance("cid:cat") - before.cat], [3 * per, 2 * per, per]);
  const line = s.snapshotFor("cid:ann").activity!.find((a: { kind: string }) => a.kind === "summary_sold")!;
  assert.equal(line.credits, 3 * per);
  assert.ok(!JSON.stringify(line).includes("cid:buyer"));

  assert.equal(s.summaryOffer({ category: "queue", q: "pharmacy" }).packets, 1, "the market search narrows it");
  assert.throws(() => s.summaryOffer({}), /category that has a checklist/);
  assert.throws(() => s.summaryOffer({ category: "other" }), /category that has a checklist/);
});

test("a buyer's own packets are left out of their summary", () => {
  const s = new HrvstBackend();
  s.credit("cid:ann", 1000, "top up");
  for (const [o, n] of [["cid:ann", 1], ["cid:ann", 2], ["cid:bob", 3], ["cid:cat", 4], ["cid:dan", 5], ["cid:eve", 6]] as const) queue(s, o, { people: n });
  assert.equal(s.summaryOffer({ category: "queue" }, "cid:ann").packets, 4);
  assert.equal(s.summaryOffer({ category: "queue" }, "cid:zed").packets, 6);
});

test("GET /v1/summaries and POST /v1/summaries/buy", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const headers = { authorization: "Bearer svc", "content-type": "application/json" };
  try {
    const offer = await (await fetch(`${root}/summaries?category=queue`, { headers })).json();
    assert.equal(typeof offer.available, "boolean");
    assert.equal((await fetch(`${root}/summaries`, { headers })).status, 400);
    const buy = await fetch(`${root}/summaries/buy?category=queue`, { method: "POST", headers, body: JSON.stringify({ buyer: "cid:retail" }) });
    assert.ok([201, 409].includes(buy.status), `got ${buy.status}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("summarise: price figures use one currency, never a median across roubles and dollars", () => {
  const s = new HrvstBackend();
  const priced = (owner: string, price: number, currency?: string) => {
    const cap = s.capture({ owner, note: "Price of milk on the shelf today.", placeLabel: "Corner shop", placeClass: "retail", category: "price", facts: { price, ...(currency ? { currency } : {}) } });
    return s.refine(cap.id, false, owner).packet!;
  };
  const ps = [
    priced("cid:a", 90, "RUB"), priced("cid:b", 100, "RUB"), priced("cid:c", 110, "RUB"), priced("cid:a", 95, "RUB"), priced("cid:b", 105, "RUB"),
    priced("cid:c", 1.2, "USD"), priced("cid:a", 1.1, "EUR"), priced("cid:b", 5000, "other"), priced("cid:c", 3),
  ];
  const f = summarise("price", ps).fields.find((x) => x.key === "price")!;
  assert.deepEqual([f.currency, f.answered, f.median, f.min, f.max], ["RUB", 5, 100, 90, 110]);
  const cur = summarise("price", ps).fields.find((x) => x.key === "currency")!;
  assert.deepEqual(cur.options, { RUB: 5, USD: 1, EUR: 1, other: 1 });

  const unnamed = [1, 2, 3, 4, 5].map((n, i) => priced(`cid:u${i}`, n));
  const u = summarise("price", unnamed).fields.find((x) => x.key === "price")!;
  assert.deepEqual([u.currency, u.answered, u.median], [undefined, 5, 3], "no currency named: all prices, as before");

  const others = [10, 20, 30, 40, 50].map((n, i) => priced(`cid:o${i}`, n * 1000, "other"));
  const o = summarise("price", others).fields.find((x) => x.key === "price")!;
  assert.deepEqual(o, { key: "price", kind: "number", answered: 0 }, "\"other\" prices may be different currencies: no median over them");
  const mixed = summarise("price", [...unnamed, ...others]).fields.find((x) => x.key === "price")!;
  assert.deepEqual([mixed.currency, mixed.answered, mixed.median, mixed.max], [undefined, 5, 3, 5], "unnamed prices are not mixed with \"other\" ones");
});

test("summarise: a field answered only by one or two people shows its count, not their values", () => {
  const s = new HrvstBackend();
  const ps = [
    ...[3, 4, 5, 6, 7].map((n) => queue(s, "cid:solo", { people: 1, waitMinutes: n })),
    queue(s, "cid:b", { people: 2 }),
    queue(s, "cid:c", { people: 3 }),
  ];
  const sum = summarise("queue", ps);
  assert.equal(sum.contributors, 3);
  assert.deepEqual(sum.fields.find((f) => f.key === "waitMinutes"), { key: "waitMinutes", kind: "number", answered: 5 });
  assert.equal(sum.fields.find((f) => f.key === "people")!.median, 1, "a field answered by three people still has figures");
});

test("a buyer cannot buy two summaries that differ by only a few packets (no subtracting one from the other)", () => {
  const s = new HrvstBackend();
  for (const b of ["cid:buyer", "cid:other"]) s.credit(b, 10_000, "top up");
  const owners = ["cid:a", "cid:b", "cid:c"];
  for (let i = 0; i < 6; i++) queue(s, owners[i % 3]!, { people: i + 1 });
  const victim = queue(s, "cid:victim", { people: 40 });
  const first = s.buySummary({ category: "queue" }, "cid:buyer");
  const paid = s.balance("cid:buyer");
  const again = s.buySummary({ category: "queue" }, "cid:buyer"); // the same packets again teach nothing new
  assert.equal(again.priceCredits, 0, "the same packets again (a double tap, a retry) are not charged twice");
  assert.equal(s.balance("cid:buyer"), paid);
  assert.deepEqual(again.summary, first.summary, "the buyer gets the figures they already paid for");
  assert.equal(s.summarySales.length, 1, "no second sale");
  s.decide(victim.id, "delete", undefined, "cid:victim");
  assert.throws(() => s.buySummary({ category: "queue" }, "cid:buyer"), /differs from one you bought recently by only 1 packet/);
  assert.doesNotThrow(() => s.buySummary({ category: "queue" }, "cid:other"), "checked per buyer");

  const reloaded = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.throws(() => reloaded.buySummary({ category: "queue" }, "cid:buyer"), /differs/, "the sale record survives a restart");
  assert.doesNotThrow(() => reloaded.buySummary({ category: "queue" }, "cid:buyer", Date.now() + 31 * 24 * 60 * 60 * 1000), "older than 30 days no longer counts");

  for (let i = 0; i < 5; i++) queue(s, owners[i % 3]!, { people: 2 });
  assert.doesNotThrow(() => s.buySummary({ category: "queue" }, "cid:buyer"), "5 or more packets different is allowed");
});

test("five packets added by one person cannot be subtracted out of two summaries (the difference also needs 3 people)", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 10_000, "top up");
  const owners = ["cid:a", "cid:b", "cid:c"];
  for (let i = 0; i < 6; i++) queue(s, owners[i % 3]!, { people: i + 1 });
  s.buySummary({ category: "queue" }, "cid:buyer");
  const target = [1, 2, 3, 4, 5].map((n) => queue(s, "cid:target", { people: 30 + n }));
  assert.throws(() => s.buySummary({ category: "queue" }, "cid:buyer"), /come from fewer than 3 people/);
  const reloaded = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.throws(() => reloaded.buySummary({ category: "queue" }, "cid:buyer"), /fewer than 3 people/, "after a restart too");

  // Packets that drop out are checked the same way, even once erased (their owner is kept in the sale record).
  const t = new HrvstBackend();
  t.credit("cid:buyer", 10_000, "top up");
  for (let i = 0; i < 6; i++) queue(t, owners[i % 3]!, { people: i + 1 });
  const gone = [1, 2, 3, 4, 5].map((n) => queue(t, "cid:target", { people: 30 + n }));
  t.buySummary({ category: "queue" }, "cid:buyer");
  for (const p of gone) t.decide(p.id, "delete", undefined, "cid:target");
  assert.throws(() => t.buySummary({ category: "queue" }, "cid:buyer"), /fewer than 3 people/);

  // A difference spread over three people is fine.
  queue(s, "cid:d", { people: 2 });
  queue(s, "cid:e", { people: 3 });
  assert.doesNotThrow(() => s.buySummary({ category: "queue" }, "cid:buyer"));
  assert.equal(target.length, 5);
});
