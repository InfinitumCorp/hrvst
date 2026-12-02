import assert from "node:assert/strict";
import test from "node:test";
import { createCrawler, parseRobots, robotsAllows, robotsPath, robotsPatternMatches, escapeRobotsPattern } from "../src/search/search.mjs";

const PAGE = () => new Response("<title>ok</title><p>hello</p>", { status: 200, headers: { "content-type": "text/html" } });

/** A crawler whose robots.txt answer is `robots()`; counts how often robots.txt was asked. */
function crawler(robots: () => Response | Promise<Response>, clock?: () => number) {
  const asked = { robots: 0, pages: 0 };
  const crawl = createCrawler({
    timeoutMs: 1_000,
    clock,
    fetch: async (url: string | URL | Request) => {
      if (String(url).endsWith("/robots.txt")) {
        asked.robots++;
        return robots();
      }
      asked.pages++;
      return PAGE();
    },
  });
  return { crawl, asked };
}

const URL1 = "https://93.184.216.34/page";

test("robots.txt answering 5xx or 429 keeps the site off limits (RFC 9309: assume complete disallow)", async () => {
  for (const status of [500, 503, 429]) {
    const { crawl, asked } = crawler(() => new Response("down", { status }));
    assert.equal(await crawl(URL1), null, `status ${status}`);
    assert.equal(asked.pages, 0, `no page fetched after ${status}`);
  }
});

test("an unreachable robots.txt keeps the site off limits", async () => {
  const { crawl, asked } = crawler(() => { throw new TypeError("fetch failed"); });
  assert.equal(await crawl(URL1), null);
  assert.equal(asked.pages, 0);
});

test("a missing robots.txt (404) allows everything", async () => {
  const { crawl } = crawler(() => new Response("nope", { status: 404 }));
  assert.equal((await crawl(URL1))?.title, "ok");
});

test("a failed robots.txt is asked again after 10 minutes; good rules are kept for 24 hours", async () => {
  let now = 1_000_000;
  let down = true;
  const { crawl, asked } = crawler(() => (down ? new Response("", { status: 503 }) : new Response("User-agent: *\nDisallow: /private", { status: 200, headers: { "content-type": "text/plain" } })), () => now);
  assert.equal(await crawl(URL1), null);
  down = false;
  now += 5 * 60_000;
  assert.equal(await crawl(URL1), null, "still within the retry window");
  assert.equal(asked.robots, 1);
  now += 6 * 60_000;
  assert.equal((await crawl(URL1))?.title, "ok");
  assert.equal(asked.robots, 2);
  assert.equal(await crawl("https://93.184.216.34/private/x"), null);
  now += 23 * 60 * 60_000;
  await crawl(URL1);
  assert.equal(asked.robots, 2, "kept within 24 hours");
  now += 2 * 60 * 60_000;
  await crawl(URL1);
  assert.equal(asked.robots, 3, "read again after 24 hours");
});

test("a cancelled search does not leave the site marked off limits", async () => {
  const { crawl, asked } = crawler(() => new Promise<Response>(() => {}));
  const stop = new AbortController();
  const pending = crawl(URL1, { signal: stop.signal });
  setTimeout(() => stop.abort(), 20);
  assert.equal(await pending, null);
  assert.equal(asked.robots, 1);
});

test("parseRobots: our own group wins over *, groups merge, comments and BOM are ignored", () => {
  const txt = "﻿User-agent: *\nDisallow: /\n\nUser-agent: InfinitumSearch\nUser-agent: other\nDisallow: /a # comment\nAllow: /a/ok\n\nUser-agent: infinitumsearch\nDisallow: /b\n";
  const rules = parseRobots(txt);
  assert.equal(rules.group, "specific");
  assert.deepEqual(rules.disallow, ["/a", "/b"]);
  assert.equal(robotsAllows(rules, "/"), true);
  assert.equal(robotsAllows(rules, "/a/x"), false);
  assert.equal(robotsAllows(rules, "/a/ok/1"), true, "longer allow wins");
  assert.equal(robotsAllows(rules, "/b"), false);
});

