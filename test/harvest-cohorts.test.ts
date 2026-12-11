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

test("over HTTP: reports are cached for 30 s, live is not, and an erase empties the cache", async () => {
  const { createHrvstServer } = await import("../src/server.ts");
  const { createCidVerifier } = await import("../src/cid.ts");
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = token.startsWith("t-") ? `cid:${token.slice(2)}` : "";
    return new Response(JSON.stringify(cid ? { cid } : {}), { status: cid ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify, null, { geo: null, env: {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  const call = (path: string, token: string, body?: unknown) =>
    fetch(`${base}${path}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const APP = "cache-app";
  const send = (who: string) => call("/v1/usage/events", `t-${who}`, { app: APP, events: [{ name: "feature.use", props: { feature: "export" } }] });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await send(`c${i}`)).status, 202);
    const first = await (await call(`/v1/harvest/features?app=${APP}`, "svc")).json();
    assert.equal(first.data[0].people, 5);
    assert.equal((await send("c5")).status, 202);
    const cached = await (await call(`/v1/harvest/features?app=${APP}`, "svc")).json();
    assert.equal(cached.generatedAt, first.generatedAt);
    assert.equal(cached.data[0].people, 5, "answered from cache");
    const live1 = await (await call(`/v1/harvest/live?app=${APP}`, "svc")).json();
    assert.equal(live1.data.windows[0].people, 6, "live is always fresh");
    assert.equal((await send("c6")).status, 202);
    assert.equal((await call("/v1/me/erase", "t-c6", { confirm: "erase" })).status, 200);
    const after = await (await call(`/v1/harvest/features?app=${APP}`, "svc")).json();
    assert.equal(after.data[0].people, 6, "rebuilt after the erase: c0-c5, without c6");
    const bundle = await call(`/v1/harvest/export?app=${APP}`, "svc");
    assert.equal(bundle.status, 200);
    assert.match(bundle.headers.get("content-disposition")!, /hrvst-cache-app-export\.json/);
    assert.equal((await bundle.json()).reports.features[0].people, 6);
    assert.equal((await call(`/v1/harvest/export.csv?app=${APP}`, "svc")).status, 400);
    assert.equal((await call(`/v1/harvest/export?app=${APP}`, "t-c0")).status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("the export bundles every report (funnel only with steps), with the same 5-person rule", async () => {
  const { exportReports } = await import("../src/harvest.ts");
  const people = group("e", 10, 6, "newsletter", "android");
  const all = exportReports(people, 30, NOW);
  assert.deepEqual(Object.keys(all), REPORTS.filter((r) => r !== "funnel" && r !== "trend"));
  // The trend needs the window before too, so it is bundled only when that wider read is given.
  assert.ok((exportReports(people, 30, NOW, {}, 5, people) as Record<string, any>).trend);
  const withFunnel = exportReports(people, 30, NOW, { steps: "campaign.touch,feature.use" }) as Record<string, any>;
  assert.equal(withFunnel.funnel.entered, 10);
  assert.deepEqual(exportReports(people.slice(0, 3), 30, NOW).overview, { suppressed: true, people: 0, events: 0, sessions: 0, medianSessionMinutes: 0, medianEventsPerPerson: 0, topEvents: [] });
});

test("experiments: lift and a two-proportion z-test against the control", async () => {
  const { compareRates } = await import("../src/harvest.ts");
  // 200/1000 vs 260/1000: z ≈ 3.2, p ≈ 0.0013.
  const r = compareRates({ exposed: 1000, converted: 200 }, { exposed: 1000, converted: 260 });
  assert.equal(r.lift, 0.3);
  assert.ok(r.pValue! > 0.0010 && r.pValue! < 0.0016, String(r.pValue));
  assert.equal(r.significant, true);
  const same = compareRates({ exposed: 100, converted: 10 }, { exposed: 100, converted: 11 });
  assert.ok(same.pValue! > 0.5);
  assert.equal(same.significant, false);
  assert.deepEqual(compareRates({ exposed: 10, converted: 0 }, { exposed: 10, converted: 0 }), { lift: null, pValue: null, significant: false });
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 40; i++) {
    const variant = i % 2 ? "control" : "big_button";
    const events = [ev("exp.exposure", BASE + i * 1000, { experiment: "cta", variant })];
    if (variant === "big_button" ? i % 4 === 0 || i % 4 === 2 : i % 4 === 1 && i < 20) events.push(ev("exp.convert", BASE + i * 1000 + 500, { experiment: "cta", goal: "signup" }));
    people.push([`cid:x${i}`, events]);
  }
  const [exp] = buildReport("experiments", people, 30, NOW) as Array<{ baseline: string; variants: Array<Record<string, unknown>> }>;
  assert.equal(exp!.baseline, "control");
  const big = exp!.variants.find((v) => v.variant === "big_button")!;
  assert.equal(big.rate, 1);
  assert.equal(big.significant, true);
  assert.equal("pValue" in exp!.variants.find((v) => v.variant === "control")!, false);
});
