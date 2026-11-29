import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { ESCROW, HrvstBackend, MISSION_MAX_COPIES } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

const ask = { buyer: "cid:buyer", title: "Queue at the till", brief: "How many people wait at the tills at 6pm? No faces.", rewardCredits: 30, placeClass: "retail" as const };

function packetOf(s: HrvstBackend, owner: string) {
  const cap = s.capture({ owner, note: "Seven people waiting at two open tills.", placeLabel: "Supermarket", placeClass: "retail" });
  const packet = s.refine(cap.id, false, owner).packet!;
  s.decide(packet.id, "keep", undefined, owner);
  return packet;
}

test("a batch holds the whole reward up front and makes linked copies", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 100, "top up");
  assert.throws(() => s.postMissionBatch(ask, 4), /cannot cover 4 rewards \(120 credits\)/);
  assert.equal(s.balance("cid:buyer"), 100, "nothing was held for a batch that failed");
  const copies = s.postMissionBatch(ask, 3);
  assert.deepEqual(copies.map((m) => [m.batch!.index, m.batch!.size, m.status]), [[1, 3, "open"], [2, 3, "open"], [3, 3, "open"]]);
  assert.equal(new Set(copies.map((m) => m.batch!.id)).size, 1);
  assert.equal(s.balance("cid:buyer"), 10);
  assert.equal(s.balance(ESCROW), 90);
  for (const bad of [1, 0, 2.5, MISSION_MAX_COPIES + 1]) assert.throws(() => s.postMissionBatch(ask, bad), /copies must be a whole number from 2 to 20/);
});

test("one copy per person at a time; a given-back copy frees them; others fill the rest", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const [a, b, c] = s.postMissionBatch(ask, 3);
  s.claimMission(a!.id, "cid:ann");
  assert.throws(() => s.claimMission(b!.id, "cid:ann"), /already have a copy/);
  s.releaseMission(a!.id, "cid:ann");
  s.claimMission(b!.id, "cid:ann");
  s.claimMission(a!.id, "cid:bob");

  s.submitMission(b!.id, packetOf(s, "cid:ann").id, "cid:ann");
  s.acceptMission(b!.id, "cid:buyer");
  assert.throws(() => s.claimMission(c!.id, "cid:ann"), /already have a copy/, "an accepted copy still counts");

  s.submitMission(a!.id, packetOf(s, "cid:bob").id, "cid:bob");
  s.rejectMission(a!.id, "cid:buyer");
  assert.equal(s.missions.get(a!.id)!.status, "open");
  s.claimMission(a!.id, "cid:bob");
  s.claimMission(c!.id, "cid:cat");
  assert.deepEqual([a, b, c].map((m) => s.missions.get(m!.id)!.status), ["claimed", "accepted", "claimed"]);
});

test("copies of other batches and single missions are not affected", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const [x] = s.postMissionBatch(ask, 2);
  const [y] = s.postMissionBatch({ ...ask, title: "Queue at the pharmacy" }, 2);
  const single = s.postMission({ ...ask, title: "One look" });
  s.claimMission(x!.id, "cid:ann");
  s.claimMission(y!.id, "cid:ann");
  s.claimMission(single.id, "cid:ann");
  assert.equal(single.batch, undefined);
  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.deepEqual(back.missions.get(x!.id)!.batch, x!.batch);
});

test("POST /v1/missions with copies answers { batch, missions }; without, the mission as before", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/missions`;
  const post = (body: unknown) => fetch(url, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const body = { ...ask, buyer: "cid:retail" };
    const many = await post({ ...body, copies: 3 });
    assert.equal(many.status, 201);
    const out = await many.json();
    assert.match(out.batch, /^bat_/);
    assert.deepEqual(out.missions.map((m: { batch: { index: number } }) => m.batch.index), [1, 2, 3]);
    const one = await (await post({ ...body, copies: 1 })).json();
    assert.equal(one.title, ask.title);
    assert.equal(one.batch, undefined);
    assert.equal((await post({ ...body, copies: "lots" })).status, 400);
    assert.equal((await post({ ...body, copies: 21 })).status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
