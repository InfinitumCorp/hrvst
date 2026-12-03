import assert from "node:assert/strict";
import test from "node:test";
import { HrvstBackend } from "../src/domain.ts";

const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 1000, "top up");
  const mission = store.postMission({ buyer: "cid:buyer", title: "Potholes", brief: "", rewardCredits: 500, placeClass: "street" });
  const cap = store.capture({ owner: "cid:alice", note: "Pothole at the crossing, about a hand wide.", placeLabel: "Crossing", placeClass: "street" });
  const packet = store.refine(cap.id).packet!;
  store.decide(packet.id, "list", 40);
  store.claimMission(mission.id, "cid:alice");
  store.submitMission(mission.id, packet.id, "cid:alice");
  return { store, mission, packet };
}

const mine = (store: HrvstBackend, cid: string, id: string) => store.snapshotFor(cid).missions.find((m) => m.id === id)!;

test("the buyer does not learn which packet was sent until accepting; the claimer sees their own", () => {
  const { store, mission, packet } = setup();
  assert.equal(mine(store, "cid:buyer", mission.id).packetId, undefined);
  assert.equal(mine(store, "cid:alice", mission.id).packetId, packet.id);
  store.acceptMission(mission.id, "cid:buyer");
  assert.equal(mine(store, "cid:buyer", mission.id).packetId, packet.id);
});

test("a buyer cannot license the packet waiting on their own mission, then turn the submission down", () => {
  const { store, mission, packet } = setup();
  assert.throws(() => store.license(packet.id, "cid:buyer"), (e: Error & { status?: number }) => e.status === 409 && /your missions/.test(e.message));
  // Someone else can still buy the listing.
  store.credit("cid:other", 100, "top up");
  assert.ok(store.license(packet.id, "cid:other"));
  store.acceptMission(mission.id, "cid:buyer");
  assert.equal(store.balance("cid:alice"), 425 + 34);
  assert.equal(store.verifyLedger().ok, true);
});

test("accepting is refused when the buyer already holds the packet", () => {
  const { store, mission, packet } = setup();
  // A licence that got there by another path (a data file from before the license check).
  store.grants.push({ id: "grn_old", packetId: packet.id, licensee: "cid:buyer", terms: "x", priceCredits: 0, contributorCredits: 0, platformCredits: 0, issuedAt: new Date().toISOString() });
  assert.throws(() => store.acceptMission(mission.id, "cid:buyer"), /already hold this packet/);
});

test("a packet that expires while its submission waits reopens the mission; it cannot be accepted", () => {
  const { store, mission, packet } = setup();
  store.sweep(Date.now() + 181 * DAY);
  assert.equal(store.packets.get(packet.id)!.status, "retired");
  const m = store.missions.get(mission.id)!;
  assert.equal(m.status, "open");
  assert.equal(m.packetId, undefined);
  assert.throws(() => store.acceptMission(mission.id, "cid:buyer"), /no submission/);
  assert.equal(store.balance("cid:alice"), 0);
  assert.ok(store.snapshotFor("cid:buyer").activity.some((a) => a.kind === "mission_released"));
  assert.equal(store.verifyLedger().ok, true);
});

test("turned-down packet ids are shown to nobody, and the buyer cannot buy the one they turned down", () => {
  const { store, mission, packet } = setup();
  store.rejectMission(mission.id, "cid:buyer");
  assert.equal(mine(store, "cid:buyer", mission.id).rejectedPackets, undefined);
  assert.throws(() => store.license(packet.id, "cid:buyer"), /turned this packet down/);
  assert.equal(store.balance("cid:alice"), 0);
  assert.equal(mine(store, "cid:bob", mission.id).rejectedPackets, undefined);
  assert.equal(mine(store, "cid:alice", mission.id).rejectedPackets, undefined);
});

test("account ids are trimmed, so a padded id cannot claim its own mission", () => {
  const { store } = setup();
  const own = store.postMission({ buyer: "cid:buyer", title: "Bins", brief: "", rewardCredits: 10, placeClass: "street" });
  assert.throws(() => store.claimMission(own.id, " cid:buyer "), /own mission/);
});
