import assert from "node:assert/strict";
import test from "node:test";
import { retention } from "../src/harvest.ts";
import type { UsageEvent } from "../src/usage.ts";

const DAY = 86_400_000;

// Regression: minimums were once taken with Math.min(...set), which throws a RangeError on huge sets.
test("retention handles a person active on a very large number of distinct days", () => {
  const start = Date.UTC(2000, 0, 1);
  const N = 150_000;
  const events: UsageEvent[] = Array.from({ length: N }, (_, i) => ({ app: "hrvst", name: "app.open", at: new Date(start + i * DAY).toISOString() }));
  const rows = retention([["cid:big", events]], start + N * DAY, 30, [1], 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cohort, "2000-01-01");
  assert.equal(rows[0].people, 1);
});
