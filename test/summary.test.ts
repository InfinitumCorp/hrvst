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
  // Per person p0 4, p1 8, p2 14: the lowest and highest person are left out (8, 8), then kept on the
  // right side of the median (7), so neither 3 nor 14 shows.
  assert.deepEqual([people.answered, people.median, people.min, people.max], [5, 7, 7, 8]);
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
  // 24 credits: the platform keeps round(15%) = 4, and all 20 left go to contributors, about 20/6 per packet.
  const gains = [s.balance("cid:ann") - before.ann, s.balance("cid:bob") - before.bob, s.balance("cid:cat") - before.cat];
  assert.equal(gains[0]! + gains[1]! + gains[2]!, 20);
  for (const [gain, packets] of [[gains[0]!, 3], [gains[1]!, 2], [gains[2]!, 1]] as const) assert.ok(gain >= 3 * packets && gain <= 4 * packets);
  const line = s.snapshotFor("cid:ann").activity!.find((a: { kind: string }) => a.kind === "summary_sold")!;
  assert.equal(line.credits, gains[0]);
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
