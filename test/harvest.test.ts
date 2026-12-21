import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { validateEvent, parseName, catalog } from "../src/harvest-catalog.ts";
import { assignVariant, buildReport, describeSessions, parseSteps, REPORTS } from "../src/harvest.ts";
import { UsageLedger, type UsageEvent } from "../src/usage.ts";
import { createHrvstServer, reportCsv } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, 0) + min * 60_000).toISOString();
const ev = (name: string, min: number, props?: Record<string, string | number | boolean>): UsageEvent => ({ app: "hrvst", name, at: at(min), ...(props ? { props } : {}) });

test("catalog: versioned names, typed props, reject and drop rules", () => {
  assert.deepEqual(parseName("search.submit:v2"), { base: "search.submit", version: 2 });
  assert.deepEqual(parseName("search.submit"), { base: "search.submit", version: 1 });
  assert.equal(validateEvent("sheet.edit", { a: 1 }), null, "non-reserved names use the generic path");
  assert.deepEqual(validateEvent("search.submit:v9", { results: 1 }), { ok: false, reason: "unknown_version" });
  assert.deepEqual(validateEvent("search.nope", {}), { ok: false, reason: "unknown_event" });
  assert.deepEqual(validateEvent("search.submit", {}), { ok: false, reason: "missing_results" });
  assert.deepEqual(validateEvent("search.submit", { results: 1.5 }), { ok: false, reason: "bad_results" });
  assert.deepEqual(validateEvent("app.open", { platform: "toaster" }), { ok: false, reason: "bad_platform" });
  const ok = validateEvent("search.submit", { results: 3, query: "Wheat Prices", extra: "x" });
  assert.deepEqual(ok, { ok: true, props: { results: 3, query: "wheat prices" } }, "unknown props stripped, text lower-cased");
  const personal = validateEvent("search.submit", { results: 0, query: "mail me at a@b.com" });
  assert.deepEqual(personal, { ok: true, props: { results: 0 } }, "personal text drops the value, not the event");
  assert.deepEqual(validateEvent("search.submit", { results: 0, query: "card 4111111111111111" }), { ok: true, props: { results: 0 } });
  assert.equal(validateEvent("perf.timing", { metric: "lcp", value: 1200, route: "/market?id=5" })!.ok, false, "routes carry no queries");
  assert.ok(catalog().every((e) => e.name && e.version >= 1));
  assert.equal(typeof catalog().find((e) => e.name === "screen.view")!.props.route!.pattern, "string");
});

