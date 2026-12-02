import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { validateEvent } from "../src/harvest-catalog.ts";

const SOURCE = readFileSync(new URL("../src/collector/hrvst-usage.js", import.meta.url), "utf8");

type Ev = { name: string; eid?: string; props?: Record<string, unknown> };

function load(opts: { search?: string; referrer?: string; auto?: unknown } = {}) {
  const sent: Ev[] = [];
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const docListeners: Record<string, Array<(e: unknown) => void>> = {};
  const observers: Array<{ type: string; cb: (l: { getEntries: () => unknown[] }) => void }> = [];
  class PerformanceObserver {
    cb: (l: { getEntries: () => unknown[] }) => void;
    constructor(cb: (l: { getEntries: () => unknown[] }) => void) { this.cb = cb; }
    observe(o: { type: string }) { observers.push({ type: o.type, cb: this.cb }); }
  }
  const fetch = async (url: string, init: { body?: string }) => {
    const body = init.body ? JSON.parse(init.body) : {};
    if (url.endsWith("/events")) sent.push(...body.events);
    return { ok: true, json: async () => ({}) };
  };
  const window: Record<string, unknown> = {
    addEventListener: (t: string, f: (e: unknown) => void) => (listeners[t] ??= []).push(f),
    location: { search: opts.search ?? "", pathname: "/packets/pk_9f3a77/decide", hostname: "hrvst.test" },
  };
  const document = {
    referrer: opts.referrer ?? "",
    visibilityState: "visible",
    addEventListener: (t: string, f: (e: unknown) => void) => (docListeners[t] ??= []).push(f),
  };
  runInNewContext(SOURCE, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {}, PerformanceObserver, URLSearchParams, URL, crypto: globalThis.crypto, Uint8Array, Math });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => void> }).init({
    app: "hrvst", endpoint: "https://hrvst.test/v1/usage", token: () => "t-x", ...(opts.auto !== undefined ? { auto: opts.auto } : {}),
  });
  const settle = () => new Promise((r) => setImmediate(r));
  const hide = () => { document.visibilityState = "hidden"; for (const f of docListeners.visibilitychange ?? []) f({}); };
  const emit = (type: string, entries: unknown[]) => { for (const o of observers) if (o.type === type) o.cb({ getEntries: () => entries }); };
  return { api, sent, listeners, settle, hide, emit };
}

test("helpers produce events the server's catalog accepts, with ids and routes cleaned", async () => {
  const { api, sent, settle, hide } = load({ search: "?utm_source=newsletter&utm_campaign=dec&email=a@b.co", referrer: "https://example.org/x?y=1" });
  api.screen!("/Packets/pk_9f3a77/decide?token=abc", "/market");
  api.search!("  Wheat PRICES ", 12, "market");
  api.searchClick!(2, "market");
  api.feature!("export", true);
  api.exposure!("cta", "b");
  api.convert!("cta", "listed");
  api.error!("crash", { message: "TypeError: x of undefined at someone@mail.com", source: "https://hrvst.test/app.js?v=3", line: 42, fatal: true });
  api.timing!("lcp", 1234.6, "/market/123456");
  api.campaign!();
  hide();
  await settle();
  const by = (n: string) => sent.find((e) => e.name === n)!;
  assert.deepEqual(by("screen.view").props, { route: "/packets/:id/decide", from: "/market" });
  assert.deepEqual(by("search.submit").props, { results: 12, query_len: 12, query: "wheat prices", scope: "market" });
  assert.equal(by("error.app").props!.source, "app.js");
  assert.match(String(by("error.app").props!.msg_hash), /^[0-9a-f]{8}$/);
  assert.doesNotMatch(JSON.stringify(sent), /someone@mail|TypeError|token=abc|a@b\.co/, "no message text, query strings or personal text leave the page");
  assert.deepEqual(by("perf.timing").props, { metric: "lcp", value: 1235, route: "/market/:id", rating: "good" });
  assert.deepEqual(by("campaign.touch").props, { utm_source: "newsletter", utm_campaign: "dec", referrer_host: "example.org", touch: "first" });
  const ids = new Set(sent.map((e) => e.eid));
  assert.equal(ids.size, sent.length, "every event carries its own id");
  for (const e of sent) {
    assert.match(String(e.eid), /^[A-Za-z0-9_-]{8,40}$/);
    const v = validateEvent(e.name, e.props);
    assert.ok(v && v.ok, `${e.name} passes the catalog: ${JSON.stringify(v)}`);
  }
});

test("errors, rejections and vitals are captured automatically, and an error loop is capped", async () => {
  const { sent, listeners, settle, hide, emit } = load();
  for (let i = 0; i < 50; i++) listeners.error![0]!({ message: "boom", filename: "https://hrvst.test/app.js", lineno: 7 });
  listeners.unhandledrejection![0]!({ reason: new Error("nope") });
  emit("paint", [{ name: "first-contentful-paint", startTime: 900 }]);
  emit("largest-contentful-paint", [{ startTime: 3100 }]);
  emit("layout-shift", [{ value: 0.05, hadRecentInput: false }, { value: 0.5, hadRecentInput: true }]);
  emit("event", [{ interactionId: 1, duration: 650 }]);
  emit("navigation", [{ responseStart: 120, loadEventEnd: 1500 }]);
  hide();
  await settle();
  assert.equal(sent.filter((e) => e.name === "error.app").length, 20, "at most 20 errors per page");
  const metric = (m: string) => sent.find((e) => e.name === "perf.timing" && e.props!.metric === m)?.props;
  assert.deepEqual(metric("fcp"), { metric: "fcp", value: 900, route: "/packets/:id/decide", rating: "good" });
  assert.equal(metric("lcp")!.rating, "needs-improvement");
  assert.equal(metric("cls")!.value, 0.05, "shifts right after input do not count");
  assert.equal(metric("inp")!.rating, "poor");
  assert.equal(metric("ttfb")!.value, 120);
  for (const e of sent) assert.ok(validateEvent(e.name, e.props)?.ok, e.name);
});

test("auto: false leaves errors and vitals to the product", async () => {
  const { listeners } = load({ auto: false });
  assert.equal(listeners.error, undefined);
  assert.equal(listeners.unhandledrejection, undefined);
});

test("assign asks the server once per experiment and falls back to the control when it cannot", async () => {
  const calls: string[] = [];
  let up = true;
  const fetch = async (url: string) => {
    calls.push(url);
    if (!up) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, json: async () => (url.endsWith("/assign") ? { experiment: "cta", variant: "b" } : {}) };
  };
  const window: Record<string, unknown> = { addEventListener: () => {} };
  const document = { addEventListener: () => {}, visibilityState: "visible" };
  runInNewContext(SOURCE, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {}, Uint8Array, Math });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => Promise<string>> }).init({ app: "hrvst", endpoint: "https://h.test/v1/usage", token: () => "t", auto: false });
  assert.equal(await api.assign!("cta", ["a", "b"]), "b");
  assert.equal(await api.assign!("cta", ["a", "b"]), "b");
  assert.equal(calls.filter((u) => u.endsWith("/assign")).length, 1, "cached for the page");
  up = false;
  assert.equal(await api.assign!("other", ["ctl", "x"]), "ctl", "server away: control");
});
