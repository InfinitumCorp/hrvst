import assert from "node:assert/strict";
import test from "node:test";
import { ACTIVITY_CAP, ACTIVITY_PER_ACCOUNT, HrvstBackend, OPEN_CLAIMS_PER_PERSON, RECLAIM_WAIT_MS } from "../src/domain.ts";

const DAY = 24 * 60 * 60 * 1000;

function store() {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  return s;
}

function packetOf(s: HrvstBackend, owner: string, note: string, label = "Tram stop") {
  const cap = s.capture({ owner, note, placeLabel: label, placeClass: "street" });
  return s.refine(cap.id).packet!;
}

const kinds = (s: HrvstBackend, cid: string) => s.snapshotFor(cid).activity.map((a) => a.kind);

test("a sale tells the contributor what they earned, and nobody else", () => {
  const s = store();
  const p = packetOf(s, "cid:field", "Pothole by the tram stop.");
  s.decide(p.id, "list", 30);
  s.license(p.id, "cid:buyer");
  const [line] = s.snapshotFor("cid:field").activity;
  assert.deepEqual([line!.kind, line!.title, line!.credits, line!.packetId], ["sold", "Tram stop", 25, p.id]);
  assert.equal(JSON.stringify(line).includes("cid:buyer"), false);
  assert.deepEqual(kinds(s, "cid:buyer"), []);
});

test("each mission step reaches the other side, newest first", () => {
  const s = store();
  const m = s.postMission({ buyer: "cid:buyer", title: "Ramps", brief: "", rewardCredits: 40, placeClass: "street" });
  s.claimMission(m.id, "cid:passer");
  s.releaseMission(m.id, "cid:passer");
  s.claimMission(m.id, "cid:field");
  const first = packetOf(s, "cid:field", "Kerb ramp missing at the north crossing.");
  s.decide(first.id, "keep");
  s.submitMission(m.id, first.id, "cid:field");
  s.rejectMission(m.id, "cid:buyer");
  s.claimMission(m.id, "cid:field");
  const second = packetOf(s, "cid:field", "Kerb ramp cracked at the south crossing.");
  s.decide(second.id, "keep");
  s.submitMission(m.id, second.id, "cid:field");
  s.acceptMission(m.id, "cid:buyer");

  assert.deepEqual(kinds(s, "cid:buyer"), ["mission_submitted", "mission_claimed", "mission_submitted", "mission_claimed", "mission_released", "mission_claimed"]);
  assert.deepEqual(kinds(s, "cid:field"), ["submission_accepted", "submission_rejected"]);
  assert.equal(s.snapshotFor("cid:field").activity[0]!.credits, 34);
  for (const cid of ["cid:buyer", "cid:field"]) {
    const other = cid === "cid:buyer" ? "cid:field" : "cid:buyer";
    assert.equal(JSON.stringify(s.snapshotFor(cid).activity).includes(other), false);
  }
});

test("lapses, stale-claim cancels and expiries are reported", () => {
  const s = store();
  const open = s.postMission({ buyer: "cid:buyer", title: "Open", brief: "", rewardCredits: 10, placeClass: "street", deadlineDays: 1 });
  const claimed = s.postMission({ buyer: "cid:buyer", title: "Claimed", brief: "", rewardCredits: 10, placeClass: "street", deadlineDays: 1 });
  s.claimMission(claimed.id, "cid:field");
  const p = packetOf(s, "cid:field", "Faded crossing paint.");
  s.decide(p.id, "list", 10);
  s.sweep(Date.now() + 200 * DAY);
  const buyer = s.snapshotFor("cid:buyer").activity.filter((a) => a.kind === "mission_lapsed");
  assert.deepEqual(buyer.map((a) => [a.missionId, a.credits]).sort(), [[claimed.id, 10], [open.id, 10]].sort());
  assert.deepEqual(kinds(s, "cid:field").slice(0, 2).sort(), ["mission_lapsed", "packet_expired"]);

  const stale = s.postMission({ buyer: "cid:buyer", title: "Stale", brief: "", rewardCredits: 10, placeClass: "street" });
  s.claimMission(stale.id, "cid:field");
  stale.claimedAt = new Date(Date.now() - 8 * DAY).toISOString();
  s.cancelMission(stale.id, "cid:buyer");
  assert.equal(kinds(s, "cid:field")[0], "claim_cancelled");
});

