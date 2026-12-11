import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { ESCROW, HrvstBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";

function packetFor(store: HrvstBackend, owner: string, note: string) {
  const cap = store.capture({ owner, note, placeLabel: "Corner of 4th", placeClass: "street" });
  return { cap, packet: store.refine(cap.id).packet! };
}

test("deleting a packet wipes the words but keeps the proof", () => {
  const store = new HrvstBackend();
  const { cap, packet } = packetFor(store, "cid:field", "Cracked kerb by the bakery.");
  const proof = packet.proof;
  store.decide(packet.id, "delete");
  assert.equal(packet.status, "retired");
  assert.equal(packet.observation, "");
  assert.equal(packet.placeLabel, "deleted");
  assert.equal(packet.tags, undefined);
  assert.equal(packet.proof, proof);
  assert.equal(cap.note, "");
  assert.equal(cap.placeLabel, "deleted");
  assert.equal(cap.status, "deleted");
});

test("a buyer who already paid keeps their copy after the owner deletes", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const { packet } = packetFor(store, "cid:field", "Cracked kerb by the bakery.");
  store.decide(packet.id, "list", 10);
  const grant = store.license(packet.id, "cid:buyer");
  store.decide(packet.id, "delete");
  assert.equal(store.delivery(grant.id, "cid:buyer").packet.observation, "Cracked kerb by the bakery.");
  assert.equal(store.market().length, 0);
});

test("erasing an account wipes captures and packets, refunds open missions and gives back claims", () => {
  const store = new HrvstBackend();
  store.credit("cid:ada", 100, "top up");
  store.credit("cid:other", 100, "top up");
  packetFor(store, "cid:ada", "First observation.");
  const { packet: listed } = packetFor(store, "cid:ada", "Second observation.");
  store.decide(listed.id, "list", 10);
  const restricted = store.capture({ owner: "cid:ada", note: "Inside my flat.", placeLabel: "Home", placeClass: "home_interior" });
  store.refine(restricted.id);
  const posted = store.postMission({ buyer: "cid:ada", title: "Mine", brief: "", rewardCredits: 40, placeClass: "street" });
  const claimed = store.postMission({ buyer: "cid:other", title: "Theirs", brief: "", rewardCredits: 30, placeClass: "street" });
  store.claimMission(claimed.id, "cid:ada");
  const untouched = packetFor(store, "cid:other", "Someone else's observation.");

  const done = store.eraseAccount("cid:ada");
  // The restricted capture is the only one counted: the refined ones are wiped with their packets.
  assert.deepEqual(done, { captures: 1, packets: 2, missionsCancelled: 1, missionsReleased: 1 });
  const mine = store.snapshotFor("cid:ada");
  assert.ok(mine.captures.every((c) => c.note === "" && c.status === "deleted"));
  assert.ok(mine.packets.every((p) => p.observation === "" && p.status === "retired"));
  assert.equal(posted.status, "cancelled");
  assert.equal(claimed.status, "open");
  assert.equal(store.balance("cid:ada"), 100, "credits stay");
  assert.equal(store.balance(ESCROW), 30);
  assert.equal(untouched.packet.observation, "Someone else's observation.");
  assert.deepEqual(store.eraseAccount("cid:ada"), { captures: 0, packets: 0, missionsCancelled: 0, missionsReleased: 0 }, "erasing twice is a no-op");
});