test("app.open language: primary subtag only, shown in the devices report", () => {
  assert.deepEqual(validateEvent("app.open", { platform: "web", language: "ru" }), { ok: true, props: { platform: "web", language: "ru" } });
  assert.equal(validateEvent("app.open", { platform: "web", language: "ru-RU" })!.ok, false, "a region is not accepted");
  const e = (language: string): UsageEvent => ({ app: "hrvst", name: "app.open", at: "2026-12-02T09:00:00Z", props: { platform: "web", language } } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = Array.from({ length: 6 }, (_, i) => [`cid:p${i}`, [e(i < 5 ? "en" : "ru")]]);
  const r = buildReport("devices", people, 14, 0) as any;
  assert.deepEqual(r.language, [{ value: "en", people: 5 }]);
});

test("ledger: catalogued events are validated on ingest and counted per app", () => {
  const u = new UsageLedger();
  const r = u.record("cid:a", "hrvst", [
    { name: "search.submit", props: { results: 2 }, eid: "evt-0001-abcd" },
    { name: "search.submit", props: { results: 2 }, eid: "evt-0001-abcd" },
    { name: "search.submit", props: {} },
    { name: "error.app", props: { kind: "crash", msg_hash: "deadbeef" } },
    { name: "Bad Name" },
  ]);
  assert.equal(r.accepted, 2);
  assert.equal(r.duplicates, 1);
  assert.deepEqual(r.rejected, { missing_results: 1 });
  const [stat] = u.ingest();
  assert.equal(stat!.app, "hrvst");
  assert.equal(stat!.accepted, 2);
  assert.equal(stat!.duplicates, 1);
  assert.equal(stat!.dropped, 2);
  assert.deepEqual(stat!.rejected, { missing_results: 1 });
});

test("sessions split on a 30-minute gap and show screens by route", () => {
  const s = describeSessions([ev("app.open", 0, { platform: "web" }), ev("screen.view", 5, { route: "/market" }), ev("tab.credits", 90)]);
  assert.equal(s.length, 2);
  assert.deepEqual(s[0]!.steps, ["app.open", "screen:/market"]);
  assert.equal(s[0]!.minutes, 5);
  assert.throws(() => parseSteps("one"), /2 to 10/);
  assert.deepEqual(parseSteps("app.open,feature.use[feature=export]")[1], { name: "feature.use", key: "feature", value: "export" });
});

/** Six people with the same shape of usage, plus one outlier who must never show up in a row. */
function crowd(): Array<[string, UsageEvent[]]> {
  const out: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 6; i++) {
    out.push([`cid:p${i}`, [
      ev("campaign.touch", 0, { utm_source: "newsletter", referrer_host: "example.org" }),
      ev("app.open", 0, { platform: i % 2 ? "android" : "web", os: "android", app_version: "1.2.0", build: "42" }),
      ev("screen.view", 1, { route: "/market" }),
      ev("search.submit", 2, { results: i === 0 ? 0 : 7, query: "wheat", scope: "market" }),
      ev("search.click", 3, { position: 1 }),
      ev("feature.use", 4, { feature: "export" }),
      ev("exp.exposure", 4, { experiment: "cta", variant: "b" }),
      ev("exp.convert", 5, { experiment: "cta" }),
      ev("perf.timing", 5, { metric: "lcp", value: 1000 + i * 100, rating: "good" }),
      ev("error.app", 6, { kind: "error", code: "E1", source: "app.js" }),
      ev("screen.view", 7, { route: "/credits" }),
    ]]);
  }
  out.push(["cid:loner", [ev("app.open", 0, { platform: "ios" }), ev("feature.use", 1, { feature: "secret-thing" }), ev("search.submit", 2, { results: 1, query: "only me" })]]);
  return out;
}

test("reports aggregate over people and never show a row smaller than the minimum", () => {
  const people = crowd();
  const now = Date.parse(at(60));
  const all = Object.fromEntries(REPORTS.map((r) => [r, buildReport(r, people, 14, now, { steps: "app.open,search.submit,feature.use" })])) as Record<string, any>;
  assert.doesNotMatch(JSON.stringify(all), /cid:|secret-thing|only me|ios/, "no person and no small group appears");
  assert.equal(all.overview.people, 7);
  assert.equal(all.funnel.entered, 7);
  assert.equal(all.funnel.steps[2].people, 6);
  assert.deepEqual(all.features[0], { feature: "export", people: 6, uses: 6, adoption: 0.86, repeat: 0, medianHoursToFirstUse: 0.07, retained: null, retainedOthers: null });
  assert.deepEqual(all.experiments[0].variants[0], { variant: "b", people: 6, converted: 6, rate: 1 });
  assert.equal(all.errors.crashFreeShare, 1);
  assert.equal(all.errors.groups[0].code, "E1");
  assert.equal(all.performance[0].metric, "lcp");
  assert.equal(all.performance[0].goodShare, 1);
  assert.equal(all.search.searches, 7);
  assert.equal(all.search.queries[0].query, "wheat");
  assert.equal(all.search.clickThrough, 0.86);
  assert.ok(all.navigation.screens.some((s: any) => s.route === "/market" && s.people === 6));
  assert.deepEqual(all.attribution.source, [{ value: "newsletter", people: 6 }]);
  assert.deepEqual(all.devices.appVersion, [{ value: "1.2.0", people: 6 }]);
  assert.ok(all.paths.transitions.length > 0);
  assert.deepEqual(all.live.windows[0], { minutes: 5, people: 0, events: 0, suppressed: true });
  assert.equal(all.live.windows[2].people, 7);
  assert.ok(all.live.topEvents.some((e: any) => e.name === "app.open" && e.people === 7));
  assert.throws(() => buildReport("nope", people, 14, now), /unknown report/);
  assert.throws(() => buildReport("funnel", people, 14, now, { steps: "a,b", withinMinutes: 0 }), /within/);
  // Fewer people than the minimum: suppressed, not shown.
  assert.equal((buildReport("overview", people.slice(0, 3), 14, now) as any).suppressed, true);
});

