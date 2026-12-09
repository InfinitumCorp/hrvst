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

test("POST /v1/missions with clientRef: the same request again posts nothing more and answers with what was posted", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  const buyer = `cid:retry-${Date.now()}`;
  const balance = async () => (await (await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer svc" } })).json()).balances[buyer];
  try {
    await post("/v1/credits", { account: buyer, credits: 1000, reason: "top up" });
    const body = { ...ask, buyer };

    const one = await post("/v1/missions", { ...body, clientRef: "single-0001" });
    assert.equal(one.status, 201);
    const first = await one.json();
    const after = await balance();
    const again = await post("/v1/missions", { ...body, clientRef: "single-0001" });
    assert.equal(again.status, 200, "a repeat is answered, not posted");
    assert.equal((await again.json()).id, first.id);
    assert.equal(after, 1000 - ask.rewardCredits);
    assert.equal(await balance(), after, "no second reward held");

    const many = await (await post("/v1/missions", { ...body, copies: 3, clientRef: "batch-0001" })).json();
    const manyAgain = await post("/v1/missions", { ...body, copies: 3, clientRef: "batch-0001" });
    assert.equal(manyAgain.status, 200);
    const replay = await manyAgain.json();
    assert.equal(replay.batch, many.batch);
    assert.deepEqual(replay.missions.map((m: { id: string }) => m.id), many.missions.map((m: { id: string }) => m.id));

    const rec = await (await post("/v1/missions", { ...body, everyDays: 7, times: 3, clientRef: "repeat-0001" })).json();
    const recAgain = await (await post("/v1/missions", { ...body, everyDays: 7, times: 3, clientRef: "repeat-0001" })).json();
    assert.equal(recAgain.recurrence.id, rec.recurrence.id);
    assert.equal(recAgain.mission.id, rec.mission.id);

    const other = await post("/v1/missions", { ...body, clientRef: "batch-0001" });
    assert.equal(other.status, 200, "a ref names one request; reusing it with other fields still answers the first");
    assert.equal((await post("/v1/missions", { ...body, clientRef: "short" })).status, 400);
    assert.equal((await post("/v1/missions", { ...body, clientRef: { x: 1 } })).status, 400);
    assert.equal((await post("/v1/missions", { ...body, buyer: `${buyer}-2`, clientRef: "single-0001" })).status, 400, "another buyer (no credits) is a separate request");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("a mission's clientRef is shown to its buyer only, and survives a restart", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 100, "top up");
  const m = s.postMission(ask);
  s.tagMissionRef(m, "ref-abcdef01");
  assert.equal(s.missionFor(m, "cid:buyer").clientRef, "ref-abcdef01");
  assert.equal(s.missionFor(m, "cid:someone").clientRef, undefined);
  assert.equal(s.snapshotFor("cid:someone").missions.find((x) => x.id === m.id)!.clientRef, undefined);
  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(back.missionPostedWith("cid:buyer", "ref-abcdef01")!.id, m.id);
  assert.equal(back.missionPostedWith("cid:other", "ref-abcdef01"), undefined);
});

test("an open mission does not show earlier claimers' rejected packet ids to anyone but its buyer", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 100, "top up");
  const m = s.postMission(ask);
  const packet = packetOf(s, "cid:field");
  s.claimMission(m.id, "cid:field");
  s.submitMission(m.id, packet.id, "cid:field");
  s.rejectMission(m.id, "cid:buyer");
  assert.deepEqual(s.missionFor(m, "cid:buyer").rejectedPackets, [packet.id]);
  assert.equal(s.missionFor(m, "cid:passer-by").rejectedPackets, undefined);
  assert.equal(JSON.stringify(s.snapshotFor("cid:passer-by").missions).includes(packet.id), false);
});
