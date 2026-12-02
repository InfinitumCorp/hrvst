import assert from "node:assert/strict";
import test from "node:test";
import { ESCROW, HrvstBackend } from "../src/domain.ts";

function keptPacket(store: HrvstBackend, owner: string, note = "Pothole at the crossing, about a hand wide.") {
  const cap = store.capture({ owner, note, placeLabel: "Crossing", placeClass: "street" });
  const { packet } = store.refine(cap.id);
  store.decide(packet!.id, "keep");
  return packet!;
}

test("a capture is refined once: a second refine is refused and makes no second packet", () => {
  const store = new HrvstBackend();
  const cap = store.capture({ owner: "cid:a", note: "Broken bench by the fountain.", placeLabel: "Park", placeClass: "street" });
  store.refine(cap.id);
  assert.equal(store.packets.size, 1);
  assert.throws(() => store.refine(cap.id), (e: Error & { status?: number }) => e.status === 409 && /already refined/.test(e.message));
  assert.equal(store.packets.size, 1);
  assert.equal(store.verifyChain().ok, true);
});

test("an excluded capture can still be refined once the owner opts in, and only once", () => {
  const store = new HrvstBackend();
  const cap = store.capture({ owner: "cid:a", note: "Damp patch on the ceiling.", placeLabel: "Flat", placeClass: "home_interior" });
  assert.equal(store.refine(cap.id).packet, undefined);
  assert.ok(store.refine(cap.id, true).packet);
  assert.throws(() => store.refine(cap.id, true), /already refined/);
  assert.equal(store.packets.size, 1);
});

test("a refused listing leaves the packet's price as it was", () => {
  const store = new HrvstBackend();
  const cap = store.capture({ owner: "cid:a", note: "Corridor light out on floor two.", placeLabel: "Ward", placeClass: "hospital" });
  const { packet } = store.refine(cap.id, true);
  const before = packet!.priceCredits;
  assert.throws(() => store.decide(packet!.id, "list", 999), /not sold/);
  assert.equal(packet!.priceCredits, before);
  assert.equal(packet!.status, "draft");
});

test("deleting a packet that was sent to a mission reopens the mission; the buyer cannot pay for an erased observation", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const mission = store.postMission({ buyer: "cid:buyer", title: "Potholes", brief: "", rewardCredits: 100, placeClass: "street" });
  const packet = keptPacket(store, "cid:field");
  store.claimMission(mission.id, "cid:field");
  store.submitMission(mission.id, packet.id);
  store.decide(packet.id, "delete", undefined, "cid:field");
  assert.equal(mission.status, "open");
  assert.equal(mission.packetId, undefined);
  assert.equal(mission.claimer, undefined);
  assert.throws(() => store.acceptMission(mission.id, "cid:buyer"), /no submission/);
  assert.equal(store.balance(ESCROW), 100);
  assert.equal(store.balance("cid:field"), 0);
  assert.ok(store.activity.some((a) => a.account === "cid:buyer" && a.kind === "mission_released"));
});

test("erasing an account also reopens missions holding one of its packets", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const mission = store.postMission({ buyer: "cid:buyer", title: "Potholes", brief: "", rewardCredits: 100, placeClass: "street" });
  const packet = keptPacket(store, "cid:field");
  store.claimMission(mission.id, "cid:field");
  store.submitMission(mission.id, packet.id);
  store.eraseAccount("cid:field");
  assert.equal(mission.status, "open");
  assert.throws(() => store.acceptMission(mission.id, "cid:buyer"), /no submission/);
});

test("an already-accepted mission keeps its licence when the contributor later deletes the packet", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const mission = store.postMission({ buyer: "cid:buyer", title: "Potholes", brief: "", rewardCredits: 100, placeClass: "street" });
  const packet = keptPacket(store, "cid:field");
  store.claimMission(mission.id, "cid:field");
  store.submitMission(mission.id, packet.id);
  store.acceptMission(mission.id, "cid:buyer");
  store.decide(packet.id, "delete", undefined, "cid:field");
  assert.equal(mission.status, "accepted");
  const grant = store.grants.find((g) => g.packetId === packet.id)!;
  assert.ok(store.delivery(grant.id, "cid:buyer").packet.observation);
});

test("the platform and escrow accounts cannot buy, post, claim or license", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 500, "top up");
  const listed = keptPacket(store, "cid:seller");
  store.decide(listed.id, "list", 40);
  // Fund escrow so a theft would otherwise succeed.
  store.postMission({ buyer: "cid:buyer", title: "Shelf gaps", brief: "", rewardCredits: 100, placeClass: "retail" });
  for (const reserved of [ESCROW, "platform", " escrow "]) {
    assert.throws(() => store.license(listed.id, reserved), /reserved/);
    assert.throws(() => store.postMission({ buyer: reserved, title: "x", brief: "", rewardCredits: 1, placeClass: "street" }), /reserved/);
    const open = [...store.missions.values()].find((m) => m.status === "open")!;
    assert.throws(() => store.claimMission(open.id, reserved), /reserved/);
    assert.throws(() => store.capture({ owner: reserved, note: "n", placeLabel: "p", placeClass: "street" }), /reserved/);
  }
  assert.equal(store.balance(ESCROW), 100);
});

