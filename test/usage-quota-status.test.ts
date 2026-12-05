import assert from "node:assert/strict";
import test from "node:test";
import { UsageLedger, USAGE_PERSON_EVENTS_PER_MINUTE } from "../src/usage.ts";

const NOW = Date.UTC(2026, 11, 5, 12, 0);
const batch = (n: number) => Array.from({ length: n }, (_, i) => ({ name: "tab.market", eid: `evt${String(i).padStart(4, "0")}x` }));

test("quota status shows today's accepted events per app against the limit, with no person named", () => {
  const u = new UsageLedger(10);
  u.record("cid:a", "hrvst", batch(4), NOW);
  u.record("cid:b", "hrvst", batch(3), NOW);
  u.record("cid:c", "scalvs", batch(1), NOW);
  const status = u.quotaStatus(NOW);
  assert.deepEqual(status, [
    { app: "hrvst", day: "2026-12-05", used: 7, limit: 10, percent: 70, perPersonPerMinute: USAGE_PERSON_EVENTS_PER_MINUTE },
    { app: "scalvs", day: "2026-12-05", used: 1, limit: 10, percent: 10, perPersonPerMinute: USAGE_PERSON_EVENTS_PER_MINUTE },
  ]);
  assert.ok(!JSON.stringify(status).includes("cid:"), "no Cumulus ID appears in the quota view");
});

test("quota status drops apps whose counter belongs to an earlier day and caps the percent at 100", () => {
  const u = new UsageLedger(2);
  u.record("cid:a", "hrvst", batch(2), NOW);
  assert.equal(u.quotaStatus(NOW + 24 * 60 * 60 * 1000).length, 0, "yesterday's count is not today's use");
  const full = u.quotaStatus(NOW);
  assert.equal(full[0]!.percent, 100);
  assert.equal(full[0]!.used, 2);
});
