import assert from "node:assert/strict";
import test from "node:test";
import { buildReport, REPORTS } from "../src/harvest.ts";
import { reportCsv } from "../src/server.ts";
import type { UsageEvent } from "../src/usage.ts";

const DAY = 86_400_000;
const BASE = Date.UTC(2026, 10, 2, 9, 0); // Monday 2 Nov 2026
const ev = (name: string, ms: number, props?: Record<string, string>): UsageEvent => ({ app: "hrvst", name, at: new Date(ms).toISOString(), ...(props ? { props } : {}) });
const NOW = BASE + 28 * DAY;

/** n people first seen in week 0 from `source`, of whom `back` return in week 1. */
function group(prefix: string, n: number, back: number, source: string, platform: string): Array<[string, UsageEvent[]]> {
  return Array.from({ length: n }, (_, i) => {
    const events = [
      ev("campaign.touch", BASE + i * 60_000, { utm_source: source }),
      ev("app.open", BASE + i * 60_000 + 1000, { platform }),
      ev("screen.view", BASE + i * 60_000 + 2000, { route: "/market" }),
      ev("feature.use", BASE + i * 60_000 + 10 * 60_000, { feature: "capture" }),
    ];
    if (i < back) events.push(ev("app.open", BASE + 8 * DAY + i * 60_000, { platform }));
    return [`cid:${prefix}${i}`, events];
  });
}

test("cohorts and sessions are listed reports", () => {
  assert.ok(REPORTS.includes("cohorts"));
  assert.ok(REPORTS.includes("sessions"));
});

test("weekly cohorts: share active in later weeks, split by source, small groups suppressed", () => {
  const people = [...group("a", 10, 6, "newsletter", "android"), ...group("b", 6, 0, "telegram", "web"), ...group("c", 3, 3, "x", "ios")];
  const all = buildReport("cohorts", people, 30, NOW) as Array<{ cohort: string; people: number; weeks: Array<{ week: number; share: number | null }> }>;
  assert.equal(all.length, 1);
  assert.equal(all[0]!.cohort, "2026-11-02", "cohorts start on a Monday");
  assert.equal(all[0]!.people, 19);
  assert.deepEqual(all[0]!.weeks.slice(0, 2), [{ week: 0, share: 1 }, { week: 1, share: Math.round((9 / 19) * 100) / 100 }]);
  const bySource = buildReport("cohorts", people, 30, NOW, { by: "utm_source" }) as Array<Record<string, unknown>>;
  assert.deepEqual(bySource.map((r) => r.utm_source).sort(), ["newsletter", "telegram"], "a 3-person source is left out");
  const telegram = bySource.find((r) => r.utm_source === "telegram") as { weeks: Array<{ share: number | null }> };
  assert.equal(telegram.weeks[1]!.share, 0);
  const byPlatform = buildReport("cohorts", people, 30, NOW, { by: "platform" }) as Array<Record<string, unknown>>;
  assert.deepEqual(byPlatform.map((r) => r.platform).sort(), ["android", "web"]);
  // A returning count under 5 is hidden, not shown as a small number.
  const few = buildReport("cohorts", group("d", 8, 2, "s", "web"), 30, NOW) as Array<{ weeks: Array<{ share: number | null }> }>;
  assert.equal(few[0]!.weeks[1]!.share, null);
  assert.throws(() => buildReport("cohorts", people, 30, NOW, { by: "email" }), /by must be one of/);
  assert.match(reportCsv(bySource), /^cohort,utm_source,people,weeks/);
});

test("sessions: length, depth, frequency, entry/exit and stickiness, with no row under 5 people", () => {
  const people = group("a", 10, 6, "newsletter", "android");
  const r = buildReport("sessions", people, 30, NOW) as Record<string, any>;
  assert.equal(r.suppressed, false);
  assert.equal(r.people, 10);
  assert.equal(r.sessions, 16);
  assert.equal(r.sessionsPerPerson, 1.6);
  assert.deepEqual(r.entry, [{ key: "campaign.touch", people: 10 }, { key: "app.open", people: 6 }]);
  assert.deepEqual(r.exit, [{ key: "feature.use", people: 10 }, { key: "app.open", people: 6 }]);
  assert.deepEqual(r.frequency, [{ key: "2", people: 6 }], "4 people with one session are below the minimum");
  assert.ok(r.length.every((row: { people: number }) => row.people >= 5));
  assert.equal(r.minutes.p50, 10);
  assert.ok(r.stickiness > 0 && r.stickiness <= 1);
  assert.deepEqual(buildReport("sessions", people.slice(0, 4), 30, NOW), { suppressed: true });
  assert.ok(reportCsv(r).startsWith("section,key,people"));
});