test("erasing an account cancels a submission waiting on the erased buyer and releases their claimed submission", () => {
  const store = new HrvstBackend();
  store.credit("cid:ada", 100, "top up");
  store.credit("cid:other", 100, "top up");
  // Ada posted a mission; cid:field claimed and submitted. Then Ada erased her account:
  // only she could accept or reject, so without this the reward would sit in escrow forever.
  const theirs = store.postMission({ buyer: "cid:ada", title: "Theirs", brief: "", rewardCredits: 30, placeClass: "street" });
  store.claimMission(theirs.id, "cid:field");
  const fieldPacket = packetFor(store, "cid:field", "Cracked kerb by the bakery.").packet!;
  store.decide(fieldPacket.id, "keep", undefined, "cid:field");
  store.submitMission(theirs.id, fieldPacket.id, "cid:field");

  // And the mirror case: Ada claimed someone else's mission and submitted her own packet,
  // then erased it — the buyer must not pay for a wiped observation.
  const mine = store.postMission({ buyer: "cid:other", title: "Mine", brief: "", rewardCredits: 20, placeClass: "street" });
  store.claimMission(mine.id, "cid:ada");
  const adaPacket = packetFor(store, "cid:ada", "Bent railing on the bridge.").packet!;
  store.decide(adaPacket.id, "keep", undefined, "cid:ada");
  store.submitMission(mine.id, adaPacket.id, "cid:ada");
  assert.equal(store.balance(ESCROW), 50);

  const done = store.eraseAccount("cid:ada");
  // Her submitted packet is wiped with its capture (a deleted packet erases its capture too).
  assert.deepEqual(done, { captures: 0, packets: 1, missionsCancelled: 1, missionsReleased: 1 });
  assert.equal(theirs.status, "cancelled", "the submission waiting on the erased buyer is cancelled");
  assert.equal(store.balance(ESCROW), 20, "the held reward was refunded to the erased buyer's credits");
  assert.equal(store.balance("cid:ada"), 100 - 30 + 30, "their escrowed reward comes back (credits stay after erase)");
  assert.equal(mine.status, "open", "their own submitted work is given back");
  assert.equal(mine.claimer, undefined);
  assert.equal(mine.packetId, undefined);
});

test("erasing an account cancels their claimed missions too, with the reward refunded to the erased buyer", () => {
  const store = new HrvstBackend();
  store.credit("cid:ada", 100, "top up");
  // Ada posted a mission; cid:field claimed it but has not submitted yet. Then Ada erased
  // her account. Only the buyer can accept, reject or cancel, and only the claimer may
  // release — without cancelling here, the reward would sit in escrow forever.
  const claimed = store.postMission({ buyer: "cid:ada", title: "Theirs", brief: "", rewardCredits: 30, placeClass: "street" });
  store.claimMission(claimed.id, "cid:field");
  assert.equal(store.balance(ESCROW), 30);

  const done = store.eraseAccount("cid:ada");
  assert.deepEqual(done, { captures: 0, packets: 0, missionsCancelled: 1, missionsReleased: 0 });
  assert.equal(claimed.status, "cancelled");
  assert.equal(store.balance(ESCROW), 0);
  assert.equal(store.balance("cid:ada"), 100, "the held reward came back (credits stay after erase)");
  // The contributor was told.
  const feed = store.snapshotFor("cid:field").activity;
  assert.ok(feed.some((a) => a.kind === "claim_cancelled" && a.missionId === claimed.id));
});

