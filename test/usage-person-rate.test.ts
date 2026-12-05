import assert from "node:assert/strict";
import test from "node:test";
import { UsageLedger, USAGE_PERSON_EVENTS_PER_MINUTE } from "../src/usage.ts";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const batch = (n: number, tag = "a") => Array.from({ length: n }, (_, i) => ({ name: "tab.market", eid: `${tag}evt${String(i).padStart(4, "0")}x` }));

// Sends n events in batches of 100 (the ingest limit) and sums what was accepted and refused.
function send(u: UsageLedger, cid: string, app: string, n: number, tag: string, at: number) {
  const total = { accepted: 0, rejected: {} as Record<string, number> };
  for (let sent = 0; sent < n; sent += 100) {
    const r = u.record(cid, app, batch(Math.min(100, n - sent), `${tag}${sent}`), at);
    total.accepted += r.accepted;
    for (const [k, v] of Object.entries(r.rejected ?? {})) total.rejected[k] = (total.rejected[k] ?? 0) + v;
  }
  return total;
}

test("one person is capped per app per minute, and the rest is reported as person_rate", () => {
  const u = new UsageLedger();
  const cap = USAGE_PERSON_EVENTS_PER_MINUTE;
  assert.equal(send(u, "cid:a", "hrvst", cap - 2, "x", NOW).accepted, cap - 2);
  const over = send(u, "cid:a", "hrvst", 5, "y", NOW + 1000);
  assert.equal(over.accepted, 2, "two more fit under the minute cap");
  assert.deepEqual(over.rejected, { person_rate: 3 });
});

test("the cap resets with the next minute and is per person and per app", () => {
  const u = new UsageLedger();
  const cap = USAGE_PERSON_EVENTS_PER_MINUTE;
  send(u, "cid:a", "hrvst", cap, "p", NOW);
  assert.equal(send(u, "cid:a", "hrvst", 1, "q", NOW + 59_000).accepted, 0, "still the same minute");
  assert.equal(send(u, "cid:a", "hrvst", 1, "r", NOW + 60_000).accepted, 1, "a new minute starts fresh");
  assert.equal(send(u, "cid:b", "hrvst", 1, "s", NOW).accepted, 1, "another person is not counted");
  assert.equal(send(u, "cid:a", "scalvs", 1, "t", NOW).accepted, 1, "another app is not counted");
});

test("a refused batch stores nothing for that person and app", () => {
  const u = new UsageLedger();
  const cap = USAGE_PERSON_EVENTS_PER_MINUTE;
  send(u, "cid:a", "hrvst", cap, "m", NOW);
  send(u, "cid:a", "hrvst", 10, "n", NOW);
  assert.equal(u.events("cid:a", "hrvst").length, cap, "only the first full minute's events are kept");
});
