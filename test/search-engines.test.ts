import assert from "node:assert/strict";
import test from "node:test";
import {
  braveEngine,
  checkCitations,
  createSearch,
  createSearchRoutes,
  enginesFromEnv,
  chatFromEnv,
  openAiChat,
  parseYandexXml,
  searxngEngine,
  yandexEngine,
} from "../src/search/search.mjs";

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

test("SearXNG results are cleaned of tags and entities; a non-2xx is a 502", async () => {
  let asked = "";
  const engine = searxngEngine({ url: "https://sx.example/", fetch: async (u: any) => { asked = String(u); return json({ results: [{ title: "<b>A &amp; B</b>", url: "https://a.example/", content: "x&nbsp;y" }] }); } });
  const out = await engine.search("q", { language: "ru" });
  assert.deepEqual(out, [{ title: "A & B", url: "https://a.example/", snippet: "x y" }]);
  assert.match(asked, /^https:\/\/sx\.example\/search\?q=q&format=json/);
  assert.match(asked, /language=ru/);
  const down = searxngEngine({ url: "https://sx.example", fetch: async () => json({}, 500) });
  await assert.rejects(down.search("q"), (e: any) => e.status === 502);
});

test("Yandex: XML docs are parsed, Russian queries use the RU index, a refused key is a 502", async () => {
  const xml = "<doc><url>https://ya.example/1</url><title>One <hlword>hit</hlword></title><passages><passage>first</passage><passage>second</passage></passages></doc><doc><url>https://ya.example/2</url><title>Two</title><headline>head</headline></doc><doc><title>no url</title></doc>";
  assert.deepEqual(parseYandexXml(xml), [
    { title: "One hit", url: "https://ya.example/1", snippet: "first second" },
    { title: "Two", url: "https://ya.example/2", snippet: "head" },
  ]);
  let sent: any = null;
  const engine = yandexEngine({ apiKey: "k", folderId: "f", fetch: async (_u: any, init?: RequestInit) => { sent = JSON.parse(String(init?.body)); return json({ rawData: Buffer.from(xml).toString("base64") }); } });
  assert.equal((await engine.search("погода", { language: "en" })).length, 2);
  assert.equal(sent.query.searchType, "SEARCH_TYPE_RU");
  await engine.search("weather", { language: "en" });
  assert.equal(sent.query.searchType, "SEARCH_TYPE_COM");
  const refused = yandexEngine({ apiKey: "k", folderId: "f", fetch: async () => json({}, 403) });
  await assert.rejects(refused.search("q"), (e: any) => e.status === 502 && /API key/.test(e.message));
});

test("Brave results map title, url and description", async () => {
  const engine = braveEngine({ apiKey: "k", fetch: async () => json({ web: { results: [{ title: "T", url: "https://b.example/", description: "<i>d</i>" }] } }) });
  assert.deepEqual(await engine.search("q", { language: "en-US" }), [{ title: "T", url: "https://b.example/", snippet: "d" }]);
});

test("the answer model: text or parts content; unreachable and non-2xx are 502s", async () => {
  const chat = openAiChat({ baseUrl: "https://ai.example/v1/", fetch: async () => json({ choices: [{ message: { content: [{ text: "a" }, { text: "b" }] } }] }) });
  assert.equal(await chat([]), "ab");
  const off = openAiChat({ baseUrl: "https://ai.example/v1", fetch: async () => { throw new Error("down"); } });
  await assert.rejects(off([]), (e: any) => e.status === 502);
  const bad = openAiChat({ baseUrl: "https://ai.example/v1", fetch: async () => json({}, 500) });
  await assert.rejects(bad([]), (e: any) => e.status === 502);
});

test("citations to sources that don't exist are dropped; the used ones are listed once, in order", () => {
  assert.deepEqual(checkCitations("A [2] B [9] C [1][2] D [0]", 2), { text: "A [2] B  C [1][2] D", used: [1, 2] });
});

test("createSearch: falls through engines, de-duplicates, skips private URLs, and keeps sources when the model fails", async () => {
  const engines = [
    { name: "empty", search: async () => [] },
    {
      name: "full",
      search: async () => [
        { title: "A", url: "https://a.example/x?utm_source=z", snippet: "s1" },
        { title: "A again", url: "https://a.example/x#top", snippet: "dup" },
        { title: "inside", url: "http://127.0.0.1/admin", snippet: "private" },
        { title: "", url: "https://b.example/", snippet: "" },
      ],
    },
  ];
  const crawl = async (url: string) => ({ url, title: "page title", description: "page desc", text: "page text" });
  const search = createSearch({ engines, crawl, chat: async () => { throw new Error("model down"); } });
  const out = await search.ask("  what   is it ");
  assert.equal(out.query, "what is it");
  assert.equal(out.engine, "full");
  assert.equal(out.answer, null);
  assert.deepEqual(out.sources.map((s: any) => s.url), ["https://a.example/x?utm_source=z", "https://b.example/"]);
  assert.equal(out.sources[1].title, "page title");
  assert.equal(out.sources[1].snippet, "page desc");
  assert.equal(out.read, 2);
  assert.ok(!("text" in out.sources[0]), "page text is not returned");
});