test("parseRobots: only * groups apply when we are not named; none at all allows everything", () => {
  const rules = parseRobots("User-agent: Googlebot\nDisallow: /g\n\nUser-agent: *\nDisallow: /tmp/\n");
  assert.equal(rules.group, "global");
  assert.equal(robotsAllows(rules, "/g"), true);
  assert.equal(robotsAllows(rules, "/tmp/x"), false);
  const none = parseRobots("Sitemap: https://x/sitemap.xml\n");
  assert.equal(none.group, "none");
  assert.equal(robotsAllows(none, "/anything"), true);
});

test("robots patterns: wildcards, end anchors, ties go to Allow, /robots.txt always allowed", () => {
  assert.equal(robotsPatternMatches("/fish.php?x", "/*.php"), true);
  assert.equal(robotsPatternMatches("/fish.php?x", "/*.php$"), false);
  assert.equal(robotsPatternMatches("/fish.php", "/*.php$"), true);
  assert.equal(robotsAllows({ allow: ["/p"], disallow: ["/p"] }, "/p"), true);
  assert.equal(robotsAllows({ allow: [], disallow: ["/"] }, "/robots.txt"), true);
  const idx = parseRobots("User-agent: *\nDisallow: /dir/\nAllow: /dir/index.html\n");
  assert.equal(robotsAllows(idx, "/dir/"), true, "index.html also allows the folder");
  assert.equal(robotsAllows(idx, "/dir/other"), false);
});

test("robots helpers: non-ASCII is %-encoded, %xx upper-cased; paths keep the query, drop the fragment", () => {
  assert.equal(escapeRobotsPattern("/путь%2f"), "/%D0%BF%D1%83%D1%82%D1%8C%2F");
  assert.equal(robotsPath("https://a.example/x/y?q=1#frag"), "/x/y?q=1");
  assert.equal(robotsPath("https://a.example"), "/");
  assert.equal(robotsPath("//a.example/z"), "/z");
});

/** The previous position-set matcher, kept as the reference the faster one must agree with. */
function referenceMatches(path: string, pattern: string): boolean {
  let pos = [0];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "$" && i === pattern.length - 1) return pos[pos.length - 1] === path.length;
    if (ch === "*") {
      const from = pos[0]!;
      pos = [];
      for (let p = from; p <= path.length; p++) pos.push(p);
    } else {
      const next: number[] = [];
      for (const p of pos) if (p < path.length && path[p] === ch) next.push(p + 1);
      if (!next.length) return false;
      pos = next;
    }
  }
  return true;
}

test("robots patterns: the segment matcher agrees with the reference on 50,000 random cases", () => {
  let x = 99;
  const r = (n: number) => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0), (x >>> 8) % n);
  const alphabet = "/ab*$";
  for (let i = 0; i < 50_000; i++) {
    const pattern = Array.from({ length: r(8) }, () => alphabet[r(alphabet.length)]).join("");
    const path = Array.from({ length: r(9) }, () => "/ab$"[r(4)]).join("");
    assert.equal(robotsPatternMatches(path, pattern), referenceMatches(path, pattern), `path ${JSON.stringify(path)} pattern ${JSON.stringify(pattern)}`);
  }
});

test("a hostile robots.txt full of *a*a*a patterns is checked quickly", () => {
  const rule = "/" + "*a".repeat(200) + "b";
  const rules = parseRobots("User-agent: *\n" + `Disallow: ${rule}\n`.repeat(480));
  const started = performance.now();
  assert.equal(robotsAllows(rules, "/" + "a".repeat(2000)), true);
  assert.ok(performance.now() - started < 500, `took ${(performance.now() - started).toFixed(0)} ms`);
});
