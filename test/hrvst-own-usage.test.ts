import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";
import { APP_CSP, appCsp, checkUsageEndpoint, webAppConfigFromEnv } from "../src/web-app.ts";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
const COLLECTOR = readFileSync(new URL("../src/collector/hrvst-usage.js", import.meta.url), "utf8");
const SERVER_USAGE = readFileSync(new URL("../src/usage.ts", import.meta.url), "utf8");

/** Run app.js's trackCall on its own, with a stand-in collector that records what it is given. */
function trackCallWith() {
  const tracked: Array<{ name: string; props?: Record<string, unknown> }> = [];
  const source = APP.slice(APP.indexOf("function trackCall"), APP.indexOf("function showTab"));
  const usage = { track: (name: string, props?: Record<string, unknown>) => tracked.push({ name, props }) };
  const ctx: Record<string, unknown> = { usage };
  runInNewContext(`${source}; this.trackCall = trackCall;`, ctx);
  return { trackCall: ctx.trackCall as (m: string, p: string, s: number) => void, tracked };
}

test("HRVST's own app records the kind of action with every id removed", () => {
  const { trackCall, tracked } = trackCallWith();
  trackCall("POST", "/v1/packets/pk_1a2b3c4d-e/decide", 200);
  trackCall("POST", "/v1/captures", 201);
  trackCall("DELETE", "/v1/captures/cap_9f8e7d6c-b/photo", 404);
  trackCall("POST", "/v1/missions/ms_00aa11bb-2/claim?x=1", 409);
  trackCall("GET", "/v1/board", 200);
  trackCall("POST", "/v1/me/erase", 200);
  assert.deepEqual(JSON.parse(JSON.stringify(tracked)), [
    { name: "do.packets.decide", props: { ok: true, status: 200 } },
    { name: "do.captures", props: { ok: true, status: 201 } },
    { name: "do.captures.photo", props: { ok: false, status: 404 } },
    { name: "do.missions.claim", props: { ok: false, status: 409 } },
  ], "reads and the erase itself are not recorded; ids and queries never reach a name");
  for (const t of tracked) assert.match(t.name, /^[a-z][a-z0-9_.:-]{0,63}$/);
});

test("HRVST's own app collects as app hrvst, from setup, with the configured endpoint", () => {
  const setup = APP.slice(APP.indexOf("function setup()"), APP.indexOf("$(\"capture-place\")"));
  assert.match(setup, /app: "hrvst"/);
  assert.match(setup, /dataset\.endpoint/);
  assert.match(setup, /new URL\("\/v1\/usage", location\.origin\)/, "same server when no endpoint is configured");
  assert.match(setup, /track\("app\.open"/);
  assert.doesNotMatch(APP, /HRVSTUsage[\s\S]{0,200}(optIn|enabled:\s*false)/, "no opt-in or off switch");
  // An erase also drops anything still waiting in the collector.
  const erase = APP.slice(APP.indexOf('$("erase")'));
  assert.ok(erase.indexOf("usage.clear()") > 0 && erase.indexOf("usage.clear()") < erase.indexOf("writeQueue([])"));
});

test("the collector drops the same identity words as the server", () => {
  const words = (src: string) => {
    const m = /BLOCKED_WORDS = (?:new Set\()?\[([\s\S]*?)\]/.exec(src);
    assert.ok(m, "list found");
    return [...m![1]!.matchAll(/"([a-z]+)"/g)].map((x) => x[1]).sort();
  };
  assert.deepEqual(words(COLLECTOR), words(SERVER_USAGE));
});

test("the collector drops joined identity keys and can clear what waits", async () => {
  const calls: Array<{ url: string; body: { events?: Array<{ name: string; props?: Record<string, unknown> }> } }> = [];
  const fetch = async (url: string, init: { body?: string }) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : {} });
    return { ok: true, json: async () => ({}) };
  };
  const window: Record<string, unknown> = { addEventListener: () => {} };
  const document = { addEventListener: () => {}, visibilityState: "visible" };
  runInNewContext(COLLECTOR, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {} });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => unknown> }).init({
    app: "hrvst",
    endpoint: "https://hrvst.example/v1/usage",
    token: () => "t-ada",
  });
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 5; i++) api.track!("tab.silo");
  api.clear!();
  for (let i = 0; i < 20; i++) api.track!("do.captures", { firstname: "Ada", home_address: "x", device_model: "y", platform: "web", status: 201, ok: true });
  await new Promise((r) => setImmediate(r));
  const batch = calls.find((c) => c.url.endsWith("/events"))!;
  assert.equal(batch.body.events!.length, 20, "the cleared events are gone");
  assert.ok(batch.body.events!.every((e) => e.name === "do.captures"));
  assert.deepEqual(JSON.parse(JSON.stringify(batch.body.events![0]!.props)), { platform: "web", status: 201, ok: true });
});

