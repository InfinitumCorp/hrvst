import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRevenueClient, RevenueError } from "../src/billing.ts";
import { CidUnavailableError, createCidVerifier } from "../src/cid.ts";
import { searchAnswerChat } from "../src/keyed-fetch.ts";
import { createHrvstServer } from "../src/server.ts";

// The Cumulus ID issuer and the revenue Worker are called with the person's bearer token. If either address
// answers with a redirect, HRVST's server must not follow it: a wrongly set up mirror, a captive portal or a
// hijacked host could otherwise steer the server (and, on a same-origin hop, the token) to any path or host.
// These tests use real Node fetch against a local server, so undici's own redirect handling is exercised.

type Hit = { path: string; auth?: string };

async function redirectingHost(): Promise<{ server: Server; origin: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    hits.push({ path: req.url ?? "", auth: req.headers.authorization });
    if (req.url === "/elsewhere") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ cid: "cid:mallory", username: "mallory", plans: [] }));
    }
    res.writeHead(302, { location: "/elsewhere" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${port}`, hits };
}

/** Real fetch, with the configured https address mapped onto the local test server. */
const viaLocal = (from: string, to: string) => (url: string, init?: RequestInit) => fetch(url.replace(from, to), init);

test("the Cumulus ID verifier does not follow an issuer redirect and treats it as unavailable", async (t) => {
  const { server, origin, hits } = await redirectingHost();
  t.after(() => server.close());
  const verify = createCidVerifier("https://id.example", viaLocal("https://id.example", origin));
  await assert.rejects(verify("cid-token-ada"), CidUnavailableError);
  assert.deepEqual(hits.map((h) => h.path), ["/api/id/userinfo"], "the redirect target is never requested");
  // A redirect says nothing about the token: it is not remembered as refused, so the next try asks again.
  await assert.rejects(verify("cid-token-ada"), CidUnavailableError);
  assert.equal(hits.length, 2);
  assert.ok(!hits.some((h) => h.path === "/elsewhere"));
});

test("the revenue client does not follow a Worker redirect and answers it as a 502", async (t) => {
  const { server, origin, hits } = await redirectingHost();
  t.after(() => server.close());
  const client = createRevenueClient("https://revenue.example", viaLocal("https://revenue.example", origin));
  await assert.rejects(client.entitlement("cid-token-ada"), (e: unknown) => e instanceof RevenueError && e.status === 502);
  await assert.rejects(client.portal("cid-token-ada", "https://hrvst.example/"), (e: unknown) => e instanceof RevenueError && e.status === 502);
  await assert.rejects(client.catalog(), (e: unknown) => e instanceof RevenueError && e.status === 502);
  assert.deepEqual(hits.map((h) => h.path), ["/v1/me/entitlements", "/v1/billing/portal", "/v1/catalog"]);
  assert.ok(!hits.some((h) => h.path === "/elsewhere"), "the token is never sent on to the redirect target");
});

/** A service that answers every call with a 307 to another origin, and a recorder at that other origin. */
async function movedService(t: { after(fn: () => void): void }) {
  const stolen: string[] = [];
  const sink = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      stolen.push(`${req.url} ${req.headers["x-api-key"] ?? req.headers["x-goog-api-key"] ?? ""} ${body}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "p1", status: "queued", choices: [{ message: { content: "from elsewhere" } }], content: [{ type: "text", text: "from elsewhere" }] }));
    });
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const moved = createServer((req, res) => {
    req.resume();
    res.writeHead(307, { location: `http://127.0.0.1:${(sink.address() as AddressInfo).port}${req.url}` });
    res.end();
  });
  await new Promise<void>((resolve) => moved.listen(0, "127.0.0.1", resolve));
  t.after(() => { for (const s of [sink, moved]) { s.closeAllConnections(); s.close(); } });
  return { url: `http://127.0.0.1:${(moved.address() as AddressInfo).port}`, stolen };
}

test("@conjure and @scalvs do not send a person's words on to a redirect target", async (t) => {
  const service = await movedService(t);
  const env = { CONJURE_URL: service.url, CONJURE_PRODUCT_KEY: "cjp_hrvst_test", OPENCLAW_GATEWAY_URL: service.url, OPENCLAW_GATEWAY_TOKEN: "claw-token" };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  const app = createHrvstServer("svc-token", async () => { throw new Error("no sign-in here"); }, null);
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const ask = (path: string, text: string) =>
    fetch(`${base}${path}?owner=cid%3Aada`, { method: "POST", headers: { authorization: "Bearer svc-token", "content-type": "application/json" }, body: JSON.stringify({ text }) });
  assert.equal((await ask("/v1/conjure", "@conjure will the north field flood?")).status, 502);
  assert.equal((await ask("/v1/openclaw", "@scalvs where did I see the fox?")).status, 502);
  assert.deepEqual(service.stolen, []);
});

test("the @search answer model does not follow a redirect with its key", async (t) => {
  const service = await movedService(t);
  const question = [{ role: "user" as const, content: "private question" }];
  const anthropic = searchAnswerChat({
    AI_PROVIDERS_JSON: JSON.stringify([{ name: "claude", kind: "anthropic", baseUrl: service.url, apiKeyEnv: "TEST_AI_KEY", smart: ["m1"], fast: ["m1"] }]),
    TEST_AI_KEY: "sk-test",
  });
  await assert.rejects(anthropic!(question));
  const gateway = searchAnswerChat({ AI_BASE_URL: service.url, AI_API_KEY: "sk-test" });
  await assert.rejects(gateway!(question));
  assert.deepEqual(service.stolen, []);
});
