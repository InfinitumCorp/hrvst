import assert from "node:assert/strict";
import test from "node:test";
import { appDashboard, type DailyState, type DayRollup } from "../src/harvest-daily.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 5, 12, 0);
const dayAgo = (n: number) => new Date(Math.floor((NOW - n * DAY) / DAY) * DAY).toISOString().slice(0, 10);
const rollup = (events: number, extra: Partial<DayRollup> = {}): DayRollup => ({
  people: 10,
  events,
  sessions: 10,
  names: { "tab.market": { people: 10, events } },
  ...extra,
});

test("each app gets this window's events against the window before it, with the change in percent", () => {
  const state: DailyState = {
    hrvst: { [dayAgo(0)]: rollup(120), [dayAgo(1)]: rollup(80), [dayAgo(10)]: rollup(100), [dayAgo(20)]: rollup(100) },
  };
  const [row] = appDashboard(state, 7, NOW);
  assert.equal(row!.app, "hrvst");
  assert.equal(row!.events, 200);
  assert.equal(row!.previousEvents, 100, "days 8 to 14 back make the previous window");
  assert.equal(row!.changePct, 100);
  assert.equal(row!.activeDays, 2);
  assert.equal(row!.lastDay, dayAgo(0));
  assert.equal(row!.eventsLastDay, 120);
  assert.equal(row!.avgPerDay, 28.6);
});

test("a suppressed day counts for nothing, and an empty previous window gives no change figure", () => {
  const state: DailyState = {
    scalvs: { [dayAgo(0)]: { people: 2, events: 999, sessions: 2, suppressed: true, names: {} }, [dayAgo(2)]: rollup(40) },
  };
  const [row] = appDashboard(state, 7, NOW);
  assert.equal(row!.events, 40);
  assert.equal(row!.lastDay, dayAgo(2));
  assert.equal(row!.changePct, null);
});

test("apps are listed busiest first, with ties by name, and an app with no days in the window still appears", () => {
  const state: DailyState = {
    zeta: { [dayAgo(0)]: rollup(50) },
    alpha: { [dayAgo(0)]: rollup(50) },
    quiet: { [dayAgo(60)]: rollup(5) },
  };
  const rows = appDashboard(state, 30, NOW);
  assert.deepEqual(rows.map((r) => r.app), ["alpha", "zeta", "quiet"]);
  assert.equal(rows[2]!.events, 0);
  assert.equal(rows[2]!.lastDay, null);
  assert.equal(rows[2]!.eventsLastDay, 0);
});

test("the dashboard row carries the anomaly count for its window and names no person", () => {
  const base: DailyState = { hrvst: {} };
  for (let n = 20; n >= 1; n--) base.hrvst![dayAgo(n)] = rollup(100);
  base.hrvst![dayAgo(0)] = rollup(900);
  const [row] = appDashboard(base, 7, NOW);
  assert.ok(row!.anomalies >= 1, "a spike on the last day is flagged");
  assert.equal(JSON.stringify(row).includes("people"), false, "rows carry counts only");
});
