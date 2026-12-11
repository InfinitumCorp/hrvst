import assert from "node:assert/strict";
import test from "node:test";
import { anomalies, type DailyState, type DayRollup } from "../src/harvest-daily.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 2, 12, 0);
const dayAgo = (n: number) => new Date(Math.floor((NOW - n * DAY) / DAY) * DAY).toISOString().slice(0, 10);

/** A stored, non-suppressed rollup with a steady baseline of `events` a day, plus optional overrides. */
function day(events: number, names: Record<string, number> = {}): DayRollup {
  const people = 10;
  return {
    people,
    events,
    sessions: people,
    names: Object.fromEntries(Object.entries({ "tab.market": events, ...names }).map(([n, e]) => [n, { people, events: e }])),
  };
}

function series(app: string, values: Array<[number, DayRollup?]>): DailyState {
  const days: Record<string, DayRollup> = {};
  values.forEach(([v, r], i) => {
    days[dayAgo(values.length - 1 - i)] = r ?? day(v, {});
  });
  return { [app]: days };
}

test("a steady app raises no flags, even with small day-to-day noise", () => {
  const values: Array<[number]> = [[100], [104], [97], [101], [99], [103], [98], [102], [100], [96], [105], [99], [101], [100], [102]];
  assert.deepEqual(anomalies(series("hrvst", values as Array<[number]>), "hrvst", 30, NOW), []);
});

test("a whole-app spike is flagged with its baseline and z-score", () => {
  const values: Array<[number]> = Array.from({ length: 14 }, (_, i) => [100 + (i % 3) - 1]);
  values.push([400]);
  const flags = anomalies(series("hrvst", values), "hrvst", 30, NOW);
  const spike = flags.find((f) => f.kind === "spike");
  assert.ok(spike, "spike found");
  assert.equal(spike.events, 400);
  assert.equal(spike.baseline, 100);
  assert.equal(spike.day, dayAgo(0));
  assert.ok(spike.z >= 3);
});

test("a drop to half or less of a healthy baseline is flagged as a drop", () => {
  const values: Array<[number]> = Array.from({ length: 14 }, (_, i) => [300 + (i % 2) * 10]);
  values.push([40]);
  const flags = anomalies(series("hrvst", values), "hrvst", 30, NOW);
  assert.ok(flags.some((f) => f.kind === "drop" && f.events === 40 && f.baseline === 305));
});

test("one event name that suddenly multiplies is flagged by name, and nothing names a person", () => {
  const values: Array<[number, DayRollup?]> = Array.from({ length: 14 }, (_, i) => [100, day(100, { "search.submit": 20 + (i % 2) })]);
  values.push([120, day(120, { "search.submit": 200 })]);
  const flags = anomalies(series("hrvst", values), "hrvst", 30, NOW);
  const named = flags.find((f) => f.kind === "name_spike");
  assert.equal(named?.name, "search.submit");
  assert.equal(named?.events, 200);
  assert.doesNotMatch(JSON.stringify(flags), /cid|people/);
});

test("too little history, tiny volumes and suppressed days give no flags", () => {
  const short: Array<[number]> = [[100], [100], [900]];
  assert.deepEqual(anomalies(series("hrvst", short), "hrvst", 30, NOW), [], "fewer than 7 baseline days");
  const tiny: Array<[number]> = Array.from({ length: 14 }, () => [5]);
  tiny.push([30]);
  assert.deepEqual(anomalies(series("hrvst", tiny), "hrvst", 30, NOW), [], "under the minimum event count");
  const state = series("hrvst", Array.from({ length: 14 }, (_, i) => [100 + (i % 2)]));
  state.hrvst![dayAgo(0)] = { people: 0, events: 0, sessions: 0, suppressed: true, names: {} };
  assert.deepEqual(anomalies(state, "hrvst", 30, NOW), []);
});

test("only the requested window is reported and an unknown app is empty", () => {
  const values: Array<[number]> = Array.from({ length: 14 }, (_, i) => [100 + (i % 3) - 1]);
  values.push([400]);
  values.push([100], [101], [99], [100]);
  const state = series("hrvst", values);
  assert.equal(anomalies(state, "hrvst", 3, NOW).filter((f) => f.kind === "spike").length, 0, "the spike is four days back, outside a 3-day window");
  assert.equal(anomalies(state, "hrvst", 30, NOW).filter((f) => f.kind === "spike").length, 1);
  assert.deepEqual(anomalies(state, "nope", 30, NOW), []);
});
