import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, REMIND_MAX_DAYS } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

const DAY = 24 * 60 * 60 * 1000;

function packetOf(s: HrvstBackend, owner = "cid:ann") {
  const cap = s.capture({ owner, note: "Pothole by the crossing, about a metre wide.", placeLabel: "Crossing", placeClass: "street" });
  return s.refine(cap.id, false, owner).packet!;
}

test("a look-again reminder arrives once, when it is due, and only for its owner", () => {
  const s = new HrvstBackend();
  const p = packetOf(s);
  assert.throws(() => s.remindMe(p.id, 3, "cid:ann"), /keep or list/, "not on a draft");
  s.decide(p.id, "keep", undefined, "cid:ann");
  assert.throws(() => s.remindMe(p.id, 3, "cid:bob"), /owner/);
  for (const bad of [0, REMIND_MAX_DAYS + 1, 1.5]) assert.throws(() => s.remindMe(p.id, bad, "cid:ann"), /whole number from 1/);
  const now = Date.now();
  s.remindMe(p.id, 3, "cid:ann", now);
  assert.equal(s.sweep(now + 2 * DAY).reminders, 0);
  assert.equal(s.sweep(now + 3 * DAY + 1000).reminders, 1);
  assert.equal(s.sweep(now + 4 * DAY).reminders, 0, "only once");
  const feed = s.snapshotFor("cid:ann").activity!.filter((a: { kind: string }) => a.kind === "look_again");
  assert.deepEqual(feed.map((a) => [a.title, a.packetId]), [["Crossing", p.id]]);
  s.remindMe(p.id, 5, "cid:ann");
  s.remindMe(p.id, null, "cid:ann");
  assert.equal(s.packets.get(p.id)!.remindAt, undefined, "null clears it");
});

test("a buyer asks for a follow-up; the contributor hears anonymously; the buyer hears when one is listed", () => {
  const s = new HrvstBackend();
  s.credit("cid:bob", 500, "top up");
  const p = packetOf(s);
  s.decide(p.id, "list", 40, "cid:ann");
  const grant = s.license(p.id, "cid:bob");
  assert.throws(() => s.askFollowUp(grant.id, "cid:eve"), /licensee/);
  const now = Date.now();
  s.askFollowUp(grant.id, "cid:bob", now);
  assert.throws(() => s.askFollowUp(grant.id, "cid:bob", now + DAY), /last 7 days/);
  const asked = s.snapshotFor("cid:ann").activity!.find((a: { kind: string }) => a.kind === "follow_up_asked")!;
  assert.equal(asked.packetId, p.id);
  assert.ok(!JSON.stringify(asked).includes("cid:bob"), "the buyer stays anonymous");
  assert.equal(s.delivery(grant.id, "cid:bob").packet.remindAt, undefined);

  const next = s.followUp(p.id, { note: "Pothole patched, edge still raised.", status: "better" }, "cid:ann");
  const np = s.refine(next.id, false, "cid:ann").packet!;
  s.decide(np.id, "keep", undefined, "cid:ann");
  assert.equal(s.snapshotFor("cid:bob").activity!.filter((a: { kind: string }) => a.kind === "follow_up_listed").length, 0, "kept is not listed");
  s.decide(np.id, "list", 40, "cid:ann");
  s.decide(np.id, "list", 45, "cid:ann");
  const heard = s.snapshotFor("cid:bob").activity!.filter((a: { kind: string }) => a.kind === "follow_up_listed");
  assert.deepEqual(heard.map((a) => a.packetId), [np.id], "once, pointing at the new packet");
  s.askFollowUp(grant.id, "cid:bob", now + 8 * DAY);
});

test("no follow-up can be asked once the contributor erased the packet", () => {
  const s = new HrvstBackend();
  s.credit("cid:bob", 500, "top up");
  const p = packetOf(s);
  s.decide(p.id, "list", 40, "cid:ann");
  const grant = s.license(p.id, "cid:bob");
  s.decide(p.id, "delete", undefined, "cid:ann");
  assert.throws(() => s.askFollowUp(grant.id, "cid:bob"), /can no longer follow/);
});

test("POST /v1/packets/:id/remind and /v1/grants/:id/ask-follow-up", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const post = (path: string, body: unknown) => fetch(`${root}${path}`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const cap = await (await post("/captures", { owner: "cid:field", note: "Streetlight out on the corner by the bakery.", placeLabel: "Corner", placeClass: "street", mediaKind: "note" })).json();
    const { packet } = await (await post(`/captures/${cap.id}/refine`, { owner: "cid:field" })).json();
    await post(`/packets/${packet.id}/decide`, { action: "keep", owner: "cid:field" });
    const reminded = await (await post(`/packets/${packet.id}/remind`, { days: 7 })).json();
    assert.ok(Date.parse(reminded.remindAt) > Date.now() + 6 * DAY);
    const cleared = await (await post(`/packets/${packet.id}/remind`, { days: null })).json();
    assert.equal(cleared.remindAt, undefined);
    assert.equal((await post(`/packets/${packet.id}/remind`, { days: 500 })).status, 400);
    for (const days of [true, [7], "  "]) assert.equal((await post(`/packets/${packet.id}/remind`, { days })).status, 400, `days ${JSON.stringify(days)}`);
    assert.equal((await post(`/grants/grt_nope/ask-follow-up`, {})).status, 404);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("a buyer who erased their data is not written to again when a follow-up they asked for is listed", () => {
  const s = new HrvstBackend();
  s.credit("cid:bob", 500, "top up");
  const p = packetOf(s);
  s.decide(p.id, "list", 40, "cid:ann");
  s.askFollowUp(s.license(p.id, "cid:bob").id, "cid:bob");
  s.eraseAccount("cid:bob");
  const next = s.followUp(p.id, { note: "Pothole patched.", status: "fixed" }, "cid:ann");
  s.decide(s.refine(next.id, false, "cid:ann").packet!.id, "list", 40, "cid:ann");
  assert.deepEqual(s.snapshotFor("cid:bob").activity, []);
});
