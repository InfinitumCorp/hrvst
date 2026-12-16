import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
const between = (from: string, to: string) => APP.slice(APP.indexOf(from), APP.indexOf(to, APP.indexOf(from)));
// The app's sign-out helper, its request helper, and its offline queue up to renderQueue.
const SIGNED_OUT = between("  function signedOut(", "  /** beforeSignOut, when given");
const API = between("  async function api(", "   * A stored photo as a data: URL").replace(/\/\*\*\s*$/, "");
const QUEUE = between("  const QUEUE_MAX = 50;", "  function renderQueue(");

type Item = { body: { clientRef: string }; error?: string };

/** The app's sendCapture() for a session that has ended: `token` is what Cumulus ID still hands out. */
function harness(token: string | null) {
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };
  const calls = { signOut: 0, fetch: 0 };
  const make = new Function(
    "window", "fetch", "trackCall", "localStorage", "navigator", "t", "renderQueue", "status", "load", "me", "crypto",
    `${SIGNED_OUT}\n${API}\n${QUEUE}\nreturn { sendCapture, readQueue, writeQueue, flushQueue };`,
  );
  const app = make(
    { CumulusID: { token: () => token, signOut: () => void calls.signOut++ } },
    async () => { calls.fetch++; return new Response('{"error":"expired"}', { status: 401 }); },
    () => {}, localStorage, { onLine: true }, (s: string) => s, () => {}, () => {}, async () => {}, "cid:ann", globalThis.crypto,
  ) as {
    sendCapture: (body: { clientRef: string }) => Promise<boolean>;
    readQueue: () => Item[];
    writeQueue: (q: Item[]) => void;
    flushQueue: () => Promise<void>;
  };
  return { ...app, calls };
}

// The token ran out while the page was open (none is handed out), or the server turned it down.
for (const [name, token] of [["ran out on this device", null], ["is refused by the server", "old"]] as const) {
  test(`a capture sent after the sign-in ${name} is kept on the device, and the person is signed out`, async () => {
    const app = harness(token);
    await assert.rejects(app.sendCapture({ clientRef: "a" }), { signedOut: true, status: 401 });
    assert.deepEqual(app.readQueue().map((x) => x.body.clientRef), ["a"]);
    assert.equal(app.calls.signOut, 1);
    assert.equal(app.calls.fetch, token ? 1 : 0, "nothing is sent without a token");
  });
}

test("a full queue still keeps the capture being sent when the session ends", async () => {
  const app = harness(null);
  app.writeQueue(Array.from({ length: 50 }, (_, i) => ({ body: { clientRef: `q${i}` } })));
  await assert.rejects(app.sendCapture({ clientRef: "last" }), { signedOut: true });
  const refs = app.readQueue().map((x) => x.body.clientRef);
  assert.equal(refs.length, 51);
  assert.equal(refs.at(-1), "last");
});

test("waiting captures stay waiting, not refused, when the token has run out", async () => {
  const app = harness(null);
  app.writeQueue([{ body: { clientRef: "a" } }, { body: { clientRef: "b" } }]);
  await app.flushQueue();
  assert.deepEqual(app.readQueue(), [{ body: { clientRef: "a" } }, { body: { clientRef: "b" } }]);
});