test("purchases are collected with one walk of the proof chain, not one per licence", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 10_000, "top up");
  for (let i = 0; i < 30; i++) {
    const p = keptPacket(store, `cid:s${i}`, `Observation number ${i} at the crossing.`);
    store.decide(p.id, "list", 10);
    store.license(p.id, "cid:buyer");
  }
  let walks = 0;
  const original = store.verifyChain.bind(store);
  // walkChain is private; count through the public report path by wrapping the prototype method.
  const proto = Object.getPrototypeOf(store) as { walkChain: () => unknown };
  const walk = proto.walkChain;
  (store as unknown as { walkChain: () => unknown }).walkChain = function (this: HrvstBackend) {
    walks++;
    return walk.call(this);
  };
  const purchases = store.purchasesFor("cid:buyer");
  assert.equal(purchases.length, 30);
  assert.ok(purchases.every((p) => p.check === "verified"));
  assert.equal(walks, 1);
  assert.equal(original().ok, true);
});

test("one person can hold at most 10 claimed missions without a submission", async () => {
  const { MAX_OPEN_CLAIMS } = await import("../src/domain.ts");
  const store = new HrvstBackend();
  store.credit("cid:buyer", 1000, "top up");
  const missions = Array.from({ length: MAX_OPEN_CLAIMS + 1 }, (_, i) =>
    store.postMission({ buyer: "cid:buyer", title: `Shelf ${i}`, brief: "", rewardCredits: 10, placeClass: "retail" }));
  for (const m of missions.slice(0, MAX_OPEN_CLAIMS)) store.claimMission(m.id, "cid:hog");
  const last = missions[MAX_OPEN_CLAIMS]!;
  assert.throws(() => store.claimMission(last.id, "cid:hog"), (e: Error & { status?: number }) => e.status === 409 && /give one back/.test(e.message));
  // Someone else can still take it.
  store.claimMission(last.id, "cid:other");
  // Submitting one frees a slot for the hog.
  store.releaseMission(last.id, "cid:other");
  const packet = keptPacket(store, "cid:hog");
  store.submitMission(missions[0]!.id, packet.id, "cid:hog");
  store.claimMission(last.id, "cid:hog");
  assert.equal(last.claimer, "cid:hog");
});

test("one person keeps at most CAPTURE_LIMIT captures; deleting frees room; the count survives a reload", async () => {
  const { CAPTURE_LIMIT } = await import("../src/domain.ts");
  const store = new HrvstBackend();
  const ids: string[] = [];
  for (let i = 0; i < CAPTURE_LIMIT; i++) ids.push(store.capture({ owner: "cid:busy", note: `n${i}`, placeLabel: "p", placeClass: "street" }).id);
  assert.throws(() => store.capture({ owner: "cid:busy", note: "one more", placeLabel: "p", placeClass: "street" }), (e: Error & { status?: number }) => e.status === 409);
  // Others are not affected.
  store.capture({ owner: "cid:calm", note: "fine", placeLabel: "p", placeClass: "street" });
  // An import row past the limit comes back as a row error, not a failure of the whole import.
  const result = store.importCaptures("cid:busy", [{ note: "imported", placeLabel: "p", placeClass: "street", mediaKind: "note" }]);
  assert.equal(result.imported, 0);
  assert.match(result.errors[0]!.error, /at most/);
  const reloaded = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
  assert.throws(() => reloaded.capture({ owner: "cid:busy", note: "still full", placeLabel: "p", placeClass: "street" }), /at most/);
  // Deleting through a packet frees one place.
  const { packet } = store.refine(ids[0]!, false, "cid:busy");
  store.decide(packet!.id, "delete", undefined, "cid:busy");
  store.capture({ owner: "cid:busy", note: "room again", placeLabel: "p", placeClass: "street" });
  // Erasing the account frees them all.
  store.eraseAccount("cid:busy");
  store.capture({ owner: "cid:busy", note: "fresh start", placeLabel: "p", placeClass: "street" });
});

test("a thread's size counts only listed packets, not the owner's private follow-ups", () => {
  const store = new HrvstBackend();
  const p1 = keptPacket(store, "cid:a");
  store.decide(p1.id, "list", 20, "cid:a");
  const c2 = store.followUp(p1.id, { note: "Wider now.", status: "worse" }, "cid:a");
  const p2 = store.refine(c2.id, false, "cid:a").packet!;
  store.decide(p2.id, "keep", undefined, "cid:a");
  assert.deepEqual(store.market({ thread: p1.id }).map((l) => l.threadSize), [1]);
  store.decide(p2.id, "list", 20, "cid:a");
  assert.deepEqual(store.market({ thread: p1.id }).map((l) => l.threadSize), [2, 2]);
});

