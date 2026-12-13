import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("../src/collector/hrvst-usage.js", import.meta.url), "utf8");

type Usage = {
  init: (o: unknown) => Record<string, (...a: unknown[]) => Promise<unknown>>;
  readReply: (res: unknown, max?: number) => Promise<unknown>;
  MAX_REPLY_BYTES: number;
};

function load(fetch: (url: string) => Promise<unknown>): Usage {
  const window: Record<string, unknown> = { addEventListener() {} };
  const document = { documentElement: { lang: "en" }, addEventListener() {}, visibilityState: "visible" };
  runInNewContext(SOURCE, { window, document, fetch, TextDecoder, setTimeout: () => 0, clearTimeout() {} });
  return window.HRVSTUsage as Usage;
}

/** A reply streamed in 1 KB chunks; records how many chunks were pulled and whether it was cancelled. */
function streamed(text: string, headers: Record<string, string> = {}) {
  const bytes = new TextEncoder().encode(text);
  const state = { pulled: 0, cancelled: false, jsonCalled: false };
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (offset >= bytes.length) return c.close();
      state.pulled++;
      c.enqueue(bytes.slice(offset, offset + 1024));
      offset += 1024;
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  const res = {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    body,
    json: async () => { state.jsonCalled = true; return JSON.parse(text); },
  };
  return { res, state };
}

test("readReply parses a small streamed JSON reply, including multi-byte text split across chunks", async () => {
  const u = load(async () => ({}));
  const value = "ё".repeat(700); // 1400 bytes: a two-byte letter falls on the 1 KB chunk edge
  const { res, state } = streamed(JSON.stringify({ variant: value }));
  assert.equal(JSON.stringify(await u.readReply(res)), JSON.stringify({ variant: value }));
  assert.equal(state.jsonCalled, false, "the stream is read, not res.json()");
  assert.equal(u.MAX_REPLY_BYTES, 64 * 1024);
});

test("readReply refuses a declared Content-Length over the cap without reading it", async () => {
  const u = load(async () => ({}));
  const { res, state } = streamed("{}", { "content-length": String(64 * 1024 + 1) });
  await assert.rejects(u.readReply(res), /too large/);
  assert.equal(state.pulled, 0);
  assert.equal(state.cancelled, true);
});

test("readReply stops and cancels an undeclared stream once it passes the cap", async () => {
  const u = load(async () => ({}));
  const { res, state } = streamed(JSON.stringify({ pad: "x".repeat(200_000) }));
  await assert.rejects(u.readReply(res), /too large/);
  assert.equal(state.cancelled, true);
  assert.ok(state.pulled <= 66, `read ${state.pulled} KB, not the whole 200 KB`);
});

test("an oversized /assign reply falls back to the control variant", async () => {
  const u = load(async (url) => {
    assert.ok(url.endsWith("/assign"));
    return streamed(JSON.stringify({ variant: "b", pad: "x".repeat(100_000) })).res;
  });
  const api = u.init({ app: "hrvst", endpoint: "https://hrvst.example/v1/usage", token: () => "t", owner: () => "cid:a", auto: false, storage: null });
  assert.equal(await api.assign("checkout", ["a", "b"]), "a");
});

test("an accepted /events batch does not read its reply, so the batch is not sent twice", async () => {
  const sent: string[] = [];
  const states: Array<{ cancelled: boolean; jsonCalled: boolean; pulled: number }> = [];
  const u = load(async (url) => {
    sent.push(url.slice(url.lastIndexOf("/") + 1));
    const r = streamed(url.endsWith("/events") ? "x".repeat(200_000) : "{}");
    if (url.endsWith("/events")) states.push(r.state);
    return r.res;
  });
  const api = u.init({ app: "hrvst", endpoint: "https://hrvst.example/v1/usage", token: () => "t", owner: () => "cid:a", auto: false, storage: null });
  api.track("open");
  await api.enable();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.filter((p) => p === "events").length, 1);
  assert.equal(states[0].jsonCalled, false);
  assert.equal(states[0].pulled, 0, "the /events reply body is not read");
  assert.equal(states[0].cancelled, true);
});
