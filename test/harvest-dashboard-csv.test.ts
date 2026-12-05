import assert from "node:assert/strict";
import test from "node:test";
import { dashboardCsv } from "../src/harvest-daily.ts";

test("the dashboard CSV has one line per app with a header, and blank cells where there is no baseline", () => {
  const csv = dashboardCsv([
    { app: "hrvst", events: 120, previousEvents: 100, changePct: 20, activeDays: 6, avgPerDay: 4, lastDay: "2026-12-04", eventsLastDay: 30, anomalies: 1 },
    { app: "scalvs", events: 9, previousEvents: 0, changePct: null, activeDays: 2, avgPerDay: 0.3, lastDay: null, eventsLastDay: 0, anomalies: 0 },
  ]);
  const lines = csv.trim().split(/\r?\n/);
  assert.equal(lines[0], "app,events,previous_events,change_pct,active_days,avg_per_day,last_active_day,anomalies");
  assert.equal(lines.length, 3);
  assert.equal(lines[1], "hrvst,120,100,20,6,4,2026-12-04,1");
  assert.equal(lines[2], "scalvs,9,0,,2,0.3,,0");
});

test("an app name that looks like a spreadsheet formula is escaped in the dashboard CSV", () => {
  const csv = dashboardCsv([{ app: "=HYPERLINK(\"x\")", events: 1, previousEvents: 0, changePct: null, activeDays: 1, avgPerDay: 0, lastDay: null, eventsLastDay: 1, anomalies: 0 }]);
  assert.ok(!csv.split(/\r?\n/)[1]!.startsWith("="), "a leading = is neutralised");
});
