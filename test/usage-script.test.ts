import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { BLOCKED_WORDS } from "../src/usage.ts";

const SOURCE = readFileSync(new URL("../src/collector/hrvst-usage.js", import.meta.url), "utf8");

/** Load the collector with a fake page. `token` may start empty and be set later. */
function load(token: string | null, status = 200, cancelled: string[] = []) {
  const calls: Array<{ url: string; body: unknown; keepalive: boolean }> = [];
  const fetch = async (url: string, init: { body?: string; keepalive?: boolean }) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, body, keepalive: !!init.keepalive });
    return { ok: status < 400, status, json: async () => ({}), body: { cancel: async () => { cancelled.push(url); } } };
  };
  let current = token;
  const listeners: Record<string, () => void> = {};
  const window: Record<string, unknown> = { addEventListener: (type: string, f: () => void) => { listeners[type] = f; } };
  const document = { documentElement: { lang: "en" }, addEventListener: () => {}, visibilityState: "visible" };
  runInNewContext(SOURCE, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {} });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => unknown> }).init({
    app: "veil",
    endpoint: "https://hrvst.example/v1/usage/",
    token: () => current,
  });
  return { api, calls, listeners, settle: () => new Promise((r) => setImmediate(r)), setToken: (next: string | null) => { current = next; } };
}

test("nothing is sent until a Cumulus ID token is present", async () => {
  const { api, calls, settle, setToken } = load(null);
  await settle();
  for (let i = 0; i < 30; i++) api.track!("connect");
  await settle();
  assert.equal(calls.length, 0);
  assert.equal(api.isEnabled!(), false);
  setToken("t-ada");
  for (let i = 0; i < 20; i++) api.track!("connect");
  await settle();
  assert.equal(api.isEnabled!(), true);
  const batch = calls.find((c) => c.url.endsWith("/events"));
  assert.ok(batch, "events go out once the token is present");
  assert.equal((batch!.body as { app: string }).app, "veil");
  assert.ok(calls.some((c) => c.url.endsWith("/consents")), "launch creates the collection record");
});

test("a signed-in product sends without a toggle, and identity keys are dropped", async () => {
  const { api, calls, settle } = load("t-ada");
  await settle();
  assert.equal(api.isEnabled!(), true);
  assert.equal("renderToggle" in api, false);
  assert.equal("disable" in api, false);
  for (let i = 0; i < 20; i++) api.track!("connect", { protocol: "wireguard", user_id: "u1", email: "a@b.co", username: "ada", phonenumber: "x", home_city: "Moscow" });
  api.track!("Bad Name");
  await settle();
  const batch = calls.find((c) => c.url.endsWith("/events"))!;
  const body = batch.body as { app: string; events: Array<{ name: string; props?: Record<string, unknown> }> };
  assert.equal(body.app, "veil");
  assert.equal(body.events.length, 20);
  assert.deepEqual(body.events[3]!.props, { protocol: "wireguard" });
  await api.enable!();
  assert.ok(calls.some((c) => c.url.endsWith("/consents")));
});

test("the collector drops the identity keys the server drops, a number on the end included", async () => {
  const { cleanProps } = await import("../src/usage.ts");
  const keys = ["email2", "phone1", "name2", "user1", "address_2", "home_city2", "card01", "imsi", "msisdn", "iccid", "idfa", "gaid", "ssn", "snils", "inn", "iban", "nationalid", "ipv4", "ipv6", "sim_iccid", "bank_iban2"];
  for (const key of keys) assert.equal(cleanProps({ [key]: true }), undefined, `server keeps ${key}`);
  const { api, calls, settle } = load("t-ada");
  await settle();
  for (const key of keys) api.track!("connect", { [key]: true, protocol: "wireguard" });
  for (let i = keys.length; i < 40; i++) api.track!("connect");
  await settle();
  const events = calls.filter((c) => c.url.endsWith("/events")).flatMap((c) => (c.body as { events: Array<{ props?: Record<string, unknown> }> }).events);
  for (let i = 0; i < keys.length; i++) assert.deepEqual(events[i]!.props, { protocol: "wireguard" }, keys[i]);
  // Words that only start like a blocked one are kept.
  const kept = load("t-ada");
  for (let i = 0; i < 20; i++) kept.api.track!("connect", { innings: 1, ipsum: 2, mailbox_full: true });
  await kept.settle();
  const keptBody = kept.calls.find((c) => c.url.endsWith("/events"))!.body as { events: Array<{ props?: Record<string, unknown> }> };
  assert.deepEqual(keptBody.events[0]!.props, { innings: 1, ipsum: 2, mailbox_full: true });
});

