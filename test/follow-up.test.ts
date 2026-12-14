import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

function first(s: HrvstBackend) {
  const cap = s.capture({
    owner: "cid:a",
    note: "Pothole in the cycle lane, about a hand deep.",
    placeLabel: "Cycle lane, Mira st",
    placeClass: "street",
    category: "hazard",
    severity: 4,
    tags: ["road", "cycling"],
    area: { lat: 55.7558, lon: 37.6173 },
  });
  const packet = s.refine(cap.id).packet!;
  s.decide(packet.id, "list", 30, "cid:a");
  return packet;
}

test("a follow-up inherits the place and joins the thread of the first packet", () => {
  const s = new HrvstBackend();
  const p1 = first(s);
  const c2 = s.followUp(p1.id, { note: "Still there, now wider.", status: "worse", severity: 5 }, "cid:a");
  assert.deepEqual([c2.placeLabel, c2.placeClass, c2.category, c2.tags, c2.severity], ["Cycle lane, Mira st", "street", "hazard", ["road", "cycling"], 5]);
  assert.deepEqual(c2.area, p1.area, "the area comes along, already coarse");
  assert.deepEqual(c2.followsUp, { packetId: p1.id, status: "worse", thread: p1.id });

  const p2 = s.refine(c2.id).packet!;
  assert.deepEqual(p2.followsUp, c2.followsUp);
  const c3 = s.followUp(p2.id, { note: "Patched this morning.", status: "fixed" }, "cid:a");
  assert.equal(c3.followsUp!.thread, p1.id, "a follow-up of a follow-up stays in the first thread");
  assert.equal(c3.severity, undefined, "a fixed fault need not carry the old urgency");
  const p3 = s.refine(c3.id).packet!;
  s.decide(p2.id, "list", 30, "cid:a");
  s.decide(p3.id, "list", 30, "cid:a");

  const listings = s.market({ thread: p3.id });
  assert.deepEqual(listings.map((l) => l.id).sort(), [p1.id, p2.id, p3.id].sort(), "any packet of a thread finds the whole thread");
  for (const l of listings) assert.deepEqual([l.thread, l.threadSize], [p1.id, 3]);
  assert.deepEqual(listings.map((l) => l.followUp ?? null).sort(), ["fixed", "worse", null].sort());
  assert.ok(p3.quality > 0, "a follow-up is a packet like any other");
});

test("only the owner can follow up, with a known status, and not after deleting", () => {
  const s = new HrvstBackend();
  const p1 = first(s);
  assert.throws(() => s.followUp(p1.id, { note: "Seen it too.", status: "same" }, "cid:b"), /owner/);
  assert.throws(() => s.followUp(p1.id, { note: "Hmm.", status: "gone" as never }, "cid:a"), /status must be one of same, better, worse, fixed/);
  assert.throws(() => s.followUp(p1.id, { note: "   ", status: "same" }, "cid:a"), /note are required/);
  assert.throws(() => s.followUp("pkt_nope", { note: "x", status: "same" }, "cid:a"), /packet not found/);
  s.decide(p1.id, "delete", undefined, "cid:a");
  assert.throws(() => s.followUp(p1.id, { note: "Back again.", status: "same" }, "cid:a"), /was deleted/);
});

test("follow-ups survive a restart, and an erased packet drops out of the thread count", () => {
  const s = new HrvstBackend();
  const p1 = first(s);
  const p2 = s.refine(s.followUp(p1.id, { note: "Same as before.", status: "same" }, "cid:a").id).packet!;
  s.decide(p2.id, "list", 30, "cid:a");
  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(back.market({ thread: p1.id }).length, 2);
  assert.deepEqual(back.verifyChain().ok, true);

  s.decide(p1.id, "delete", undefined, "cid:a");
  const left = s.market({ thread: p1.id });
  assert.deepEqual(left.map((l) => [l.id, l.threadSize]), [[p2.id, 1]]);
});

