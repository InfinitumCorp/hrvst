import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("../src/collector/hrvst-usage.js", import.meta.url), "utf8");

/** Load the collector with a fake page. `token` may start empty and be set later. */
function load(token: string | null) {
  const calls: Array<{ url: string; body: unknown; keepalive: boolean }> = [];
  const fetch = async (url: string, init: { body?: string; keepalive?: boolean }) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, body, keepalive: !!init.keepalive });
    return { ok: true, json: async () => ({}) };
  };
  let current = token;
  const window: Record<string, unknown> = { addEventListener: () => {} };
  const document = { documentElement: { lang: "en" }, addEventListener: () => {}, visibilityState: "visible" };
  runInNewContext(SOURCE, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {} });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => unknown> }).init({
    app: "veil",
    endpoint: "https://hrvst.example/v1/usage/",
    token: () => current,
  });
  return { api, calls, settle: () => new Promise((r) => setImmediate(r)), setToken: (next: string | null) => { current = next; } };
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

test("the collector source does not offer a product-level off switch", () => {
  assert.doesNotMatch(SOURCE, /renderToggle|type = "checkbox"|Sharing is off/);
});