test("createSearch: an answer with checked citations; every engine failing is a 502; empty query is a 400", async () => {
  const engines = [{ name: "e", search: async () => [{ title: "A", url: "https://a.example/", snippet: "s" }] }];
  const search = createSearch({ engines, crawl: async () => null, chat: async () => "Yes [1] [4]" });
  const out = await search.ask("q");
  assert.equal(out.answer, "Yes [1]");
  assert.deepEqual(out.cited, [1]);
  assert.equal(out.read, 0);
  await assert.rejects(search.ask("   "), (e: any) => e.status === 400);
  const broken = createSearch({ engines: [{ name: "x", search: async () => { throw new Error("no"); } }], crawl: async () => null });
  await assert.rejects(broken.ask("q"), (e: any) => e.status === 502);
  assert.equal(await search.handleMention("no mention here"), null);
});

test("search routes: sign-in, methods, JSON, mentions, not connected, and the per-person limit", async () => {
  const engines = [{ name: "e", search: async () => [{ title: "A", url: "https://a.example/", snippet: "s" }] }];
  const routes = createSearchRoutes({ search: createSearch({ engines, crawl: async () => null }), perMinute: 2 });
  const post = (body: unknown, type = "application/json") => new Request("http://h/api/search", { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
  assert.equal(await routes(new Request("http://h/other"), { user: "u" }), null);
  assert.equal((await routes(new Request("http://h/api/search"), {}))!.status, 401);
  assert.deepEqual(await (await routes(new Request("http://h/api/search"), { user: "u" }))!.json(), { connected: true, engines: ["e"], answers: false });
  assert.equal((await routes(new Request("http://h/api/search", { method: "PUT" }), { user: "u" }))!.status, 405);
  assert.equal((await routes(post({ query: "q" }, "text/plain"), { user: "u" }))!.status, 415);
  assert.equal((await routes(post({}), { user: "u" }))!.status, 400);
  assert.deepEqual(await (await routes(post({ text: "hello" }), { user: "u" }))!.json(), { mention: false });
  const hit = await routes(post({ text: "@search cats" }), { user: "u" });
  assert.equal(hit!.status, 200);
  assert.equal((await hit!.json()).mention, true);
  assert.equal((await routes(post({ query: "q" }), { user: "u" }))!.status, 200);
  assert.equal((await routes(post({ query: "q" }), { user: "u" }))!.status, 429);
  assert.equal((await routes(post({ query: "q" }), { user: "v" }))!.status, 200, "another person has their own budget");
  const off = createSearchRoutes({ search: null });
  assert.equal((await off(post({ query: "q" }), { user: "u" }))!.status, 503);
});

test("engines and the answer model from the environment", () => {
  assert.throws(() => enginesFromEnv({ SEARXNG_URL: "http://sx.example" }), /https/);
  assert.deepEqual(enginesFromEnv({ SEARXNG_URL: "http://localhost:8888", YANDEX_SEARCH_API_KEY: "k", YANDEX_FOLDER_ID: "f", BRAVE_SEARCH_API_KEY: "b" }).map((e: any) => e.name), ["searxng", "yandex", "brave"]);
  assert.deepEqual(enginesFromEnv({ YANDEX_SEARCH_API_KEY: "k" }), [], "Yandex needs a folder too");
  assert.equal(chatFromEnv({}), null);
  assert.equal(chatFromEnv({ AI_BASE_URL: "https://ai.example", SEARCH_ANSWERS: "off" }), null);
  assert.equal(typeof chatFromEnv({ AI_BASE_URL: "https://ai.example" }), "function");
});

test("the answer model's URL carries its key: https only, except on this machine", () => {
  assert.throws(() => chatFromEnv({ AI_BASE_URL: "http://ai.example/v1" }), /AI_BASE_URL must use https/);
  assert.throws(() => chatFromEnv({ OMNIROUTE_BASE_URL: "http://10.0.0.5:20128/v1" }), /OMNIROUTE_BASE_URL must use https/);
  assert.equal(typeof chatFromEnv({ OMNIROUTE_BASE_URL: "http://127.0.0.1:20128/v1" }), "function");
  assert.equal(typeof chatFromEnv({ OMNIROUTE_API_KEY: "k" }), "function", "defaults to local OmniRoute");
});