test("the ledger check finds a balance edited without a ledger line, and stays quiet otherwise", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 300, "top up");
  const p = keptPacket(store, "cid:seller");
  store.decide(p.id, "list", 40);
  store.license(p.id, "cid:buyer");
  store.postMission({ buyer: "cid:buyer", title: "Queue", brief: "", rewardCredits: 50, placeClass: "retail" });
  assert.deepEqual(store.verifyLedger(), { ok: true, issued: 300, held: 300, mismatches: [] });
  const edited = HrvstBackend.fromJSON({ ...JSON.parse(JSON.stringify(store.toJSON())), balances: { ...Object.fromEntries(store.balances), "cid:seller": 9999 } });
  const report = edited.verifyLedger();
  assert.equal(report.ok, false);
  assert.deepEqual(report.mismatches, [{ account: "cid:seller", balance: 9999, ledger: store.balance("cid:seller") }]);
});

test("an expired packet can still be deleted by its owner; a deleted one cannot be deleted again", () => {
  const store = new HrvstBackend();
  const packet = keptPacket(store, "cid:a", "Leaking pipe under the bridge.");
  store.sweep(Date.parse(packet.expiresAt) + 1000);
  assert.equal(packet.status, "retired");
  assert.ok(packet.observation);
  assert.throws(() => store.decide(packet.id, "keep", undefined, "cid:a"), /retired/);
  assert.throws(() => store.decide(packet.id, "delete", undefined, "cid:b"), (e: Error & { status?: number }) => e.status === 403);
  store.decide(packet.id, "delete", undefined, "cid:a");
  assert.equal(packet.observation, "");
  assert.equal(store.captures.get(packet.captureId)!.status, "deleted");
  assert.throws(() => store.decide(packet.id, "delete", undefined, "cid:a"), (e: Error & { status?: number }) => e.status === 409 && /already deleted/.test(e.message));
});

test("a packet the buyer already holds cannot be sent to their mission, so they never pay twice for it", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 1000, "top up");
  const packet = keptPacket(store, "cid:field");
  store.decide(packet.id, "list", 40, "cid:field");
  store.license(packet.id, "cid:buyer");
  const m1 = store.postMission({ buyer: "cid:buyer", title: "Potholes", brief: "", rewardCredits: 100, placeClass: "street" });
  store.claimMission(m1.id, "cid:field");
  assert.throws(() => store.submitMission(m1.id, packet.id, "cid:field"), (e: Error & { status?: number }) => e.status === 409 && /already has this packet/.test(e.message));

  const other = keptPacket(store, "cid:field", "Second pothole, near the bus stop.");
  const m2 = store.postMission({ buyer: "cid:buyer", title: "More potholes", brief: "", rewardCredits: 100, placeClass: "street" });
  store.claimMission(m2.id, "cid:field");
  store.submitMission(m1.id, other.id, "cid:field");
  assert.throws(() => store.submitMission(m2.id, other.id, "cid:field"), /already has this packet/);
  // Another buyer's mission may still take the same packet.
  store.credit("cid:other", 100, "top up");
  const m3 = store.postMission({ buyer: "cid:other", title: "Potholes too", brief: "", rewardCredits: 100, placeClass: "street" });
  store.claimMission(m3.id, "cid:field");
  assert.equal(store.submitMission(m3.id, other.id, "cid:field").status, "submitted");
});

test("deleting a packet withdraws its waiting fault report and wipes the words from one already handed over", () => {
  const store = new HrvstBackend();
  const a = keptPacket(store, "cid:a", "Gas smell at the corner of Lenina 5.");
  const b = keptPacket(store, "cid:a", "Loose railing on the footbridge.");
  store.signalArchitect(a.id, "cid:a");
  const sent = store.signalArchitect(b.id, "cid:a");
  store.markDelivered(sent.id, "score-1");
  store.decide(a.id, "delete", undefined, "cid:a");
  store.decide(b.id, "delete", undefined, "cid:a");
  assert.equal(store.signals.length, 1);
  assert.equal(store.signals[0]!.id, sent.id);
  assert.doesNotMatch(store.signals[0]!.goal, /railing/);
  assert.equal(a.placeLabel, "deleted");
  assert.equal(JSON.stringify(store.snapshot()).includes("Lenina"), false);
  assert.equal(store.verifyChain().ok, true);
});

