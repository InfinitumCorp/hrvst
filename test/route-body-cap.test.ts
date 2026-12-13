import assert from "node:assert/strict";
import test from "node:test";
import { createOpenClaw, createOpenClawRoutes, MAX_REQUEST_BYTES as OPENCLAW_MAX } from "../src/openclaw/openclaw.mjs";
import { createConjureRoutes, MAX_REQUEST_BYTES as CONJURE_MAX } from "../src/conjure/conjure.mjs";
import { createSearchRoutes, MAX_REQUEST_BYTES as SEARCH_MAX } from "../src/search/search.mjs";

// On Workers/Deno/Bun the route handlers get the raw request stream (only the Node adapter
// stops at 64 KB), so each handler must bound what it reads itself.

/** A streamed POST body of `chunks` pieces of `size` bytes, counting pulls and noting a cancel. */
function streamedPost(url: string, size: number, chunks: number, headers: Record<string, string> = {}) {
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (state.pulled >= chunks) return ctl.close();
      state.pulled++;
      ctl.enqueue(new Uint8Array(size).fill(0x20));
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  const request = new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, duplex: "half" } as RequestInit);
  return { request, state };
}

const neverCalled = (async () => { throw new Error("upstream must not be called"); }) as unknown as typeof fetch;

const routes = {
  openclaw: { url: "http://h/api/openclaw", handle: createOpenClawRoutes({ openclaw: createOpenClaw({ url: "https://gw.example/", token: "t", fetch: neverCalled }) }) },
  conjure: { url: "http://h/api/conjure", handle: createConjureRoutes({ conjure: { handleMention: async () => { throw new Error("must not run"); } } as any, secret: "s" }) },
  search: { url: "http://h/api/search", handle: createSearchRoutes({ search: { engines: ["x"], answers: false, ask: async () => { throw new Error("must not run"); } } as any }) },
};

test("all three route modules share the same 256 KB request cap", () => {
  assert.equal(OPENCLAW_MAX, 256 * 1024);
  assert.equal(CONJURE_MAX, OPENCLAW_MAX);
  assert.equal(SEARCH_MAX, OPENCLAW_MAX);
});

for (const [name, r] of Object.entries(routes)) {
  test(`${name}: a streamed body past the cap is a 413 and the stream is cancelled, not buffered`, async () => {
    // 64 KB chunks, up to 64 MB offered; the handler must stop soon after 256 KB.
    const { request, state } = streamedPost(r.url, 64 * 1024, 1024);
    const res = await r.handle(request, { user: "cid:a" });
    assert.equal(res!.status, 413);
    assert.deepEqual(await res!.json(), { error: "request is too large" });
    assert.ok(state.pulled <= 8, `pulled ${state.pulled} chunks`);
    assert.ok(state.cancelled);
  });

  test(`${name}: a declared Content-Length over the cap is refused without reading the body`, async () => {
    const { request, state } = streamedPost(r.url, 1024, 4, { "content-length": String(OPENCLAW_MAX + 1) });
    const res = await r.handle(request, { user: "cid:a" });
    assert.equal(res!.status, 413);
    assert.equal(state.pulled, 0);
  });

  test(`${name}: a normal-sized body that is not JSON is still a 400, not a 413`, async () => {
    const res = await r.handle(new Request(r.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" }), { user: "cid:a" });
    assert.equal(res!.status, 400);
  });
}

test("a body just under the cap is read and handled normally", async () => {
  const padding = " ".repeat(OPENCLAW_MAX - 64);
  const body = `{"text":"no mention here"}${padding}`;
  assert.ok(Buffer.byteLength(body) <= OPENCLAW_MAX);
  const res = await routes.openclaw.handle(new Request(routes.openclaw.url, { method: "POST", headers: { "content-type": "application/json" }, body }), { user: "cid:a" });
  assert.equal(res!.status, 200);
  assert.deepEqual(await res!.json(), { mention: false });
});
