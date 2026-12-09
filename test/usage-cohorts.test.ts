import assert from "node:assert/strict";
import test from "node:test";
import { HrvstBackend } from "../src/domain.ts";
import { COHORT_MIN_PEOPLE } from "../src/usage.ts";

const APP = "cumulus-notes";

/** n people who share and pool; person i edits i+1 times and every third person also searches. */
function crowd(n: number, pooled = true) {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 10_000, "top up");
  for (let i = 0; i < n; i++) {
    const cid = `cid:p${String(i).padStart(2, "0")}`;
    s.usage.grant(cid, APP);
    if (pooled) s.usage.setPooled(cid, APP, true);
    s.usage.record(cid, APP, [
      ...Array.from({ length: i + 1 }, () => ({ name: "note.edit", props: { screen: `secret-${i}` } })),
      ...(i % 3 === 0 ? [{ name: "search" }] : []),
      ...(i === 0 ? [{ name: "rare.feature" }] : []),
    ]);
  }
  return s;
}

test("pooling is a second, separate yes", () => {
  const s = new HrvstBackend();
  assert.throws(() => s.usage.setPooled("cid:a", APP, true), /no usage has been collected/);
  s.usage.grant("cid:a", APP);
  assert.equal(s.usage.consents("cid:a")[0]!.pooled, undefined, "sharing alone does not pool");
  assert.equal(s.usage.setPooled("cid:a", APP, true).pooled, true);
  assert.equal(s.usage.setPooled("cid:a", APP, false).pooled, undefined);
});

test("no report, and no mention, below 10 people", () => {
  const s = crowd(COHORT_MIN_PEOPLE - 1);
  assert.deepEqual(s.usage.cohortsAvailable(), []);
  assert.throws(() => s.buyCohort(APP, "cid:buyer"), /not enough people/);
  const notPooled = crowd(15, false);
  assert.deepEqual(notPooled.usage.cohortsAvailable(), [], "sharing without pooling never counts");
});

test("a report holds only group figures, and rare actions are left out", () => {
  const s = crowd(12);
  assert.deepEqual(s.usage.cohortsAvailable(), [{ app: APP, days: 14, people: 10, priceCredits: 100 }], "priced on the shown 10, so the exact 12 stays hidden");
  const { report, priceCredits } = s.buyCohort(APP, "cid:buyer");
  assert.equal(priceCredits, 100);
  assert.equal(report.people, 10, "rounded down to a multiple of 5");
  assert.deepEqual(report.actions, [{ name: "note.edit", share: 1 }], "search (4 people) and rare.feature (1) are left out");
  assert.equal(report.medianActiveDays, 1);
  const text = JSON.stringify(report);
  assert.doesNotMatch(text, /cid:|secret-/);
});

test("the buyer pays per person, the platform keeps 15%, and each person gets an equal share and a feed line", () => {
  const s = crowd(12);
  s.buyCohort(APP, "cid:buyer");
  assert.equal(s.balance("cid:buyer"), 10_000 - 100);
  // 12 people shown as 10, so 100 credits: platform 15, pool 85; each share is 85 / 14 (the most people shown
  // as 10) = 6, so 12 get 6 each (72) and the remaining 13 go to the platform.
  for (let i = 0; i < 12; i++) assert.equal(s.balance(`cid:p${String(i).padStart(2, "0")}`), 6);
  assert.equal(s.balance("platform"), 28);
  const line = s.snapshotFor("cid:p03").activity[0]!;
  assert.deepEqual([line.kind, line.title, line.credits], ["cohort_sold", `${APP} app`, 6]);
  assert.equal(JSON.stringify(line).includes("cid:buyer"), false);
});

test("a buyer inside the group is refused, and one who cannot pay changes nothing", () => {
  const s = crowd(12);
  s.credit("cid:p05", 1000, "top up");
  assert.throws(() => s.buyCohort(APP, "cid:p05"), /you are part of this group/);
  assert.throws(() => s.buyCohort(APP, "cid:poor"), /not have enough/);
  assert.equal(s.balance("cid:p00"), 0);
});

test("leaving the pool or turning sharing off takes a person out of later reports", () => {
  const s = crowd(11);
  s.usage.setPooled("cid:p00", APP, false);
  assert.equal(s.usage.cohortsAvailable()[0]!.priceCredits, 100);
  s.usage.revoke("cid:p01", APP);
  assert.deepEqual(s.usage.cohortsAvailable(), []);
});

test("one buyer gets one report per app per window, so two reports cannot be compared", () => {
  const s = crowd(12);
  const now = Date.now();
  const bought = s.buyCohort(APP, "cid:buyer", 14, now);
  const paid = s.balance("cid:buyer");
  s.usage.setPooled("cid:p00", APP, false);
  const retry = s.buyCohort(APP, "cid:buyer", 14, now + 60_000);
  assert.deepEqual(retry, { report: bought.report, priceCredits: 0 }, "the same request again returns the report already paid for, unchanged");
  assert.equal(s.balance("cid:buyer"), paid, "and charges nothing");
  assert.equal(s.cohortSales.length, 1);
  assert.throws(() => s.buyCohort(APP, "cid:buyer", 7, now + 60_000), /already bought/, "a shorter window does not get round it");
  s.credit("cid:other-buyer", 500, "top up");
  s.buyCohort(APP, "cid:other-buyer", 14, now + 60_000);
  const again = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.throws(() => again.buyCohort(APP, "cid:buyer", 7, now + 120_000), /already bought/, "remembered across a restart");
  assert.deepEqual(again.buyCohort(APP, "cid:buyer", 14, now + 120_000).report, bought.report, "the report is kept across a restart");
  assert.equal(again.pruneCohortSales(now + 31 * 24 * 60 * 60 * 1000), 2, "records go after 30 days");
});

test("action shares are given to one decimal, so they do not reveal the exact head count", () => {
  for (const n of [12, 13, 14]) {
    const s = crowd(n);
    // Ten of the n people also use "export".
    for (let i = 0; i < 10; i++) s.usage.record(`cid:p${String(i).padStart(2, "0")}`, APP, [{ name: "export" }]);
    const { report } = s.buyCohort(APP, "cid:buyer");
    const share = report.actions.find((a) => a.name === "export")!.share;
    assert.equal(share * 10, Math.round(share * 10), `share ${share} for ${n} people has one decimal at most`);
  }
});

test("a member's share is the same for every group size shown alike, so it does not give the exact size away", () => {
  const shares = [10, 11, 12, 13, 14].map((n) => {
    const s = crowd(n);
    s.buyCohort(APP, "cid:buyer");
    return s.balance("cid:p00");
  });
  assert.deepEqual(new Set(shares).size, 1, `shares ${shares.join(", ")}`);
});