test("the collector source does not offer a product-level off switch", () => {
  assert.doesNotMatch(SOURCE, /renderToggle|type = "checkbox"|Sharing is off/);
});

test("the send as the page goes away stays under the 64 KB keepalive limit; the rest wait for the next send", async () => {
  const { api, calls, listeners, settle, setToken } = load(null);
  const heavy = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, "ж".repeat(80)]));
  for (let i = 0; i < 100; i++) api.track!("connect", heavy);
  setToken("t-ada");
  listeners.pagehide!();
  await settle();
  const first = calls.find((c) => c.url.endsWith("/events") && c.keepalive)!;
  const sent = (first.body as { events: unknown[] }).events.length;
  assert.ok(Buffer.byteLength(JSON.stringify(first.body)) <= 64 * 1024, `keepalive body is ${Buffer.byteLength(JSON.stringify(first.body))} bytes`);
  assert.ok(sent > 0 && sent < 100, `${sent} of 100 events in the keepalive send`);
  listeners.pagehide!();
  await settle();
  const total = calls.filter((c) => c.url.endsWith("/events")).reduce((n, c) => n + (c.body as { events: unknown[] }).events.length, 0);
  assert.ok(total > sent, "the events left over go in a later send");
});

test("a token() that throws (the sign-in script not loaded yet) never breaks the product and reads as signed out", async () => {
  const calls: string[] = [];
  const fetch = async (url: string) => (calls.push(url), { ok: true, json: async () => ({}) });
  const listeners: Record<string, () => void> = {};
  const window: Record<string, unknown> = { addEventListener: (type: string, f: () => void) => { listeners[type] = f; } };
  const document = { addEventListener: () => {}, visibilityState: "visible" };
  runInNewContext(SOURCE, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {} });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => unknown> }).init({
    app: "veil",
    endpoint: "https://hrvst.example/v1/usage",
    token: () => (window.CumulusID as { token: () => string }).token(),
  });
  api.track!("connect");
  assert.equal(api.isEnabled!(), false);
  listeners.pagehide!();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 0);
  window.CumulusID = { token: () => "t-ada" };
  listeners["cumulus-id"]!();
  await new Promise((r) => setImmediate(r));
  assert.equal(api.isEnabled!(), true);
  assert.ok(calls.some((u) => u.endsWith("/consents")));
});

test("a refused reply (401, 5xx) has its unread body cancelled, so the connection is freed at once", async () => {
  const cancelled: string[] = [];
  const { api, calls, settle } = load("t-ada", 503, cancelled);
  await settle();
  for (let i = 0; i < 20; i++) api.track!("connect");
  await settle();
  assert.ok(calls.some((c) => c.url.endsWith("/consents")));
  assert.ok(calls.some((c) => c.url.endsWith("/events")));
  assert.ok(cancelled.some((u) => u.endsWith("/consents")), "the refused consents reply body is cancelled");
  assert.ok(cancelled.some((u) => u.endsWith("/events")), "the refused events reply body is cancelled");
});

test("every property key the server drops never leaves the device either, numbered ones included", async () => {
  const { api, calls, settle } = load("t-ada");
  await settle();
  const keys = [...BLOCKED_WORDS].flatMap((w) => [w, `${w}2`, `old_${w}`, `${w}_value`]);
  for (let i = 0; i < keys.length; i += 8) api.track!("connect", Object.fromEntries(keys.slice(i, i + 8).map((k) => [k, 1])));
  // Words that only start like a blocked one stay.
  api.track!("connect", { protocol: "wireguard", inner: 1, passes: 2, ipad: 3 });
  for (let i = 0; i < 100; i++) api.track!("done");
  await settle();
  const sent = calls.filter((c) => c.url.endsWith("/events")).flatMap((c) => (c.body as { events: Array<{ props?: object }> }).events);
  assert.deepEqual(sent.flatMap((e) => (e.props ? [e.props] : [])), [{ protocol: "wireguard", inner: 1, passes: 2, ipad: 3 }]);
});
