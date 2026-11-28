import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("../src/collector/hrvst-usage.js", import.meta.url), "utf8");

/** Load the script with a fake page; returns its API and the requests it made. */
function load(consented: boolean) {
  const calls: Array<{ url: string; body: unknown; keepalive: boolean }> = [];
  let consents = consented ? [{ app: "cumulus-notes" }] : [];
  const fetch = async (url: string, init: { body?: string; keepalive?: boolean }) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, body, keepalive: !!init.keepalive });
    if (url.endsWith("/consents")) consents = [{ app: "cumulus-notes" }];
    if (url.endsWith("/revoke")) consents = [];
    return { ok: true, json: async () => (url.endsWith("/usage") ? { consents } : {}) };
  };
  const window: Record<string, unknown> = { addEventListener: () => {} };
  const document = { documentElement: { lang: "en" }, addEventListener: () => {}, visibilityState: "visible" };
  runInNewContext(SOURCE, { window, document, fetch, setTimeout: () => 1, clearTimeout: () => {} });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => unknown> }).init({
    app: "cumulus-notes",
    endpoint: "https://hrvst.example/v1/usage/",
    token: () => "t-ada",
  });
  return { api, calls, settle: () => new Promise((r) => setImmediate(r)) };
}

test("nothing is sent before the person turns sharing on", async () => {
  const { api, calls, settle } = load(false);
  await settle();
  for (let i = 0; i < 30; i++) api.track!("note.edit");
  await settle();
  assert.deepEqual(calls.map((c) => c.url), ["https://hrvst.example/v1/usage"], "only the consent check");
  assert.equal(api.isEnabled!(), false);
});

test("once on, events go in batches with identity keys dropped; turning off revokes and stops", async () => {
  const { api, calls, settle } = load(false);
  await settle();
  await api.enable!();
  for (let i = 0; i < 20; i++) api.track!("note.edit", { words: i, user_id: "u1", email: "a@b.co", screen: "editor" });
  api.track!("Bad Name");
  await settle();
  const batch = calls.find((c) => c.url.endsWith("/events"))!;
  const body = batch.body as { app: string; events: Array<{ name: string; props?: Record<string, unknown> }> };
  assert.equal(body.app, "cumulus-notes");
  assert.equal(body.events.length, 20);
  assert.deepEqual(body.events[3]!.props, { words: 3, screen: "editor" });

  await api.disable!();
  assert.ok(calls.at(-1)!.url.endsWith("/consents/cumulus-notes/revoke"));
  const before = calls.length;
  for (let i = 0; i < 25; i++) api.track!("note.edit");
  await settle();
  assert.equal(calls.length, before, "nothing after turning off");
});

test("a person who already opted in is picked up on load", async () => {
  const { api, settle } = load(true);
  await settle();
  assert.equal(api.isEnabled!(), true);
});
