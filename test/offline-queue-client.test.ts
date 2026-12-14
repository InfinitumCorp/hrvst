import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
// The offline queue, from its constant to the end of flushQueue (just before renderQueue).
const QUEUE = APP.slice(APP.indexOf("  const QUEUE_MAX = 50;"), APP.indexOf("  function renderQueue("));

type Item = { body: { clientRef: string }; error?: string };

/** Runs the app's queue code with a fake server that answers each send with `reply(ref)`. */
function harness(reply: (ref: string) => number | "network") {
  const storage = new Map<string, string>();
  const sent: string[] = [];
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };
  const api = async (_path: string, body: { clientRef: string }) => {
    const r = reply(body.clientRef);
    if (r === "network") throw new TypeError("Failed to fetch");
    if (r >= 400) throw Object.assign(new Error(`HTTP ${r}`), { status: r });
    sent.push(body.clientRef);
    return {};
  };
  const make = new Function(
    "localStorage", "navigator", "api", "t", "renderQueue", "status", "load", "me", "crypto",
    `${QUEUE}\nreturn { readQueue, writeQueue, flushQueue };`,
  );
  const q = make(localStorage, { onLine: true }, api, (s: string) => s, () => {}, () => {}, async () => {}, "cid:ann", globalThis.crypto) as {
    readQueue: () => Item[];
    writeQueue: (q: Item[]) => void;
    flushQueue: () => Promise<void>;
  };
  return { ...q, sent };
}

const items = (...refs: string[]): Item[] => refs.map((clientRef) => ({ body: { clientRef } }));

for (const status of [401, 429, 503]) {
  test(`a ${status} reply stops the flush and keeps every capture for the next try, none marked failed`, async () => {
    const h = harness((ref) => (ref === "a" ? 201 : status));
    h.writeQueue(items("a", "b", "c"));
    await h.flushQueue();
    assert.deepEqual(h.sent, ["a"]);
    assert.deepEqual(h.readQueue(), items("b", "c"), "b and c wait unmarked, so the next automatic flush sends them");
  });
}

test("a refusal (400) is kept with its reason and the rest still go out", async () => {
  const h = harness((ref) => (ref === "b" ? 400 : 201));
  h.writeQueue(items("a", "b", "c"));
  await h.flushQueue();
  assert.deepEqual(h.sent, ["a", "c"]);
  assert.deepEqual(h.readQueue(), [{ body: { clientRef: "b" }, error: "HTTP 400" }]);
});

test("a network failure stops the flush with nothing marked", async () => {
  const h = harness(() => "network");
  h.writeQueue(items("a", "b"));
  await h.flushQueue();
  assert.deepEqual(h.readQueue(), items("a", "b"));
});

test("capture templates: damaged stored entries are skipped, good ones kept", () => {
  const code = APP.slice(APP.indexOf("  const TEMPLATE_MAX = 10;"), APP.indexOf("  function renderTemplates("));
  const stored = JSON.stringify([null, 7, "x", { placeLabel: "no name" }, { name: "Corner shop", category: "price" }]);
  const localStorage = { getItem: () => stored, setItem: () => {}, removeItem: () => {} };
  const { readTemplates } = new Function("localStorage", "me", `${code}\nreturn { readTemplates };`)(localStorage, "cid:ann") as { readTemplates: () => { name: string }[] };
  assert.deepEqual(readTemplates().map((x) => x.name), ["Corner shop"]);
});

test("with the sign-in token gone, a flush keeps every capture waiting (not marked failed)", async () => {
  const apiCode = APP.slice(APP.indexOf("  async function api("), APP.indexOf("  /**", APP.indexOf("  async function api(")));
  const signedOutCode = APP.slice(APP.indexOf("  function signedOut("), APP.indexOf("  /** beforeSignOut, when given"));
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };
  const window = { CumulusID: { token: () => null, signOut: () => {} } };
  let fetched = 0;
  const fetch = async () => (fetched++, new Response("{}"));
  const make = new Function(
    "localStorage", "navigator", "window", "fetch", "t", "renderQueue", "status", "load", "me", "crypto",
    `${signedOutCode}\n${apiCode}\n${QUEUE}\nreturn { readQueue, writeQueue, flushQueue };`,
  );
  const q = make(localStorage, { onLine: true }, window, fetch, (s: string) => s, () => {}, () => {}, async () => {}, "cid:ann", globalThis.crypto) as {
    readQueue: () => Item[];
    writeQueue: (q: Item[]) => void;
    flushQueue: () => Promise<void>;
  };
  q.writeQueue(items("a", "b"));
  await q.flushQueue();
  assert.equal(fetched, 0);
  assert.deepEqual(q.readQueue().map((x) => [x.body.clientRef, x.error]), [["a", undefined], ["b", undefined]]);
});

test("waiting captures: damaged stored entries are skipped, so the good ones still send", async () => {
  const h = harness(() => 201);
  h.writeQueue([null, 7, { keptAt: "x" }, { body: null }, { body: { note: "no ref" } }, ...items("a")] as never);
  assert.deepEqual(h.readQueue(), items("a"));
  await h.flushQueue();
  assert.deepEqual(h.sent, ["a"]);
});

test("a capture discarded while an earlier one is being sent does not go out", async () => {
  let q: ReturnType<typeof harness>;
  q = harness((ref) => {
    if (ref === "a") q.writeQueue(items("a", "c"));
    return 201;
  });
  q.writeQueue(items("a", "b", "c"));
  await q.flushQueue();
  assert.deepEqual(q.sent, ["a", "c"]);
  assert.deepEqual(q.readQueue(), []);
});

test("when the browser cannot store the queue, the capture is still held and sent", async () => {
  const sent: string[] = [];
  const localStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {},
  };
  const api = async (_path: string, body: { clientRef: string }) => void sent.push(body.clientRef);
  const make = new Function(
    "localStorage", "navigator", "api", "t", "renderQueue", "status", "load", "me", "crypto",
    `${QUEUE}\nreturn { readQueue, writeQueue, flushQueue };`,
  );
  const q = make(localStorage, { onLine: true }, api, (s: string) => s, () => {}, () => {}, async () => {}, "cid:ann", globalThis.crypto) as {
    readQueue: () => Item[];
    writeQueue: (q: Item[]) => void;
    flushQueue: () => Promise<void>;
  };
  q.writeQueue(items("a", "b"));
  assert.deepEqual(q.readQueue(), items("a", "b"));
  await q.flushQueue();
  assert.deepEqual(sent, ["a", "b"]);
  assert.deepEqual(q.readQueue(), []);
});
