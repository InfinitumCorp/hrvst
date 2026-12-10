// @search in [HRVST]: the /v1/search route behind the API token; off until a search engine is configured.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

let hrvst: Server;
let base = "";

before(async () => {
  for (const k of ["SEARXNG_URL", "YANDEX_SEARCH_API_KEY", "YANDEX_FOLDER_ID", "BRAVE_SEARCH_API_KEY"]) delete process.env[k];
  const { createHrvstServer } = await import("../src/server.ts");
  hrvst = createHrvstServer("api-token");
  await new Promise<void>((r) => hrvst.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(hrvst.address() as AddressInfo).port}`;
});
after(() => hrvst.close());

const H = { authorization: "Bearer api-token", "content-type": "application/json" };

test("@search needs the API token and an owner", async () => {
  assert.equal((await fetch(`${base}/v1/search?owner=cid_1`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
  assert.equal((await fetch(`${base}/v1/search`, { method: "POST", headers: H, body: JSON.stringify({ query: "q" }) })).status, 401);
});

test("@search is off until a search engine is configured", async () => {
  const get = await (await fetch(`${base}/v1/search?owner=cid_1`, { headers: H })).json();
  assert.deepEqual(get, { connected: false, engines: [], answers: false });
  assert.equal((await fetch(`${base}/v1/search?owner=cid_1`, { method: "POST", headers: H, body: JSON.stringify({ query: "q" }) })).status, 503);
});

test("crawler: a robots.txt redirect to an internal address is not followed, and localhost. is refused", async () => {
  const { createCrawler, isPublicUrl } = await import("../src/search/search.mjs");
  assert.equal(isPublicUrl("http://localhost./"), false);
  assert.equal(isPublicUrl("http://foo.internal../x"), false);
  assert.equal(isPublicUrl("https://example.com./"), true);
  // 6to4 and Teredo addresses wrap an IPv4 address (here 127.0.0.1); 198.18/15 and 192.0.0/24 are reserved.
  assert.equal(isPublicUrl("http://[2002:7f00:1::]/"), false);
  assert.equal(isPublicUrl("http://[2001:0:0:1::5]/"), false);
  assert.equal(isPublicUrl("http://[2001::5]/"), false);
  assert.equal(isPublicUrl("http://198.18.0.1/"), false);
  assert.equal(isPublicUrl("http://192.0.0.170/"), false);
  assert.equal(isPublicUrl("http://[2001:4860::1]/"), true);
  assert.equal(isPublicUrl("http://198.20.0.1/"), true);
  const asked: string[] = [];
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    asked.push(u);
    // A real fetch would follow on its own; every call must leave redirects to the crawler to check.
    assert.equal(init?.redirect, "manual");
    if (u === "https://example.com/robots.txt") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    return new Response("<html><title>t</title><body>hello</body></html>", { status: 200, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  const page = await createCrawler({ fetch: fake })("https://example.com/page");
  assert.equal(page?.title, "t");
  assert.deepEqual(asked, ["https://example.com/robots.txt", "https://example.com/page"]);
});

test("crawler: unread bodies of a failed robots.txt and a failed page are cancelled", async () => {
  const { createCrawler } = await import("../src/search/search.mjs");
  const cancelled: string[] = [];
  const body = (name: string) => new ReadableStream({ cancel() { cancelled.push(name); } });
  const fake = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/robots.txt")) return new Response(body("robots"), { status: 404 });
    return new Response(body("page"), { status: 500, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  assert.equal(await createCrawler({ fetch: fake })("https://example.com/x"), null);
  assert.deepEqual(cancelled, ["robots", "page"]);
});

test("crawler: a robots.txt redirect to a public address is followed and its rules apply", async () => {
  const { createCrawler } = await import("../src/search/search.mjs");
  const fake = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u === "https://example.com/robots.txt") return new Response(null, { status: 301, headers: { location: "https://www.example.com/robots.txt" } });
    if (u === "https://www.example.com/robots.txt") return new Response("User-agent: *\nDisallow: /private", { status: 200, headers: { "content-type": "text/plain" } });
    return new Response("<html><title>t</title></html>", { status: 200, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  const crawl = createCrawler({ fetch: fake });
  assert.equal(await crawl("https://example.com/private/x"), null);
  assert.equal((await crawl("https://example.com/open"))?.title, "t");
});

test("page text: scripts, comments and chrome go; title and description are read", async () => {
  const { extractText } = await import("../src/search/search.mjs");
  const page = extractText(
    '<html><head><title>Shop &amp; hours</title><meta name="description" content="Open 9 hours"><style>p{}</style></head>' +
      "<body><!-- note --><nav><a>Menu</a></nav><p>Open daily.</p><script>if (a<b) {}</script><div>Closed Monday.</div><footer>f</footer></body></html>",
  );
  assert.deepEqual(page, { title: "Shop & hours", description: "Open 9 hours", text: "Shop & hours Open daily.\nClosed Monday." });
});

test("page text: a page full of unclosed tags is read in a moment, not minutes", async () => {
  const { extractText } = await import("../src/search/search.mjs");
  for (const piece of ["<", "<script ", "<meta ", "<title ", "<main ", "<!--", "<nav>", "</p "]) {
    const started = performance.now();
    extractText(piece.repeat(Math.ceil(600_000 / piece.length)));
    assert.ok(performance.now() - started < 3_000, `${JSON.stringify(piece)} took too long`);
  }
});

test("crawler: plain text full of spaces is tidied quickly, and an endless robots.txt is cut off", async () => {
  const { createCrawler } = await import("../src/search/search.mjs");
  let served = 0;
  const endless = new ReadableStream({
    pull(c) {
      served += 65_536;
      c.enqueue(new Uint8Array(65_536).fill(35));
    },
  });
  const fake = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/robots.txt")) return new Response(endless, { status: 200, headers: { "content-type": "text/plain" } });
    return new Response(`a  \n${" ".repeat(400_000)}b`, { status: 200, headers: { "content-type": "text/plain" } });
  }) as typeof fetch;
  const started = performance.now();
  const page = await createCrawler({ fetch: fake })("https://example.com/x.txt");
  assert.ok(page?.text.startsWith("a\n"));
  assert.ok(served < 1_000_000, "only the start of robots.txt was read");
  assert.ok(performance.now() - started < 3_000);
});

test("crawler: a page that sends its headers and then stalls does not hang the search", async () => {
  const { createCrawler } = await import("../src/search/search.mjs");
  const stalled = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("<title>slow</title>"));
    },
  });
  const fake = (async () => new Response(stalled, { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
  const page = await createCrawler({ fetch: fake, robots: false, timeoutMs: 100 })("https://example.com/slow");
  assert.equal(page?.title, "slow", "what arrived in time is used");
});

test("search: an engine or answer model that sends headers and then stalls on the body times out", async () => {
  const { searxngEngine, openAiChat } = await import("../src/search/search.mjs");
  const { createServer } = await import("node:http");
  const stalled = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"results":[');
  });
  await new Promise<void>((r) => stalled.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(stalled.address() as AddressInfo).port}`;
  try {
    const started = Date.now();
    await assert.rejects(searxngEngine({ url, timeoutMs: 200 }).search("q", {}));
    // The answer model's unreadable body counts as an empty answer, as a damaged one already did.
    assert.equal(await openAiChat({ baseUrl: url, timeoutMs: 200 })([{ role: "user", content: "q" }]), "");
    assert.ok(Date.now() - started < 5_000);
  } finally {
    stalled.closeAllConnections();
    stalled.close();
  }
});