test("threadSize counts only what the thread view would show, so History never overpromises", () => {
  const s = new HrvstBackend();
  const p1 = first(s);
  // A private follow-up: real, but not for sale and not a buyer's business.
  const kept = s.refine(s.followUp(p1.id, { note: "Noted for myself.", status: "same" }, "cid:a").id).packet!;
  s.decide(kept.id, "keep", undefined, "cid:a");
  const listed = s.refine(s.followUp(kept.id, { note: "Wider now.", status: "worse" }, "cid:a").id).packet!;
  s.decide(listed.id, "list", 30, "cid:a");

  const market = s.market({});
  assert.deepEqual(market.map((l) => [l.threadSize]), [[2], [2]], "the private follow-up is not counted");
  assert.equal(s.market({ thread: listed.id }).length, 2, "the thread view shows exactly what the size promised");

  // A packet retired by expiry (or deletion) leaves both the count and the view together.
  const gone = s.refine(s.followUp(listed.id, { note: "Patched.", status: "fixed" }, "cid:a").id).packet!;
  s.decide(gone.id, "delete", undefined, "cid:a");
  assert.deepEqual(s.market({}).map((l) => l.threadSize), [2, 2]);
});

test("POST /v1/packets/:id/follow-up and ?thread= on the market", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = { authorization: "Bearer svc", "content-type": "application/json" };
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  try {
    const cap = await (await post("/v1/captures", { owner: "cid:fu", note: "Street light out by the school gate.", placeLabel: "School gate", placeClass: "street" })).json();
    const { packet } = await (await post(`/v1/captures/${cap.id}/refine`, {})).json();
    await post(`/v1/packets/${packet.id}/decide`, { action: "list", priceCredits: 20 });

    const res = await post(`/v1/packets/${packet.id}/follow-up`, { note: "Working again tonight.", status: "fixed", tags: "lighting" });
    assert.equal(res.status, 201);
    const later = await res.json();
    assert.deepEqual([later.followsUp.status, later.tags, later.placeLabel], ["fixed", ["lighting"], "School gate"]);
    assert.equal((await post(`/v1/packets/${packet.id}/follow-up`, { note: "x", status: "meh" })).status, 400);

    // The same follow-up sent again (its reply was lost) is answered with the first one, not copied.
    const again = { note: "Out again.", status: "worse", clientRef: "followref-0001" };
    const sent = await post(`/v1/packets/${packet.id}/follow-up`, again);
    assert.equal(sent.status, 201);
    const resent = await post(`/v1/packets/${packet.id}/follow-up`, again);
    assert.equal(resent.status, 200);
    assert.equal((await resent.json()).id, (await sent.json()).id);
    assert.equal((await post(`/v1/packets/${packet.id}/follow-up`, { ...again, clientRef: "short" })).status, 400);
    // A ref already used for something else is refused rather than answered with that capture.
    await post("/v1/captures", { owner: "cid:fu", note: "Bench broken.", placeLabel: "Park", placeClass: "street", clientRef: "captureref-0001" });
    assert.equal((await post(`/v1/packets/${packet.id}/follow-up`, { ...again, clientRef: "captureref-0001" })).status, 409);

    const market = await (await fetch(`${base}/v1/market?thread=${packet.id}`, { headers: auth })).json();
    assert.deepEqual(market.map((l: { id: string }) => l.id), [packet.id]);
    assert.equal((await fetch(`${base}/v1/market?thread=../../etc`, { headers: auth })).status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("a follow-up's clientRef still matches after a restart", () => {
  const s = new HrvstBackend();
  const p1 = first(s);
  const input = { note: "Wider now.", status: "worse" as const, clientRef: "followref-0002" };
  const sent = s.followUp(p1.id, input, "cid:a");
  const restored = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(restored.followUp(p1.id, input, "cid:a").id, sent.id);
  assert.equal(restored.captures.size, s.captures.size);
});
