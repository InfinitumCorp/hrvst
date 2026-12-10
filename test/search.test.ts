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

test("checkCitations lists only the citations left in the answer after it is cut to length", async () => {
  const { checkCitations } = await import("../src/search/search.mjs");
  assert.deepEqual(checkCitations("A [1] and B [2], not [7].", 3), { text: "A [1] and B [2], not .", used: [1, 2] });
  // A source cited only past the 12,000-character limit is not in the text, so it is not listed as used.
  const long = checkCitations(`Start [1]. ${"x".repeat(12_000)} End [2].`, 2);
  assert.equal(long.text.length <= 12_000, true);
  assert.equal(long.text.includes("[2]"), false);
  assert.deepEqual(long.used, [1]);
});

test("helpers: surrogate-half entities are dropped, home.arpa and localdomain names are refused, pages and Yandex XML read cleanly", async () => {
  const { decodeEntities, isPublicUrl, extractText, parseYandexXml } = await import("../src/search/search.mjs");
  // A lone surrogate is not a character; a real astral entity still decodes.
  assert.equal(decodeEntities("a&#xD800;b&#57343;c"), "abc");
  assert.equal(decodeEntities("&#x1F600; &#X41; &AMP; &#0; &#1114112; &unknown;"), "\u{1F600} A &   &unknown;");
  for (const u of ["http://router.home.arpa/", "http://localhost.localdomain/", "http://box.localdomain./", "http://ip6-localhost/", "http://ip6-loopback/"]) {
    assert.equal(isPublicUrl(u), false, u);
  }
  assert.equal(isPublicUrl("https://home.arpa.example.com/"), true);
  const page = extractText('<html><head><title>T &amp; t</title><meta content="d" name="description"></head><body><nav>menu</nav><p>Hello<br>world</p><script>x</script></body></html>');
  assert.equal(page.title, "T & t");
  assert.equal(page.description, "d");
  assert.ok(page.text.endsWith("Hello\nworld"));
  assert.ok(!page.text.includes("menu") && !page.text.includes("x\n"));
  const docs = parseYandexXml("<doc><url>https://a.ru/?a=1&amp;b=2</url><title>T <hlword>x</hlword></title><passages><passage>p1</passage><passage>p2</passage></passages></doc><doc><url></url></doc><doc><url>https://b.ru/</url><headline>h</headline></doc>");
  assert.deepEqual(docs, [
    { title: "T x", url: "https://a.ru/?a=1&b=2", snippet: "p1 p2" },
    { title: "", url: "https://b.ru/", snippet: "h" },
  ]);
});

test("routes: past 10,000 people the rate map drops idle people first, so a busy person keeps their limit", async () => {
  const { createSearchRoutes } = await import("../src/search/search.mjs");
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const handle = createSearchRoutes({ search: { engines: ["x"], answers: false, ask: async () => ({ answer: "", sources: [] }) } as any, perMinute: 1 });
    const ask = (user: string) =>
      handle(new Request("http://h/api/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "q" }) }), { user }).then((r) => r!.status);
    for (let i = 0; i < 10_000; i++) assert.equal(await ask(`idle${i}`), 200);
    now += 61_000;
    assert.equal(await ask("busy"), 200);
    assert.equal(await ask("busy"), 429);
    // The map now passes 10,000 people; the idle ones are dropped, the busy one is kept.
    assert.equal(await ask("newcomer"), 200);
    assert.equal(await ask("busy"), 429);
    now += 61_000;
    assert.equal(await ask("busy"), 200);
  } finally {
    Date.now = realNow;
  }
});
