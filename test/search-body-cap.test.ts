import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_ENGINE_REPLY_BYTES,
  braveEngine,
  createSearch,
  openAiChat,
  readJsonBounded,
  searxngEngine,
  yandexEngine,
} from "../src/search/search.mjs";

/** A streamed reply that sends `chunks` pieces of `size` bytes each, counting how many were pulled. */
function streamed(size: number, chunks: number, headers: Record<string, string> = {}) {
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (pulled >= chunks) return ctl.close();
      pulled++;
      ctl.enqueue(new Uint8Array(size).fill(0x20));
    },
    cancel() { cancelled = true; },
  });
  const res = new Response(body, { status: 200, headers: { "content-type": "application/json", ...headers } });
  return { res, stats: () => ({ pulled, cancelled }) };
}

const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });

test("readJsonBounded parses small replies and refuses oversized, cut-off or non-JSON ones", async () => {
  assert.deepEqual(await readJsonBounded(json({ a: 1 }), 100), { a: 1 });
  assert.equal(await readJsonBounded(new Response("not json"), 100), null);
  // Declared length over the cap: refused before reading.
  const declared = streamed(10, 1, { "content-length": "5000" });
  assert.equal(await readJsonBounded(declared.res, 100), null);
  assert.equal(declared.stats().pulled, 0);
  // Streamed past the cap: cancelled early rather than read to the end.
  const big = streamed(64, 1000);
  assert.equal(await readJsonBounded(big.res, 256), null);
  assert.ok(big.stats().pulled < 10, `pulled ${big.stats().pulled} chunks`);
  assert.equal(big.stats().cancelled, true);
  // A stream that breaks off is null, not a throw.
  const broken = new Response(new ReadableStream({ pull(ctl) { ctl.error(new Error("reset")); } }));
  assert.equal(await readJsonBounded(broken, 100), null);
});

test("an oversized engine reply is a 502 for SearXNG, Yandex and Brave", async () => {
  const huge = () => streamed(65_536, Math.ceil(MAX_ENGINE_REPLY_BYTES / 65_536) + 4).res;
  const engines = [
    searxngEngine({ url: "https://sx.example", fetch: async () => huge() }),
    yandexEngine({ apiKey: "k", folderId: "f", fetch: async () => huge() }),
    braveEngine({ apiKey: "k", fetch: async () => huge() }),
  ];
  for (const e of engines) await assert.rejects(e.search("q"), (err: any) => err.status === 502 && /oversized/.test(err.message));
});

test("a non-JSON engine reply is a 502 and the next engine answers", async () => {
  const bad = searxngEngine({ url: "https://sx.example", fetch: async () => new Response("<html>oops</html>", { status: 200 }) });
  const good = braveEngine({ apiKey: "k", fetch: async () => json({ web: { results: [{ title: "T", url: "https://ok.example/", description: "d" }] } }) });
  const search = createSearch({ engines: [bad, good], crawl: async () => null });
  const out = await search.ask("q");
  assert.equal(out.engine, "brave");
  assert.equal(out.sources.length, 1);
});

test("an oversized answer-model reply yields an empty answer, not a buffered body", async () => {
  const big = streamed(65_536, Math.ceil(MAX_ENGINE_REPLY_BYTES / 65_536) + 4);
  const chat = openAiChat({ baseUrl: "https://ai.example/v1", fetch: async () => big.res });
  assert.equal(await chat([{ role: "user", content: "hi" }]), "");
  assert.equal(big.stats().cancelled, true);
  const ok = openAiChat({ baseUrl: "https://ai.example/v1", fetch: async () => json({ choices: [{ message: { content: "fine" } }] }) });
  assert.equal(await ok([{ role: "user", content: "hi" }]), "fine");
});
