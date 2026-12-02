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
  assert.deepEqual(s.usage.cohortsAvailable(), [{ app: APP, days: 14, people: 10, priceCredits: 100 }]);
  const { report, priceCredits } = s.buyCohort(APP, "cid:buyer");
  assert.equal(priceCredits, 100, "priced on the rounded count, so the price does not reveal the exact size");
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
  // 100 credits (10 counted people): platform exactly 15; the pool of 85 is split over all 12, 7 each
  // and the one credit left over to one of them, so nothing is lost to rounding.
  const got = Array.from({ length: 12 }, (_, i) => s.balance(`cid:p${String(i).padStart(2, "0")}`));
  assert.equal(got.reduce((a, b) => a + b, 0), 85);
  assert.ok(got.every((c) => c === 7 || c === 8));
  assert.equal(s.balance("platform"), 15);
  const line = s.snapshotFor("cid:p03").activity[0]!;
  assert.deepEqual([line.kind, line.title, line.credits], ["cohort_sold", `${APP} app`, s.balance("cid:p03")]);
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
  s.buyCohort(APP, "cid:buyer", 14, now);
  s.usage.setPooled("cid:p00", APP, false);
  assert.throws(() => s.buyCohort(APP, "cid:buyer", 14, now + 60_000), /already bought/);
  assert.throws(() => s.buyCohort(APP, "cid:buyer", 7, now + 60_000), /already bought/, "a shorter window does not get round it");
  s.credit("cid:other-buyer", 500, "top up");
  s.buyCohort(APP, "cid:other-buyer", 14, now + 60_000);
  const again = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.throws(() => again.buyCohort(APP, "cid:buyer", 14, now + 120_000), /already bought/, "remembered across a restart");
  assert.equal(again.pruneCohortSales(now + 31 * 24 * 60 * 60 * 1000), 2, "records go after 30 days");
});

test("action shares do not give away the exact group size", () => {
  const shares = [10, 11, 12, 13, 14].map((n) => {
    const s = crowd(n);
    // Exactly ten of them save.
    for (let i = 0; i < 10; i++) s.usage.record(`cid:p${String(i).padStart(2, "0")}`, APP, [{ name: "note.save" }]);
    return s.usage.cohortReport(APP).report.actions.find((a) => a.name === "note.save")!.share;
  });
  assert.deepEqual(shares, [1, 1, 1, 1, 1]);
});
