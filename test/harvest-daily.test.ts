import assert from "node:assert/strict";
import test from "node:test";
import { DAILY_KEEP_DAYS, loadDaily, rollupAll, rollupDay, type DailyState } from "../src/harvest-daily.ts";
import { UsageLedger, USAGE_RETENTION_DAYS, type UsageEvent } from "../src/usage.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 2, 12, 0);
const ev = (name: string, ms: number, app = "hrvst"): UsageEvent => ({ app, name, at: new Date(ms).toISOString() });

test("a day with fewer than the minimum people is stored suppressed, and small names are left out", () => {
  const few = rollupDay([["cid:a", [ev("x", NOW)]], ["cid:b", [ev("x", NOW)]]]);
  assert.deepEqual(few, { people: 0, events: 0, sessions: 0, suppressed: true, names: {} });
  const people: Array<[string, UsageEvent[]]> = Array.from({ length: 5 }, (_, i) => [`cid:${i}`, [ev("tab.market", NOW), ev("search.submit:v2", NOW + 60_000), ev("tab.market", NOW + 3 * 60 * 60_000)]]);
  people.push(["cid:solo", [ev("rare.thing", NOW)]]);
  const r = rollupDay(people);
  assert.equal(r.people, 6);
  assert.equal(r.events, 16);
  assert.equal(r.sessions, 11, "a 3-hour gap is a new session");
  assert.deepEqual(r.names, { "tab.market": { people: 5, events: 10 }, "search.submit": { people: 5, events: 5 } }, "versions fold to the base name; one person's event is not kept");
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("rollups cover complete days, are redone while raw events exist, and outlive the raw events", () => {
  const u = new UsageLedger();
  const yesterday = NOW - DAY;
  for (let i = 0; i < 5; i++) u.record(`cid:d${i}`, "hrvst", [{ name: "tab.market", at: new Date(yesterday).toISOString() }, { name: "tab.market" }], NOW);
  assert.ok(u.rollup(NOW) > 0);
  assert.equal(u.rollup(NOW), 0, "nothing changed, nothing rewritten");
  const day = new Date(yesterday).toISOString().slice(0, 10);
  const report = u.dailyReport("hrvst", 30, NOW);
  assert.deepEqual(report.series.map((d) => d.day), [day], "today is not complete yet");
  assert.equal(report.series[0]!.people, 5);
  assert.deepEqual(report.totals, [{ name: "tab.market", events: 5 }]);

  // Saved and reloaded, then the raw events age out: the rollup stays.
  const later = NOW + (USAGE_RETENTION_DAYS + 2) * DAY;
  const reloaded = UsageLedger.fromJSON(JSON.parse(JSON.stringify(u.toJSON())));
  reloaded.rollup(later);
  assert.ok(reloaded.prune(later) > 0);
  assert.equal(reloaded.dailyReport("hrvst", 60, later).series[0]!.people, 5);
  // And it is forgotten after the keep period.
  const gone = NOW + (DAILY_KEEP_DAYS + 2) * DAY;
  reloaded.rollup(gone);
  assert.deepEqual(reloaded.dailyReport("hrvst", DAILY_KEEP_DAYS, gone).series, []);
});

test("a recent day whose people all erased is dropped from the rollups", () => {
  const state: DailyState = {};
  const yesterday = NOW - DAY;
  const people: Array<[string, UsageEvent[]]> = Array.from({ length: 5 }, (_, i) => [`cid:${i}`, [ev("a", yesterday)]]);
  rollupAll(state, people, USAGE_RETENTION_DAYS, NOW);
  assert.ok(state.hrvst);
  rollupAll(state, [], USAGE_RETENTION_DAYS, NOW);
  assert.equal(state.hrvst, undefined);
});

test("loading keeps only well-formed rollups and never a small row", () => {
  const loaded = loadDaily({
    hrvst: {
      "2026-11-30": { people: 7, events: 20, sessions: 9, names: { "tab.market": { people: 6, events: 12 }, "tiny": { people: 1, events: 1 }, "Bad Name": { people: 9, events: 9 } } },
      "2026-11-29": { people: 2, events: 2, sessions: 2, names: { a: { people: 2, events: 2 } } },
      "nope": { people: 9, events: 9, sessions: 9, names: {} },
      "2026-11-28": { people: -1, events: 1, sessions: 1 },
    },
    "Bad App": { "2026-11-30": { people: 9, events: 9, sessions: 9, names: {} } },
  });
  assert.deepEqual(Object.keys(loaded), ["hrvst"]);
  assert.deepEqual(loaded.hrvst!["2026-11-30"]!.names, { "tab.market": { people: 6, events: 12 } });
  assert.equal(loaded.hrvst!["2026-11-29"]!.suppressed, true);
  assert.equal(Object.keys(loaded.hrvst!).length, 2);
  assert.deepEqual(loadDaily("junk"), {});
});
