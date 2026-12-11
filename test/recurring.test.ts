import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, RECUR_MAX_TIMES } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

const DAY = 24 * 60 * 60 * 1000;
const ask = { buyer: "cid:buyer", title: "Queue at the tills, Mondays", brief: "How many people waiting? No faces.", rewardCredits: 20, placeClass: "retail" as const };

test("the first occurrence is posted now and each later one when it falls due, until done", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const now = Date.now();
  const { recurrence, mission } = s.postRecurring(ask, 7, 3, now);
  assert.deepEqual(mission.series, { id: recurrence.id, index: 1, size: 3 });
  assert.equal(Date.parse(mission.deadline!), now + 7 * DAY, "an occurrence lapses before the next comes");
  assert.equal(s.balance("cid:buyer"), 980, "only the first reward is held");

  assert.equal(s.sweep(now + 6 * DAY).missionsPosted, 0);
  const second = s.sweep(now + 7 * DAY + 1000);
  assert.deepEqual([second.missionsLapsed, second.missionsPosted], [1, 1], "the first lapses, the second is posted");
  assert.equal(s.balance("cid:buyer"), 980, "the lapsed reward came back before the next was held");
  assert.equal(s.sweep(now + 14 * DAY + 1000).missionsPosted, 1);
  assert.equal(s.sweep(now + 21 * DAY + 1000).missionsPosted, 0, "three in all");

  const r = s.recurrences.get(recurrence.id)!;
  assert.deepEqual([r.status, r.posted, r.nextAt], ["done", 3, undefined]);
  const series = r.missionIds.map((id) => s.missions.get(id)!.series!.index);
  assert.deepEqual(series, [1, 2, 3]);
  const feed = s.snapshotFor("cid:buyer").activity!.filter((a: { kind: string }) => a.kind === "recurring_posted");
  assert.equal(feed.length, 2);
  assert.deepEqual(s.snapshotFor("cid:buyer").recurrences!.map((x) => x.id), [recurrence.id]);
  assert.equal(s.snapshotFor("cid:other").recurrences!.length, 0, "nobody else sees it");
});

test("an occurrence posted late still lapses before the next one, so a buyer who can cover one reward is not stopped", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 20, "top up");
  const now = Date.now();
  const { recurrence } = s.postRecurring(ask, 7, 3, now);
  assert.equal(s.balance("cid:buyer"), 0);
  // The second occurrence is posted 30 s after it fell due (the sweep runs once a minute).
  assert.equal(s.sweep(now + 7 * DAY + 30_000).missionsPosted, 1);
  const second = s.missions.get(recurrence.missionIds[1]!)!;
  assert.equal(Date.parse(second.deadline!), now + 14 * DAY, "it lapses by the time the third comes, not 30 s after");
  // After a restart the sweep runs at another second: 10 s after the third falls due.
  const third = s.sweep(now + 14 * DAY + 10_000);
  assert.deepEqual([third.missionsLapsed, third.missionsPosted], [1, 1], "the second lapsed and its reward paid for the third");
  assert.equal(recurrence.status, "done");
  assert.equal(s.balance("cid:buyer"), 0);
});

test("bad schedules are refused", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  for (const bad of [0, 31, 1.5]) assert.throws(() => s.postRecurring(ask, bad, 3), /everyDays must be a whole number from 1 to 30/);
  for (const bad of [1, RECUR_MAX_TIMES + 1, 2.5]) assert.throws(() => s.postRecurring(ask, 7, bad), /times must be a whole number from 2/);
  assert.throws(() => s.postRecurring({ ...ask, deadlineDays: 10 }, 7, 3), /cannot be longer than the gap/);
  assert.equal(s.postRecurring({ ...ask, deadlineDays: 2 }, 7, 3).recurrence.template.deadlineDays, 2);
  assert.equal(s.recurrences.size, 1, "nothing was kept from the refused ones");
});

