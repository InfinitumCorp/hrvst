import assert from "node:assert/strict";
import test from "node:test";
import { UsageLedger, USAGE_APP_DAILY_EVENTS } from "../src/usage.ts";

const NOW = Date.UTC(2026, 11, 4, 12, 0);
const batch = (n: number) => Array.from({ length: n }, (_, i) => ({ name: "tab.market", eid: `evt${String(i).padStart(4, "0")}x` }));

test("an app's accepted events are capped per UTC day, and the rest of a batch is reported as app_quota", () => {
  const u = new UsageLedger(5);
  const first = u.record("cid:a", "hrvst", batch(3), NOW);
  assert.equal(first.accepted, 3);
  const second = u.record("cid:b", "hrvst", batch(4), NOW);
  assert.equal(second.accepted, 2, "two of four fit under the 5-event daily quota for the app");
  assert.deepEqual(second.rejected, { app_quota: 2 });
  const third = u.record("cid:c", "hrvst", batch(2), NOW);
  assert.equal(third.accepted, 0);
  assert.deepEqual(third.rejected, { app_quota: 2 });
});

test("the quota is per app and resets on the next UTC day", () => {
  const u = new UsageLedger(2);
  assert.equal(u.record("cid:a", "hrvst", batch(2), NOW).accepted, 2);
  assert.equal(u.record("cid:a", "scalvs", batch(2), NOW).accepted, 2, "another app has its own quota");
  assert.equal(u.record("cid:n", "hrvst", batch(2), NOW + 24 * 60 * 60 * 1000).accepted, 2, "a new day starts fresh");
});

test("the default quota is a generous, named constant", () => {
  assert.equal(USAGE_APP_DAILY_EVENTS, 500_000);
  assert.equal(new UsageLedger().record("cid:a", "hrvst", batch(3), NOW).accepted, 3);
});