test("over HTTP a person exports and erases only their own data, and must confirm", async () => {
  const verify = createCidVerifier("https://id.example", async () => new Response(JSON.stringify({ cid: "cid:ada", username: "ada" }), { status: 200 }));
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ada = { authorization: "Bearer t-ada", "content-type": "application/json" };
  try {
    await fetch(`${base}/v1/captures`, { method: "POST", headers: ada, body: JSON.stringify({ note: "Bent railing on the bridge.", placeLabel: "Bridge", placeClass: "street" }) });
    const exp = await fetch(`${base}/v1/me/export`, { headers: ada });
    assert.equal(exp.status, 200);
    assert.match(exp.headers.get("content-disposition") ?? "", /attachment/);
    const data = await exp.json();
    assert.equal(data.owner, "cid:ada");
    assert.equal(data.captures.length, 1);
    assert.ok(data.captures.every((c: { owner: string }) => c.owner === "cid:ada"));
    assert.equal((await fetch(`${base}/v1/me/export?owner=cid:field`, { headers: ada })).status, 403);

    assert.equal((await fetch(`${base}/v1/me/erase`, { method: "POST", headers: ada, body: "{}" })).status, 400);
    assert.equal((await fetch(`${base}/v1/me/erase`, { method: "POST", headers: ada, body: JSON.stringify({ confirm: "erase", owner: "cid:field" }) })).status, 403);
    const erased = await fetch(`${base}/v1/me/erase`, { method: "POST", headers: ada, body: JSON.stringify({ confirm: "erase" }) });
    assert.equal(erased.status, 200);
    assert.equal((await erased.json()).captures, 1);
    const after = await (await fetch(`${base}/v1/me/export`, { headers: ada })).json();
    assert.equal(after.captures[0].note, "");
    // The seeded field packet belongs to someone else and is untouched.
    const board = await (await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer svc" } })).json();
    assert.ok(board.packets.some((p: { owner: string; observation: string }) => p.owner === "cid:field" && p.observation));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("erasing one account does not walk every grant for every packet in the store", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 100_000, "top up");
  const listed = (owner: string, note: string) => {
    const p = s.refine(s.capture({ owner, note, placeLabel: "Gate", placeClass: "street" }).id).packet!;
    s.decide(p.id, "list", 10);
    return p;
  };
  for (let i = 0; i < 300; i++) s.license(listed("cid:other", `Bin ${i} is full`).id, "cid:buyer");
  const mine = listed("cid:me", "Lamp out on the corner");
  s.license(mine.id, "cid:buyer");
  let walks = 0;
  const some = s.grants.some.bind(s.grants);
  s.grants.some = ((...args: Parameters<typeof some>) => (walks++, some(...args))) as typeof s.grants.some;
  assert.equal(s.eraseAccount("cid:me").packets, 1);
  assert.equal(walks, 0, "the licensed packets are found once, not per packet");
  assert.equal(s.packets.get(mine.id)!.status, "retired");
  assert.ok(s.packets.get(mine.id)!.observation, "a licensed packet keeps what its buyer paid for");
});

test("refining the same capture twice gives back the one packet, never a second copy of the observation", () => {
  const s = new HrvstBackend();
  const cap = s.capture({ owner: "cid:a", note: "The lift is out of order again.", placeLabel: "Station", placeClass: "street" });
  const first = s.refine(cap.id, false, "cid:a").packet!;
  const again = s.refine(cap.id, false, "cid:a").packet!;
  assert.equal(again.id, first.id);
  assert.equal([...s.packets.values()].filter((p) => p.captureId === cap.id).length, 1);
  s.decide(first.id, "delete", undefined, "cid:a");
  assert.throws(() => s.refine(cap.id, false, "cid:a"), /deleted/);
});

test("the download holds every activity line kept, not only the 50 the board shows, and what the person bought", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 10_000, "top up");
  for (let i = 0; i < 60; i++) {
    const p = s.refine(s.capture({ owner: "cid:me", note: `Bin ${i} is full`, placeLabel: "Gate", placeClass: "street" }).id).packet!;
    s.decide(p.id, "list", 10);
    s.license(p.id, "cid:buyer");
  }
  assert.equal(s.snapshotFor("cid:me").activity.length, 50);
  assert.equal(s.exportFor("cid:me").activity.length, 60);

  s.summarySales.push({ buyer: "cid:buyer", category: "queue", at: new Date().toISOString(), packets: ["pkt_a"], owners: ["cid:secret"] });
  s.cohortSales.push({ buyer: "cid:buyer", app: "cumulus-notes", at: new Date().toISOString() });
  const bought = s.exportFor("cid:buyer");
  assert.deepEqual(bought.summariesBought.map((x) => x.packets), [["pkt_a"]]);
  assert.deepEqual(bought.reportsBought.map((x) => x.app), ["cumulus-notes"]);
  assert.equal(JSON.stringify(bought).includes("cid:secret"), false, "whose packets a summary covered is not given out");
  assert.deepEqual(s.exportFor("cid:me").summariesBought, []);
});

