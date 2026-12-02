import assert from "node:assert/strict";
import test from "node:test";
import { createCrawler, resolvesPublic } from "../src/search/search.mjs";

/** A response whose headers arrive at once and whose body never finishes. */
function trickling(): Response {
  const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("<html><title>slow")); } });
  return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
}

test("a page that sends headers and then trickles its body is cut off at the deadline", async () => {
  const crawl = createCrawler({ robots: false, timeoutMs: 150, fetch: async () => trickling() });
  const started = Date.now();
  assert.equal(await crawl("https://93.184.216.34/page"), null);
  assert.ok(Date.now() - started < 2_000, "the crawl did not hang");
});

test("robots.txt is read without following redirects, so it cannot point the crawler inward", async () => {
  const asked: string[] = [];
  const crawl = createCrawler({
    timeoutMs: 1_000,
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      asked.push(`${url} ${init?.redirect}`);
      if (String(url).endsWith("/robots.txt")) return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
      return new Response("<title>ok</title><p>hello</p>", { status: 200, headers: { "content-type": "text/html" } });
    },
  });
  const page = await crawl("https://93.184.216.34/page");
  assert.equal(page?.title, "ok");
  assert.ok(asked.every((a) => a.endsWith(" manual")), asked.join("\n"));
  assert.ok(!asked.some((a) => a.includes("169.254")));
});

test("a redirect to a private address literal is refused", async () => {
  const crawl = createCrawler({ robots: false, timeoutMs: 1_000, fetch: async () => new Response(null, { status: 302, headers: { location: "http://10.0.0.5/admin" } }) });
  assert.equal(await crawl("https://93.184.216.34/page"), null);
});

test("host names are looked up: one that resolves to loopback is refused", async () => {
  assert.equal(await resolvesPublic("localhost"), false);
  assert.equal(await resolvesPublic("127.0.0.1"), false);
  assert.equal(await resolvesPublic("::ffff:10.1.2.3"), false);
  assert.equal(await resolvesPublic("93.184.216.34"), true);
});