test("the buyer can stop it; running out of credits stops it too; a late sweep posts one, not a backlog", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const now = Date.now();
  const a = s.postRecurring(ask, 1, 5, now).recurrence;
  assert.throws(() => s.stopRecurring(a.id, "cid:eve"), /buyer/);
  s.stopRecurring(a.id, "cid:buyer");
  assert.deepEqual([a.status, a.stoppedReason], ["stopped", "buyer"]);
  assert.throws(() => s.stopRecurring(a.id, "cid:buyer"), /already stopped/);
  assert.equal(s.sweep(now + 2 * DAY).missionsPosted, 0);

  const late = s.postRecurring(ask, 1, 5, now).recurrence;
  assert.equal(s.sweep(now + 4 * DAY).missionsPosted, 1, "four days late, still one");
  assert.equal(Date.parse(late.nextAt!), now + 5 * DAY);

  const poor = new HrvstBackend();
  poor.credit("cid:buyer", 30, "top up");
  const p = poor.postRecurring(ask, 2, 4, now).recurrence;
  const first = p.missionIds[0]!;
  poor.claimMission(first, "cid:ann");
  const cap = poor.capture({ owner: "cid:ann", note: "Nine people waiting, two tills open.", placeLabel: "Tills", placeClass: "retail" });
  const packet = poor.refine(cap.id, false, "cid:ann").packet!;
  poor.decide(packet.id, "keep", undefined, "cid:ann");
  poor.submitMission(first, packet.id, "cid:ann");
  // A submitted occurrence waits for the buyer, so its 20 stays held and 10 cannot cover the next.
  const swept = poor.sweep(now + 2 * DAY + 1000);
  assert.deepEqual([swept.missionsLapsed, swept.missionsPosted], [0, 0]);
  assert.deepEqual([p.status, p.stoppedReason, p.posted], ["stopped", "funds", 1]);
  assert.equal(poor.balance("cid:buyer"), 10, "nothing more was taken");
  const told = poor.snapshotFor("cid:buyer").activity!.find((a: { kind: string }) => a.kind === "recurring_stopped")!;
  assert.equal(told.credits, 20, "the buyer hears how much the next one needed");

  const gone = new HrvstBackend();
  gone.credit("cid:buyer", 1000, "top up");
  const g = gone.postRecurring(ask, 7, 3, now).recurrence;
  gone.eraseAccount("cid:buyer");
  assert.deepEqual([g.status, g.stoppedReason], ["stopped", "erased"]);
});

test("POST /v1/missions with everyDays and times, and POST /v1/recurrences/:id/stop", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const post = (path: string, body: unknown) => fetch(`${root}${path}`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const made = await post("/missions", { ...ask, buyer: "cid:retail", everyDays: 7, times: 4 });
    assert.equal(made.status, 201);
    const { recurrence, mission } = await made.json();
    assert.deepEqual([recurrence.everyDays, recurrence.times, mission.series.index], [7, 4, 1]);
    assert.equal((await post("/missions", { ...ask, buyer: "cid:retail", everyDays: 7, times: 4, copies: 3 })).status, 400);
    assert.equal((await post("/missions", { ...ask, buyer: "cid:retail", everyDays: 7 })).status, 400, "times is needed");
    const stopped = await (await post(`/recurrences/${recurrence.id}/stop`, { buyer: "cid:retail" })).json();
    assert.equal(stopped.status, "stopped");
    assert.equal((await post("/recurrences/rec_nope/stop", {})).status, 404);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("the same packet sent to the next round is not charged to the buyer a second time", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const now = Date.now();
  const { mission: first } = s.postRecurring(ask, 7, 3, now);
  const cap = s.capture({ owner: "cid:field", note: "Eight people waiting at the tills.", placeLabel: "Shop", placeClass: "retail" });
  const packet = s.refine(cap.id, false, "cid:field").packet!;
  s.decide(packet.id, "keep", undefined, "cid:field");
  s.claimMission(first.id, "cid:field");
  s.submitMission(first.id, packet.id, "cid:field");
  s.acceptMission(first.id, "cid:buyer");

  s.sweep(now + 7 * DAY + 1000);
  const paid = s.balance("cid:buyer"); // after the next round's reward is held in escrow
  const second = [...s.missions.values()].find((m) => m.series?.index === 2)!;
  s.claimMission(second.id, "cid:field");
  s.submitMission(second.id, packet.id, "cid:field");
  assert.throws(() => s.acceptMission(second.id, "cid:buyer"), (e: Error & { status?: number }) => /already hold this observation/.test(e.message) && e.status === 409);
  assert.equal(s.balance("cid:buyer"), paid, "nothing more was charged");
  assert.equal(s.grants.filter((g) => g.packetId === packet.id).length, 1, "no second licence for the same packet");
  assert.equal(s.rejectMission(second.id, "cid:buyer").status, "open", "the buyer turns it down and the round reopens");
});