test("the feed survives a restart, old files load without one, and erasing clears it", () => {
  const s = store();
  const p = packetOf(s, "cid:field", "Loose drain cover.");
  s.decide(p.id, "list", 20);
  s.license(p.id, "cid:buyer");
  const again = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.deepEqual(kinds(again, "cid:field"), ["sold"]);

  const old = s.toJSON() as Record<string, unknown>;
  delete old.activity;
  assert.deepEqual(HrvstBackend.fromJSON(old as never).snapshotFor("cid:field").activity, []);

  s.eraseAccount("cid:field");
  assert.deepEqual(kinds(s, "cid:field"), []);
});

test("claiming and releasing someone's mission over and over cannot push other people's lines out", () => {
  const s = store();
  const p = packetOf(s, "cid:field", "Pothole by the tram stop.");
  s.decide(p.id, "list", 30);
  s.license(p.id, "cid:buyer");
  const m = s.postMission({ buyer: "cid:buyer", title: "Ramps", brief: "", rewardCredits: 40, placeClass: "street" });
  // One person must wait between giving a mission back and claiming it again, so the flood comes from many.
  for (let i = 0; i < ACTIVITY_CAP; i++) {
    s.claimMission(m.id, `cid:pest${i}`);
    s.releaseMission(m.id, `cid:pest${i}`);
  }
  assert.deepEqual(kinds(s, "cid:field"), ["sold"], "the contributor's sale is still there");
  assert.equal(s.activity.filter((a) => a.account === "cid:buyer").length, ACTIVITY_PER_ACCOUNT, "the flooded feed stays at its cap");
  assert.equal(kinds(s, "cid:buyer")[0], "mission_released", "and keeps the newest lines");

  // After a restart the counts are rebuilt from the saved feed, and the cap still holds.
  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  back.claimMission(m.id, "cid:pest-after");
  assert.equal(back.activity.filter((a) => a.account === "cid:buyer").length, ACTIVITY_PER_ACCOUNT);
  assert.deepEqual(kinds(back, "cid:field"), ["sold"]);
});

test("the download holds every activity line kept, not only the 50 the board shows", () => {
  const s = store();
  const m = s.postMission({ buyer: "cid:buyer", title: "Ramps", brief: "", rewardCredits: 40, placeClass: "street" });
  for (let i = 0; i < 120; i++) {
    s.claimMission(m.id, `cid:p${i}`);
    s.releaseMission(m.id, `cid:p${i}`);
  }
  const kept = s.activity.filter((a) => a.account === "cid:buyer");
  assert.equal(kept.length, ACTIVITY_PER_ACCOUNT);
  assert.equal(s.snapshotFor("cid:buyer").activity.length, 50);
  const exported = s.exportFor("cid:buyer").activity;
  assert.equal(exported.length, ACTIVITY_PER_ACCOUNT);
  assert.deepEqual(exported.map((a) => a.id), kept.map((a) => a.id).reverse(), "newest first, as on the board");
  assert.deepEqual(exported.slice(0, 50), s.snapshotFor("cid:buyer").activity);
  assert.equal(s.exportFor("cid:p0").activity.length, 0, "nobody else's lines");
});

test("a person holds at most OPEN_CLAIMS_PER_PERSON claimed missions, and waits before claiming one they gave back", () => {
  const s = store();
  const post = (i: number) => s.postMission({ buyer: "cid:buyer", title: `Ramp ${i}`, brief: "", rewardCredits: 5, placeClass: "street" });
  const missions = Array.from({ length: OPEN_CLAIMS_PER_PERSON + 1 }, (_, i) => post(i));
  for (const m of missions.slice(0, OPEN_CLAIMS_PER_PERSON)) s.claimMission(m.id, "cid:hoarder");
  const last = missions.at(-1)!;
  assert.throws(() => s.claimMission(last.id, "cid:hoarder"), (e: Error & { status?: number }) => /already hold 10 claimed missions/.test(e.message) && e.status === 409);
  assert.equal(s.claimMission(last.id, "cid:field").claimer, "cid:field", "someone else can still take it");

  // Giving one back frees a place, but not for re-taking that same mission straight away.
  const first = missions[0]!;
  s.releaseMission(first.id, "cid:hoarder");
  assert.throws(() => s.claimMission(first.id, "cid:hoarder"), (e: Error & { status?: number }) => /gave this mission back/.test(e.message) && e.status === 429);
  assert.equal(s.claimMission(post(99).id, "cid:hoarder").claimer, "cid:hoarder", "a different mission is fine");
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + RECLAIM_WAIT_MS + 1000;
    s.releaseMission(missions[1]!.id, "cid:hoarder");
    assert.equal(s.claimMission(first.id, "cid:hoarder").claimer, "cid:hoarder", "after the wait it can be claimed again");
  } finally {
    Date.now = realNow;
  }
});