test("a packet already waiting to go to Architect is not queued twice", () => {
  const store = new HrvstBackend();
  const p = keptPacket(store, "cid:a");
  const first = store.signalArchitect(p.id, "cid:a");
  assert.throws(() => store.signalArchitect(p.id, "cid:a"), (e: Error & { status?: number }) => e.status === 409);
  store.markDelivered(first.id);
  assert.ok(store.signalArchitect(p.id, "cid:a"));
});

test("a number question takes a number or numeric text, not true or a list", async () => {
  const { answersFor, questionsFrom } = await import("../src/domain.ts");
  const qs = questionsFrom([{ text: "How many people waited?", kind: "number" }]);
  assert.deepEqual(answersFor(qs, { q1: 12 }), { q1: 12 });
  assert.deepEqual(answersFor(qs, { q1: " 7 " }), { q1: 7 });
  for (const bad of [true, [], {}, "seven"]) assert.throws(() => answersFor(qs, { q1: bad }), /answer with a number/);
});

test("erasing an account withdraws faults on its sold, expired packets and keeps the photo the buyer paid for", () => {
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const cap = store.capture({ owner: "cid:a", note: "Collapsed fence along the canal.", placeLabel: "Canal", placeClass: "street" });
  store.addPhoto(cap.id, { type: "image/png", bytes: Buffer.alloc(64, 3), width: 8, height: 8, removed: [] }, true, "cid:a");
  const packet = store.refine(cap.id).packet!;
  store.decide(packet.id, "list", 40, "cid:a");
  store.signalArchitect(packet.id, "cid:a");
  const grant = store.license(packet.id, "cid:buyer");
  store.sweep(Date.parse(packet.expiresAt) + 1000);
  assert.equal(packet.status, "retired");
  store.eraseAccount("cid:a");
  assert.equal(store.signals.length, 0, "the waiting fault is withdrawn");
  assert.deepEqual(store.photoOfGrant(grant.id, "cid:buyer").bytes, Buffer.alloc(64, 3), "the buyer keeps the photo");
  assert.ok(store.delivery(grant.id, "cid:buyer").packet.observation, "and the text they paid for");
  assert.equal(store.captures.get(cap.id)!.note, "");
});

test("a submission left waiting 3 days reminds the buyer once; a new submission can remind again", async () => {
  const { SUBMISSION_NUDGE_MS } = await import("../src/domain.ts");
  const store = new HrvstBackend();
  store.credit("cid:buyer", 100, "top up");
  const mission = store.postMission({ buyer: "cid:buyer", title: "Shelf check", brief: "", rewardCredits: 50, placeClass: "street" });
  const a = keptPacket(store, "cid:field", "Shelf half empty, no price tags.");
  store.claimMission(mission.id, "cid:field");
  store.submitMission(mission.id, a.id, "cid:field");
  const nudges = () => store.activity.filter((x) => x.account === "cid:buyer" && x.kind === "submission_waiting").length;
  store.sweep(Date.now() + SUBMISSION_NUDGE_MS - 60_000);
  assert.equal(nudges(), 0, "not before 3 days");
  assert.equal(store.sweep(Date.now() + SUBMISSION_NUDGE_MS + 1000).reminders, 1);
  store.sweep(Date.now() + SUBMISSION_NUDGE_MS * 2);
  assert.equal(nudges(), 1, "only once per submission");
  store.rejectMission(mission.id, "cid:buyer");
  const b = keptPacket(store, "cid:field", "Second look: shelf refilled, tags back.");
  store.claimMission(mission.id, "cid:field");
  store.submitMission(mission.id, b.id, "cid:field");
  store.sweep(Date.now() + SUBMISSION_NUDGE_MS + 1000);
  assert.equal(nudges(), 2);
});

test("one busy account cannot push another person's activity out of the store", async () => {
  const { ACTIVITY_PER_ACCOUNT } = await import("../src/domain.ts");
  const store = new HrvstBackend();
  store.credit("cid:busy", 1_000_000, "top up");
  store.credit("cid:quiet", 100, "top up");
  const quiet = store.postMission({ buyer: "cid:quiet", title: "Quiet one", brief: "", rewardCredits: 5, placeClass: "street" });
  store.claimMission(quiet.id, "cid:field");
  for (let i = 0; i < ACTIVITY_PER_ACCOUNT * 3; i++) {
    const m = store.postMission({ buyer: "cid:busy", title: `Busy ${i}`, brief: "", rewardCredits: 5, placeClass: "street" });
    store.claimMission(m.id, `cid:f${i}`);
  }
  assert.equal(store.activity.filter((a) => a.account === "cid:busy").length, ACTIVITY_PER_ACCOUNT);
  assert.ok(store.activity.some((a) => a.account === "cid:quiet"), "the quiet account keeps its line");
  assert.equal(store.activity.filter((a) => a.account === "cid:busy").at(-1)!.title, `Busy ${ACTIVITY_PER_ACCOUNT * 3 - 1}`, "the newest are kept");
});
