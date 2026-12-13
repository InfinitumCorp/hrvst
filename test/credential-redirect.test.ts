import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRevenueClient, RevenueError } from "../src/billing.ts";
import { CidUnavailableError, createCidVerifier } from "../src/cid.ts";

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