test("report CSV keeps bare scalar rows under a value column", () => {
  assert.equal(reportCsv([1, 2, 3]), "value\r\n1\r\n2\r\n3\r\n");
  assert.equal(reportCsv([{ a: 1 }, 5]), "a,value\r\n1,\r\n,5\r\n");
});

test("report CSV never gives the section column the name of a data column", () => {
  assert.equal(reportCsv({ a: [{ section: "x" }], b: [{ section: "y" }] }), "_section,section\r\na,x\r\nb,y\r\n");
});

test("report CSV writes nested values as JSON, null rows as empty cells, and ignores non-list fields", () => {
  assert.equal(reportCsv([{ x: { y: 1 } }, null]), 'x,value\r\n"{""y"":1}",\r\n,\r\n');
  assert.equal(reportCsv({ n: 5, a: [{ k: 1 }] }), "k\r\n1\r\n");
});

test("report CSV flattens the first lists and quotes nested values", () => {
  const csv = reportCsv({ source: [{ value: "a", people: 5 }], medium: [{ value: "b,c", people: 6 }] });
  assert.match(csv, /^section,value,people/);
  assert.match(csv, /"b,c"/);
  assert.match(reportCsv([{ x: { y: 1 } }]), /x/);
});

test("over HTTP: /v1/harvest is service-only, reports and exports CSV; catalog and journeys for people", async () => {
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = token.startsWith("t-") ? `cid:${token.slice(2)}` : "";
    return new Response(JSON.stringify(cid ? { cid, username: cid } : {}), { status: cid ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, token: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const APP = "harvest-http-app";
  try {
    for (let i = 0; i < 6; i++) {
      const res = await call("/v1/usage/events", `t-hv${i}`, { app: APP, events: [
        { name: "app.open", props: { platform: "web", app_version: "2.0.0" } },
        { name: "feature.use", props: { feature: "export" } },
        { name: "search.submit", props: {} },
      ] });
      assert.equal(res.status, 202);
      assert.deepEqual((await res.json()).rejected, { missing_results: 1 });
    }
    assert.equal((await call("/v1/harvest", "t-hv0")).status, 403, "a person cannot read aggregates");
    const index = await (await call("/v1/harvest", "svc")).json();
    assert.ok(index.reports.includes("features"));
    assert.ok(index.apps.some((a: any) => a.app === APP && a.people === 6));
    const ingest = await (await call("/v1/harvest/ingest", "svc")).json();
    assert.equal(ingest.find((s: any) => s.app === APP).rejected.missing_results, 6);
    const features = await (await call(`/v1/harvest/features?app=${APP}&days=7`, "svc")).json();
    assert.deepEqual(features.data, [{ feature: "export", people: 6, uses: 6, adoption: 1, repeat: 0, medianHoursToFirstUse: 0, retained: null, retainedOthers: null }]);
    const csv = await call(`/v1/harvest/devices.csv?app=${APP}`, "svc");
    assert.match(csv.headers.get("content-type")!, /text\/csv/);
    assert.match(await csv.text(), /2\.0\.0/);
    assert.equal((await call(`/v1/harvest/features?app=${APP}&days=0`, "svc")).status, 400);
    assert.equal((await call(`/v1/harvest/nope?app=${APP}`, "svc")).status, 404);
    assert.equal((await call("/v1/harvest/features", "svc", {})).status, 404);
    const daily = await call(`/v1/harvest/daily?app=${APP}&days=30`, "svc");
    assert.equal(daily.status, 200);
    assert.deepEqual((await daily.json()).series, [], "today is not a complete day yet");
    assert.equal((await call(`/v1/harvest/daily?app=${APP}&days=0`, "svc")).status, 400);
    const first = await call("/v1/usage/assign", "t-hv0", { app: APP, experiment: "cta", variants: ["a", "b"] });
    assert.equal(first.status, 200);
    const { variant } = await first.json();
    assert.equal((await (await call("/v1/usage/assign", "t-hv0", { app: APP, experiment: "cta", variants: ["a", "b"] })).json()).variant, variant);
    assert.equal((await call("/v1/usage/assign", "t-hv0", { app: APP, experiment: "cta", variants: ["a"] })).status, 400);
    assert.equal((await call("/v1/usage/assign", "svc", { app: APP, experiment: "cta", variants: ["a", "b"] })).status, 403, "a service cannot assign for a person");
    const cat = await (await call("/v1/usage/catalog", "t-hv0")).json();
    assert.ok(cat.events.some((e: any) => e.name === "search.submit"));
    const journeys = await (await call(`/v1/usage/journeys?app=${APP}`, "t-hv0")).json();
    assert.equal(journeys.sessions.length, 1);
    assert.deepEqual(journeys.sessions[0].steps, ["app.open", "feature.use", "exp.exposure", "exp.exposure"]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("experiment assignment is stable per person, spread across variants, and honours weights", () => {
  const a = assignVariant("cid:x", "hrvst", "cta", ["a", "b"]);
  assert.deepEqual(assignVariant("cid:x", "hrvst", "cta", ["a", "b"]), a, "same person, same variant");
  const counts: Record<string, number> = { a: 0, b: 0, c: 0 };
  for (let i = 0; i < 3000; i++) counts[assignVariant(`cid:${i}`, "hrvst", "cta", ["a", "b", "c"]).variant]!++;
  for (const n of Object.values(counts)) assert.ok(n > 850 && n < 1150, `roughly even: ${JSON.stringify(counts)}`);
  for (let i = 0; i < 200; i++) assert.equal(assignVariant(`cid:${i}`, "hrvst", "off", ["a", "b"], [0, 1]).variant, "b");
  assert.throws(() => assignVariant("cid:x", "hrvst", "Bad Exp", ["a", "b"]), /experiment/);
  assert.throws(() => assignVariant("cid:x", "hrvst", "e", ["a"]), /2 to 10/);
  assert.throws(() => assignVariant("cid:x", "hrvst", "e", ["a", "a"]), /distinct/);
  assert.throws(() => assignVariant("cid:x", "hrvst", "e", ["a", "b"], [0, 0]), /weights/);
});

test("features: repeat use, time to first use and 7-day retention against everyone else", () => {
  const day = 1440;
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) {
    people.push([`cid:u${i}`, [ev("app.open", 0), ev("feature.use", 60, { feature: "export" }), ev("app.open", 8 * day), ev("feature.use", 8 * day + 1, { feature: "export" })]]);
    people.push([`cid:o${i}`, [ev("app.open", 0), ev("app.open", i < 1 ? 8 * day : 30)]]);
  }
  const now = Date.parse(at(20 * day));
  const [f] = buildReport("features", people, 30, now, {}) as any[];
  assert.equal(f.feature, "export");
  assert.equal(f.repeat, 1);
  assert.equal(f.medianHoursToFirstUse, 1);
  assert.equal(f.retained, 1);
  assert.equal(f.retainedOthers, 0.2);
});

test("performance report gives p75 per app version, hiding small versions", () => {
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:a${i}`, [ev("app.open", 0, { app_version: "1.9.0" }), ev("perf.timing", 1, { metric: "lcp", value: 1000 })]]);
  for (let i = 0; i < 5; i++) people.push([`cid:b${i}`, [ev("app.open", 0, { app_version: "1.10.0" }), ev("perf.timing", 1, { metric: "lcp", value: 3000 })]]);
  people.push(["cid:c", [ev("app.open", 0, { app_version: "2.0.0" }), ev("perf.timing", 1, { metric: "lcp", value: 9000 })]]);
  const r = (buildReport("performance", people, 14, Date.parse(at(60))) as any[]).find((x) => x.metric === "lcp" && !x.route);
  assert.deepEqual(r.byVersion.map((v: any) => [v.version, v.people, v.p75]), [["1.9.0", 5, 1000], ["1.10.0", 5, 3000]]);
});

test("errors report crash-free share per app version, hiding small versions", () => {
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 6; i++) people.push([`cid:a${i}`, [ev("app.open", 0, { app_version: "1.9.0" }), ...(i < 2 ? [ev("error.app", 1, { kind: "crash", code: "C1" })] : [])]]);
  for (let i = 0; i < 5; i++) people.push([`cid:b${i}`, [ev("app.open", 0, { app_version: "1.10.0" })]]);
  people.push(["cid:c", [ev("app.open", 0, { app_version: "2.0.0-beta" }), ev("error.app", 1, { kind: "crash" })]]);
  const r = buildReport("errors", people, 14, Date.parse(at(60))) as any;
  assert.deepEqual(r.byVersion, [
    { version: "1.9.0", people: 6, crashFreeShare: 0.67 },
    { version: "1.10.0", people: 5, crashFreeShare: 1 },
  ]);
});

test("trend compares this window with the one before, suppressing small windows", () => {
  const DAY = 86_400_000;
  const now = Date.parse("2026-12-01T12:00:00Z");
  const e = (daysAgo: number): UsageEvent => ({ app: "hrvst", name: "app.open", at: new Date(now - daysAgo * DAY).toISOString(), props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 6; i++) people.push([`cid:t${i}`, [e(10), e(2), ...(i < 3 ? [e(1)] : [])]]);
  for (let i = 0; i < 2; i++) people.push([`cid:u${i}`, [e(9)]]);
  const r = buildReport("trend", people, 7, now) as any;
  assert.deepEqual(r.current, { people: 6, events: 9, sessions: 9 });
  assert.equal(r.previous.suppressed, undefined);
  assert.equal(r.previous.people, 8);
  assert.equal(r.change.people, -0.25);
  assert.equal(r.returning, 6);
  assert.equal(r.arrived, null);
  assert.equal(r.lapsed, null);
  // Five new people and five lapsed ones are shown.
  const more = [...people, ...[0, 1, 2, 3, 4].map((i): [string, UsageEvent[]] => [`cid:n${i}`, [e(1)]]), ...[0, 1, 2, 3, 4].map((i): [string, UsageEvent[]] => [`cid:l${i}`, [e(12)]])];
  const m = buildReport("trend", more, 7, now) as any;
  assert.equal(m.arrived, 5);
  assert.equal(m.lapsed, 7);
  // A window under the minimum shows no counts and no change.
  const small = buildReport("trend", people.slice(0, 3), 7, now) as any;
  assert.deepEqual(small.current, { suppressed: true });
  assert.equal(small.change, null);
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("activity: people and events per UTC hour and weekday, small slots suppressed", () => {
  const now = Date.parse("2026-12-01T12:00:00Z"); // a Tuesday
  const e = (iso: string): UsageEvent => ({ app: "hrvst", name: "app.open", at: iso, props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:a${i}`, [e("2026-12-01T09:10:00Z"), e("2026-12-01T09:40:00Z")]]);
  people.push(["cid:b", [e("2026-11-29T23:00:00Z")]]);
  const r = buildReport("activity", people, 7, now) as any;
  assert.equal(r.people, 6);
  assert.deepEqual(r.byHour[9], { hour: 9, people: 5, events: 10 });
  assert.deepEqual(r.byHour[23], { hour: 23, suppressed: true });
  assert.deepEqual(r.byWeekday[2], { weekday: 2, people: 5, events: 10 });
  assert.equal(r.byWeekday[0].suppressed, true);
  const small = buildReport("activity", people.slice(0, 2), 7, now) as any;
  assert.deepEqual(small, { people: 0, byHour: [], byWeekday: [] });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("engagement: people by active days, small rows suppressed", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  const e = (iso: string): UsageEvent => ({ app: "hrvst", name: "app.open", at: iso, props: {} } as UsageEvent);
  const days = (n: number) => Array.from({ length: n }, (_, i) => e(`2026-12-0${i + 1}T09:00:00Z`));
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:one${i}`, days(1)]);
  for (let i = 0; i < 5; i++) people.push([`cid:five${i}`, days(5)]);
  people.push(["cid:two", days(2)]);
  const r = buildReport("engagement", people, 7, now) as any;
  assert.equal(r.people, 11);
  assert.deepEqual(r.activeDays, [{ key: "0-1 days", people: 5 }, { key: "5-7 days", people: 5 }]);
  assert.equal(r.regulars, 0.45);
  assert.deepEqual(buildReport("engagement", people.slice(0, 2), 7, now), { suppressed: true });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("recency: people by days since last active, small rows suppressed", () => {
  const now = Date.parse("2026-12-08T12:00:00Z");
  const e = (iso: string): UsageEvent => ({ app: "hrvst", name: "app.open", at: iso, props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:today${i}`, [e("2026-12-01T09:00:00Z"), e("2026-12-08T09:00:00Z")]]);
  for (let i = 0; i < 5; i++) people.push([`cid:old${i}`, [e("2026-12-02T09:00:00Z")]]);
  people.push(["cid:mid", [e("2026-12-06T09:00:00Z")]]);
  const r = buildReport("recency", people, 14, now) as any;
  assert.equal(r.people, 11);
  assert.deepEqual(r.lastSeen, [{ key: "0 days ago", people: 5 }, { key: "4-7 days ago", people: 5 }]);
  assert.deepEqual(buildReport("recency", people.slice(0, 2), 14, now), { suppressed: true });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("intensity: people by events produced, small rows suppressed", () => {
  const e = (i: number): UsageEvent => ({ app: "hrvst", name: "app.open", at: `2026-12-0${1 + (i % 7)}T09:00:00Z`, props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:light${i}`, [e(0)]]);
  for (let i = 0; i < 5; i++) people.push([`cid:heavy${i}`, Array.from({ length: 30 }, (_, n) => e(n))]);
  people.push(["cid:mid", [e(0), e(1), e(2)]]);
  const r = buildReport("intensity", people, 14, Date.parse("2026-12-08T12:00:00Z")) as any;
  assert.equal(r.people, 11);
  assert.equal(r.eventsPerPerson.length, 2);
  assert.deepEqual(buildReport("intensity", people.slice(0, 2), 14, 0), { suppressed: true });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("breadth: people by different event names, small rows suppressed", () => {
  const e = (name: string): UsageEvent => ({ app: "hrvst", name, at: "2026-12-02T09:00:00Z", props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:one${i}`, [e("app.open"), e("app.open:v2")]]);
  for (let i = 0; i < 5; i++) people.push([`cid:many${i}`, ["a", "b", "c", "d", "e", "f"].map(e)]);
  people.push(["cid:two", [e("a"), e("b")]]);
  const r = buildReport("breadth", people, 14, 0) as any;
  assert.equal(r.people, 11);
  assert.equal(r.eventNames.length, 2);
  assert.deepEqual(buildReport("breadth", people.slice(0, 2), 14, 0), { suppressed: true });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("tenure: people by days between first and last event, small rows suppressed", () => {
  const e = (at: string): UsageEvent => ({ app: "hrvst", name: "a", at, props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:same${i}`, [e("2026-12-02T09:00:00Z"), e("2026-12-02T18:00:00Z")]]);
  for (let i = 0; i < 5; i++) people.push([`cid:long${i}`, [e("2026-12-10T09:00:00Z"), e("2026-12-01T09:00:00Z")]]);
  people.push(["cid:odd", [e("2026-12-01T09:00:00Z"), e("2026-12-02T09:00:00Z")]]);
  const r = buildReport("tenure", people, 14, 0) as any;
  assert.equal(r.people, 11);
  assert.equal(r.spanDays.length, 2);
  assert.deepEqual(buildReport("tenure", people.slice(0, 2), 14, 0), { suppressed: true });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("activation: people by days to first feature use or never, small rows suppressed", () => {
  const e = (name: string, at: string): UsageEvent => ({ app: "hrvst", name, at, props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:fast${i}`, [e("app.open", "2026-12-01T09:00:00Z"), e("feature.use", "2026-12-01T09:05:00Z")]]);
  for (let i = 0; i < 5; i++) people.push([`cid:never${i}`, [e("app.open", "2026-12-01T09:00:00Z")]]);
  people.push(["cid:late", [e("app.open", "2026-12-01T09:00:00Z"), e("feature.use", "2026-12-20T09:00:00Z")]]);
  const r = buildReport("activation", people, 30, 0) as any;
  assert.equal(r.people, 11);
  assert.deepEqual(r.daysToFirstFeature.map((x: any) => x.key).sort(), ["0 days", "never"]);
  assert.deepEqual(buildReport("activation", people.slice(0, 2), 30, 0), { suppressed: true });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("gaps: people by longest gap between consecutive events, small rows suppressed", () => {
  const e = (at: string): UsageEvent => ({ app: "hrvst", name: "a", at, props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:tight${i}`, [e("2026-12-02T09:00:00Z"), e("2026-12-02T10:00:00Z")]]);
  for (let i = 0; i < 5; i++) people.push([`cid:wide${i}`, [e("2026-12-20T09:00:00Z"), e("2026-12-01T09:00:00Z"), e("2026-12-02T09:00:00Z")]]);
  people.push(["cid:single", [e("2026-12-01T09:00:00Z")]]);
  const r = buildReport("gaps", people, 30, 0) as any;
  assert.equal(r.people, 11);
  assert.deepEqual(r.longestGapDays.map((x: any) => x.key).sort(), ["0 days", "8+ days"]);
  assert.deepEqual(buildReport("gaps", people.slice(0, 2), 30, 0), { suppressed: true });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});

test("streaks: people by longest run of consecutive active days, small rows suppressed", () => {
  const e = (at: string): UsageEvent => ({ app: "hrvst", name: "a", at, props: {} } as UsageEvent);
  const people: Array<[string, UsageEvent[]]> = [];
  for (let i = 0; i < 5; i++) people.push([`cid:one${i}`, [e("2026-12-01T09:00:00Z"), e("2026-12-01T10:00:00Z"), e("2026-12-05T09:00:00Z")]]);
  for (let i = 0; i < 5; i++) people.push([`cid:long${i}`, [e("2026-12-01T09:00:00Z"), e("2026-12-02T09:00:00Z"), e("2026-12-03T09:00:00Z"), e("2026-12-09T09:00:00Z")]]);
  people.push(["cid:odd", [e("2026-12-01T09:00:00Z"), e("2026-12-02T09:00:00Z")]]);
  const r = buildReport("streaks", people, 30, 0) as any;
  assert.equal(r.people, 11);
  assert.deepEqual(r.longestStreakDays.map((x: any) => x.key).sort(), ["0-1 days", "2-3 days"]);
  assert.deepEqual(buildReport("streaks", people.slice(0, 2), 30, 0), { suppressed: true });
  assert.doesNotMatch(JSON.stringify(r), /cid:/);
});