test("deleting or erasing takes the words out of fault signals too", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const waiting = packetFor(store, "cid:field", "Cracked kerb by the bakery.").packet;
  const sent = packetFor(store, "cid:field", "Lamp out over the crossing.").packet;
  const sold = packetFor(store, "cid:ada", "Loose drain cover by the school gate.").packet;
  const other = packetFor(store, "cid:other", "Bin overflowing at the stop.").packet;
  for (const p of [waiting, sent, sold, other]) store.decide(p.id, "keep");
  store.signalArchitect(waiting.id);
  const delivered = store.markDelivered(store.signalArchitect(sent.id).id, "run-1");
  store.decide(sold.id, "list", 10);
  store.license(sold.id, "cid:buyer");
  store.markDelivered(store.signalArchitect(sold.id).id);
  store.signalArchitect(other.id);

  store.decide(waiting.id, "delete");
  store.decide(sent.id, "delete");
  assert.equal(store.signals.some((s) => s.packetId === waiting.id), false, "a fault still waiting is dropped");
  assert.deepEqual(store.signals.find((s) => s.id === delivered.id), { ...delivered, goal: "", delivered: true, architectScoreId: "run-1" });

  // A sold packet retired before the erase is still the person's: its signal loses the words as well.
  store.decide(sold.id, "delete");
  store.eraseAccount("cid:ada");
  const kept = JSON.stringify(store.signals);
  for (const words of ["Cracked kerb", "Lamp out", "Loose drain"]) assert.ok(!kept.includes(words), words);
  assert.ok(kept.includes("Bin overflowing"), "someone else's signal is untouched");
});

test("a data file that kept the words of a deleted observation in a signal drops them on load", () => {
  const store = new HrvstBackend();
  const { packet } = packetFor(store, "cid:field", "Cracked kerb by the bakery.");
  store.decide(packet.id, "keep");
  const signal = { ...store.signalArchitect(packet.id) };
  store.decide(packet.id, "delete");
  const state = store.toJSON();
  state.signals = [signal];
  assert.equal(HrvstBackend.fromJSON(state).signals.length, 0);
  state.signals = [{ ...signal, delivered: true }];
  assert.equal(HrvstBackend.fromJSON(state).signals[0]!.goal, "");
});

test("erasing a buyer drops the answers on a submission they never paid for", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const mission = store.postMission({ buyer: "cid:buyer", title: "Queue", brief: "", rewardCredits: 30, placeClass: "street", questions: [{ text: "How long?", kind: "text" }] });
  store.claimMission(mission.id, "cid:field");
  const { packet } = packetFor(store, "cid:field", "Queue out of the door.");
  store.decide(packet.id, "keep");
  store.submitMission(mission.id, packet.id, "cid:field", { q1: "About twenty minutes" });
  store.eraseAccount("cid:buyer");
  assert.equal(mission.status, "cancelled");
  assert.equal(mission.answers, undefined);
});

test("deleting an unsold packet also takes its place name off activity lines, in older files too", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const { packet: sold } = packetFor(store, "cid:field", "Cracked kerb by the bakery.");
  store.decide(sold.id, "list");
  const grant = store.license(sold.id, "cid:buyer");
  store.askFollowUp(grant.id);
  const later = store.followUp(sold.id, { note: "Still cracked.", status: "same" });
  const packet = store.refine(later.id).packet!;
  store.decide(packet.id, "list"); // the buyer is told a follow-up is on the market
  store.remindMe(packet.id, 1);
  store.sweep(Date.now() + 2 * 86_400_000);
  const titles = (s: HrvstBackend, id: string) => s.activity.filter((a) => a.packetId === id).map((a) => `${a.kind}:${a.title}`).sort();
  assert.deepEqual(titles(store, packet.id), ["follow_up_listed:Corner of 4th", "look_again:Corner of 4th"]);
  // As a file written before this: deleted, with the place still on the lines.
  const before = store.activity.map((a) => ({ ...a }));
  store.decide(packet.id, "delete");
  const wiped = ["follow_up_listed:deleted", "look_again:deleted"];
  assert.deepEqual(titles(store, packet.id), wiped);
  const old = HrvstBackend.fromJSON(JSON.parse(JSON.stringify({ ...store.toJSON(), activity: before })));
  assert.deepEqual(titles(old, packet.id), wiped);
  // A packet someone bought keeps its place, so its lines do too.
  store.decide(sold.id, "delete");
  assert.deepEqual(titles(store, sold.id), ["follow_up_asked:Corner of 4th", "sold:Corner of 4th"]);
});
