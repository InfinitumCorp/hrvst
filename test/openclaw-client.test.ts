import assert from "node:assert/strict";
import test from "node:test";
import { createOpenClaw, createOpenClawRoutes, openClawFromEnv, openClawRoutesFromEnv, parseOpenClawMention } from "../src/openclaw/openclaw.mjs";

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const claw = (fetch: any, extra: Record<string, unknown> = {}) => createOpenClaw({ url: "https://gw.example/", token: "t", fetch, ...extra });

test("gateway settings are checked: https only (http on localhost), no credentials in the URL, a real agent name, a token", () => {
  assert.throws(() => createOpenClaw({ url: "http://gw.example", token: "t" }), /https/);
  assert.throws(() => createOpenClaw({ url: "https://u:p@gw.example", token: "t" }), /TOKEN/);
  assert.throws(() => createOpenClaw({ url: "not a url", token: "t" }), /valid URL/);
  assert.throws(() => createOpenClaw({ url: "https://gw.example", token: "t", agent: "rm -rf" }), /agent name/);
  assert.throws(() => createOpenClaw({ url: "https://gw.example", token: "" }), /TOKEN/);
  assert.equal(createOpenClaw({ url: "http://localhost:18789", token: "t", agent: "agent:scalvs" }).agent, "agent:scalvs");
  assert.equal(openClawFromEnv({}), null);
});

test("each gateway answer maps to a status a product can show", async () => {
  const cases: Array<[number, number, RegExp]> = [
    [401, 502, /refused/],
    [403, 502, /refused/],
    [404, 502, /chatCompletions/],
    [429, 429, /busy/],
    [500, 502, /500/],
  ];
  for (const [upstream, status, message] of cases) {
    await assert.rejects(claw(async () => json({}, upstream)).ask("x"), (e: any) => e.status === status && message.test(e.message), `upstream ${upstream}`);
  }
  await assert.rejects(claw(async () => { throw new TypeError("fetch failed"); }).ask("x"), (e: any) => e.status === 502);
  await assert.rejects(claw(async () => json({ choices: [{ message: { content: "  " } }] })).ask("x"), (e: any) => e.status === 502 && /empty/.test(e.message));
});

test("the task, context and person go to the gateway; array content is joined", async () => {
  let sent: any = null;
  const c = claw(async (url: any, init?: RequestInit) => {
    sent = { url: String(url), auth: (init?.headers as Record<string, string>).authorization, body: JSON.parse(String(init?.body)) };
    return json({ choices: [{ message: { content: [{ text: "Hel" }, { text: "lo" }, { nope: 1 }] } }] });
  });
  assert.equal(await c.ask("do it", { user: "hrvst:ann", context: "ctx" }), "Hello");
  assert.equal(sent.url, "https://gw.example/v1/chat/completions");
  assert.equal(sent.auth, "Bearer t");
  assert.equal(sent.body.user, "hrvst:ann");
  assert.equal(sent.body.model, "openclaw");
  assert.deepEqual(sent.body.messages.map((m: any) => m.role), ["system", "user"]);
});

test("a reply that sends headers and then stalls is a 504 at the deadline, even if fetch ignores the signal", async () => {
  const stalled = () => new Response(new ReadableStream({ start(ctl) { ctl.enqueue(new TextEncoder().encode('{"choices":')); } }), { status: 200 });
  const started = Date.now();
  await assert.rejects(claw(async () => stalled(), { timeoutMs: 150 }).ask("x"), (e: any) => e.status === 504);
  assert.ok(Date.now() - started < 2_000);
});

test("mentions: @scalvs and @scalus anywhere, not inside emails or longer handles", () => {
  assert.deepEqual(parseOpenClawMention("please @scalvs: book a table"), { task: "please book a table" });
  assert.deepEqual(parseOpenClawMention("@Scalus"), { task: "" });
  assert.equal(parseOpenClawMention("me@scalvs.app"), null);
  assert.equal(parseOpenClawMention("@scalvsbot hi"), null);
  assert.equal(parseOpenClawMention(42 as unknown as string), null);
});

test("routes: sign-in, status, methods, JSON, bare mention, off, per-person session, gateway errors", async () => {
  let user = "";
  const c = claw(async (_u: any, init?: RequestInit) => { user = JSON.parse(String(init?.body)).user; return json({ choices: [{ message: { content: "done" } }] }); });
  const routes = createOpenClawRoutes({ openclaw: c, product: "hrvst" });
  const post = (body: unknown, type = "application/json") => new Request("http://h/api/openclaw", { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
  assert.equal(await routes(new Request("http://h/elsewhere"), { user: "ann" }), null);
  assert.equal((await routes(new Request("http://h/api/openclaw"), {}))!.status, 401);
  assert.deepEqual(await (await routes(new Request("http://h/api/openclaw"), { user: "ann" }))!.json(), { connected: true, agent: "openclaw" });
  assert.equal((await routes(new Request("http://h/api/openclaw", { method: "DELETE" }), { user: "ann" }))!.status, 405);
  assert.equal((await routes(post({ text: "x" }, "text/plain"), { user: "ann" }))!.status, 415);
  assert.equal((await routes(post({ text: 5 }), { user: "ann" }))!.status, 400);
  assert.deepEqual(await (await routes(post({ text: "no mention" }), { user: "ann" }))!.json(), { mention: false });
  assert.equal((await routes(post({ text: "@scalvs" }), { user: "ann" }))!.status, 400);
  assert.deepEqual(await (await routes(post({ text: "@scalvs go" }), { user: "ann" }))!.json(), { mention: true, text: "done", agent: "openclaw" });
  assert.equal(user, "hrvst:ann");

  const busy = createOpenClawRoutes({ openclaw: claw(async () => json({}, 429)) });
  assert.equal((await busy(post({ text: "@scalvs go" }), { user: "ann" }))!.status, 429);
  const off = createOpenClawRoutes({});
  assert.equal((await off(post({ text: "@scalvs go" }), { user: "ann" }))!.status, 503);
  const broken = createOpenClawRoutes({ openclaw: () => { throw new Error("bad settings"); } });
  assert.equal((await broken(new Request("http://h/api/openclaw"), { user: "ann" }))!.status, 503);
});

test("bad gateway settings in the environment turn @scalvs off instead of taking the product down", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const routes = openClawRoutesFromEnv({ OPENCLAW_GATEWAY_URL: "http://gw.example", OPENCLAW_GATEWAY_TOKEN: "t" });
    assert.deepEqual(await (await routes(new Request("http://h/api/openclaw"), { user: "ann" }))!.json(), { connected: false, agent: null });
  } finally {
    console.warn = warn;
  }
});