test("crawler: robots.txt is read again after a day, and after minutes when it could not be had", async () => {
  const { createCrawler } = await import("../src/search/search.mjs");
  let clock = 0;
  let robots: () => Response = () => new Response("busy", { status: 503 });
  let asked = 0;
  const fake = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/robots.txt")) return asked++, robots();
    return new Response("<html><body>hello</body></html>", { status: 200, headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  const crawl = createCrawler({ fetch: fake, now: () => clock });
  const get = () => crawl("https://example.com/page");
  assert.ok(await get());
  robots = () => new Response("User-agent: *\nDisallow: /", { headers: { "content-type": "text/plain" } });
  clock += 60_000;
  assert.ok(await get());
  assert.equal(asked, 1, "not asked again within minutes of a failure");
  clock += 5 * 60_000;
  assert.equal(await get(), null, "the site's rules are picked up once it answers");
  robots = () => new Response("none", { status: 404 });
  clock += 23 * 3600_000;
  assert.equal(await get(), null);
  assert.equal(asked, 2, "a real answer is kept for the day");
  clock += 2 * 3600_000;
  assert.ok(await get());
  assert.equal(asked, 3);
});

test("a meta description keeps the other kind of quote inside it", async () => {
  const { extractText } = await import("../src/search/search.mjs");
  assert.equal(extractText(`<meta name="description" content="Moscow's best queue guide">`).description, "Moscow's best queue guide");
  assert.equal(extractText(`<meta content='The "big" shop' name='description'>`).description, 'The "big" shop');
});

test("a > inside a quoted attribute does not spill the rest of the tag into the page text", async () => {
  const { extractText } = await import("../src/search/search.mjs");
  assert.equal(extractText(`<meta property="og:title" content="Home > Shop"><div data-a='x>y' title = "p>q">Hello</div>`).text, "Hello");
  // A quote that is never closed hides nothing.
  assert.equal(extractText(`<a title="broken>Still here</a>`).text, "Still here");
  for (const piece of ['<a x="', "<a x='", '<a b="c" ', '<a =""']) {
    const started = Date.now();
    extractText(piece.repeat(Math.ceil(200_000 / piece.length)));
    assert.ok(Date.now() - started < 2000, `${piece} repeated is slow`);
  }
});