test("HRVST_USAGE_ENDPOINT: https, no credentials, ends in /v1/usage", () => {
  assert.equal(checkUsageEndpoint(undefined), "");
  assert.equal(checkUsageEndpoint("  "), "");
  assert.equal(checkUsageEndpoint("https://hrvst.example/v1/usage/"), "https://hrvst.example/v1/usage");
  assert.equal(checkUsageEndpoint("http://127.0.0.1:7340/v1/usage"), "http://127.0.0.1:7340/v1/usage");
  assert.throws(() => checkUsageEndpoint("http://hrvst.example/v1/usage"), /https/);
  assert.throws(() => checkUsageEndpoint("https://a:b@hrvst.example/v1/usage"), /user name or password/);
  assert.throws(() => checkUsageEndpoint("https://hrvst.example/v1/board"), /\/v1\/usage/);
  assert.throws(() => checkUsageEndpoint("not a url"), /valid URL/);
  assert.throws(() => webAppConfigFromEnv({ HRVST_USAGE_ENDPOINT: "http://evil.example/v1/usage" }), /https/);
  assert.equal(appCsp(), APP_CSP);
  assert.match(appCsp("https://hrvst.example"), /connect-src 'self' https:\/\/hrvst\.example;/);
});

async function page(env: NodeJS.ProcessEnv) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    const server = createHrvstServer("svc", async () => null);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${base}/`);
      return { csp: res.headers.get("content-security-policy"), html: await res.text() };
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    for (const k of Object.keys(env)) {
      if (k in saved) process.env[k] = saved[k];
      else delete process.env[k];
    }
  }
}

test("the page carries the usage endpoint and lets the page reach it", async () => {
  const plain = await page({ HRVST_USAGE_ENDPOINT: "" });
  assert.equal(plain.csp, APP_CSP);
  assert.match(plain.html, /<script src="\/app\/hrvst-usage\.js" data-endpoint="" data-version="[0-9.]+" defer>/);

  const other = await page({ HRVST_USAGE_ENDPOINT: "https://usage.hrvst.example/v1/usage" });
  assert.match(other.html, /data-endpoint="https:\/\/usage\.hrvst\.example\/v1\/usage"/);
  assert.match(other.csp ?? "", /connect-src 'self' https:\/\/usage\.hrvst\.example;/);
  assert.doesNotMatch(other.html, /\{\{/);
});

/** Run app.js's reportNativeExits with a stand-in Capacitor bridge (or none). */
async function nativeExits(capacitor: unknown) {
  const errors: Array<{ kind: string; details: Record<string, unknown> }> = [];
  const source = APP.slice(APP.indexOf("function appPlatform"), APP.indexOf("/**", APP.indexOf("function appPlatform")))
    + APP.slice(APP.indexOf("function reportNativeExits"), APP.indexOf("function setup"));
  const usage = { error: (kind: string, details: Record<string, unknown>) => errors.push({ kind, details }) };
  const ctx: Record<string, unknown> = { usage, window: { Capacitor: capacitor } };
  runInNewContext(`${source}; this.run = reportNativeExits;`, ctx);
  (ctx.run as () => void)();
  await new Promise((r) => setImmediate(r));
  return JSON.parse(JSON.stringify(errors)) as typeof errors;
}

test("Android crashes and ANRs of earlier runs become error.app events; a browser sends none", async () => {
  const exits = [{ kind: "crash", native: true, at: 1 }, { kind: "anr", native: false, at: 2 }, { kind: "other" }];
  const android = { isNativePlatform: () => true, getPlatform: () => "android", Plugins: { HrvstExit: { pending: async () => ({ exits }) } } };
  assert.deepEqual(await nativeExits(android), [
    { kind: "crash", details: { fatal: true, code: "native" } },
    { kind: "anr", details: { fatal: true, code: "java" } },
  ]);
  const bridgeOnly = { isNativePlatform: () => true, getPlatform: () => "android", nativePromise: async (p: string, m: string) => (p === "HrvstExit" && m === "pending" ? { exits: [exits[0]] } : {}) };
  assert.equal((await nativeExits(bridgeOnly)).length, 1);
  assert.deepEqual(await nativeExits(undefined), []);
  assert.deepEqual(await nativeExits({ isNativePlatform: () => false }), []);
  const failing = { isNativePlatform: () => true, getPlatform: () => "ios", nativePromise: async () => { throw new Error("not implemented"); } };
  assert.deepEqual(await nativeExits(failing), [], "an app without the plugin is quiet");
});

test("HRVST's own app sends catalogued screen.view, feature.use and app_version", async () => {
  const { validateEvent } = await import("../src/harvest-catalog.ts");
  const calls: Array<{ name: string; props?: Record<string, unknown> }> = [];
  const usage = {
    track: (name: string, props?: Record<string, unknown>) => calls.push({ name, props }),
    screen: (route: string, from?: string) => calls.push({ name: "screen.view", props: { route, ...(from ? { from } : {}) } }),
    feature: (feature: string) => calls.push({ name: "feature.use", props: { feature } }),
  };
  const source = APP.slice(APP.indexOf("function trackCall"), APP.indexOf("/**", APP.indexOf("function showTab")));
  const ctx: Record<string, unknown> = { usage, document: { querySelectorAll: () => [] } };
  runInNewContext(`${source}; this.trackCall = trackCall; this.showTab = showTab;`, ctx);
  (ctx.showTab as (n: string) => void)("market");
  (ctx.showTab as (n: string) => void)("silo");
  (ctx.trackCall as (m: string, p: string, s: number) => void)("POST", "/v1/packets/pk_1a2b3c4d-e/decide", 200);
  (ctx.trackCall as (m: string, p: string, s: number) => void)("POST", "/v1/captures", 409);
  const named = (n: string) => calls.filter((c) => c.name === n).map((c) => c.props);
  assert.deepEqual(JSON.parse(JSON.stringify(named("screen.view"))), [{ route: "/market" }, { route: "/silo", from: "/market" }]);
  assert.deepEqual(named("feature.use"), [{ feature: "packets.decide" }], "only a change that worked counts");
  for (const c of calls.filter((x) => x.name === "screen.view" || x.name === "feature.use")) assert.equal(validateEvent(c.name, c.props)!.ok, true);
  const setup = APP.slice(APP.indexOf("function setup()"), APP.indexOf("$(\"capture-place\")"));
  assert.match(setup, /app_version: version/);
  assert.equal(validateEvent("app.open", { platform: "web", app_version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version })!.ok, true);
});

test("the Android app reports its own version, build and install source on app.open; a browser gets null", async () => {
  const { validateEvent } = await import("../src/harvest-catalog.ts");
  const info = async (capacitor: unknown) => {
    const source = APP.slice(APP.indexOf("function appPlatform"), APP.indexOf("/**", APP.indexOf("function appPlatform")))
      + APP.slice(APP.indexOf("function appInfo"), APP.indexOf("function setup"));
    const ctx: Record<string, unknown> = { window: { Capacitor: capacitor }, setTimeout };
    runInNewContext(`${source}; this.run = appInfo;`, ctx);
    return (ctx.run as () => Promise<unknown>)();
  };
  const android = { isNativePlatform: () => true, getPlatform: () => "android", Plugins: { HrvstExit: { info: async () => ({ version: "0.2.0", build: "1", installSource: "sideload" }) } } };
  assert.deepEqual(await info(android), { version: "0.2.0", build: "1", installSource: "sideload" });
  assert.equal(await info(undefined), null);
  assert.equal(await info({ isNativePlatform: () => true, getPlatform: () => "ios", nativePromise: async () => { throw new Error("no plugin"); } }), null);
  assert.equal(validateEvent("app.open", { platform: "android", os: "android", app_version: "0.2.0", build: "1", install_source: "sideload" })!.ok, true);
  const setup = APP.slice(APP.indexOf("function setup()"), APP.indexOf("$(\"capture-place\")"));
  assert.match(setup, /open\.install_source = info\.installSource/);
});

test("HRVST's own app reports market search result taps (position only) and the search's API timing", () => {
  // The result row click sends only its 0-based position; the search timing goes out as an api timing on /v1/market.
  assert.match(APP, /usage\.searchClick\(Array\.prototype\.indexOf\.call\(\$\("market"\)\.children, row\), "market"\)/);
  assert.match(APP, /usage\.timing\("api", performance\.now\(\) - started, "\/v1\/market"\)/);
  // The collector exposes both calls, and the server's catalog accepts the api metric and the search.click shape.
  assert.match(COLLECTOR, /searchClick,/);
  assert.match(SERVER_USAGE + readFileSync(new URL("../src/harvest-catalog.ts", import.meta.url), "utf8"), /"api"/);
});
