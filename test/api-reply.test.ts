import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
// The app's request helper, and its offline queue up to renderQueue.
const API = APP.slice(APP.indexOf("  async function api("), APP.indexOf("   * A stored photo as a data: URL")).replace(/\/\*\*\s*$/, "");
const QUEUE = APP.slice(APP.indexOf("  const QUEUE_MAX = 50;"), APP.indexOf("  function renderQueue("));

/** The app's api() and queue against a server (or whatever sits in front of it) that answers with `reply`. */
function harness(reply: () => Response) {
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };
  const make = new Function(
    "window", "fetch", "trackCall", "signedOut", "localStorage", "navigator", "t", "renderQueue", "status", "load", "me", "crypto",
    `${API}\n${QUEUE}\nreturn { api, sendCapture, readQueue, writeQueue, flushQueue };`,
  );
  return make(
    { CumulusID: { token: () => "token" } }, async () => reply(), () => {}, () => {}, localStorage, { onLine: true },
    (s: string) => s, () => {}, () => {}, async () => {}, "cid:ann", globalThis.crypto,
  ) as {
    api: (path: string) => Promise<unknown>;
    sendCapture: (body: { clientRef: string }) => Promise<boolean>;
    readQueue: () => { body: { clientRef: string }; error?: string }[];
    writeQueue: (q: { body: { clientRef: string } }[]) => void;
    flushQueue: () => Promise<void>;
  };
}

// A portal or proxy page, a reply cut off in the middle, an empty body and a bare JSON value.
const UNREADABLE = ["<!doctype html><title>Sign in to Wi-Fi</title>", '{"id":"cap_1","no', "", "null", '"ok"'];

for (const body of UNREADABLE) {
  test(`a 200 reply of ${JSON.stringify(body)} is not success: the capture stays on the device`, async () => {
    const app = harness(() => new Response(body, { status: 200 }));
    assert.equal(await app.sendCapture({ clientRef: "a" }), true, "kept to be sent later");
    app.writeQueue([{ body: { clientRef: "a" } }, { body: { clientRef: "b" } }]);
    await app.flushQueue();
    assert.deepEqual(app.readQueue(), [{ body: { clientRef: "a" } }, { body: { clientRef: "b" } }], "none removed, none marked failed");
  });
}

test("a JSON object or array under a success status is returned as before", async () => {
  assert.deepEqual(await harness(() => new Response('{"ok":true}', { status: 201 })).api("/v1/board"), { ok: true });
  assert.deepEqual(await harness(() => new Response("[]", { status: 200 })).api("/v1/board"), []);
});

test("an error reply that is not JSON still reports its status", async () => {
  await assert.rejects(harness(() => new Response("<h1>Forbidden</h1>", { status: 403 })).api("/v1/board"), { status: 403, message: "Request failed ({status})" });
});
