import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";
import { catalogEntry, catalog } from "../src/harvest-catalog.ts";

test("catalogEntry returns one schema by bare name or versioned name, and null when unknown", () => {
  const one = catalogEntry("search.submit");
  assert.ok(one);
  assert.equal(one.name, "search.submit");
  assert.equal(one.version, 1);
  assert.deepEqual(catalogEntry("search.submit:v1"), one);
  assert.equal(catalogEntry("search.submit:v9"), null, "an unknown version is not served");
  assert.equal(catalogEntry("sheet.edit"), null, "a product's own event has no catalog schema");
  assert.ok(catalog().length >= 1);
});

test("over HTTP: GET /v1/usage/catalog?event= returns one schema, 404 for an unknown event", async () => {
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = token.startsWith("t-") ? `cid:${token.slice(2)}` : "";
    return new Response(JSON.stringify(cid ? { cid, username: cid } : {}), { status: cid ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string) => fetch(`${base}${path}`, { headers: { authorization: "Bearer t-someone" } });
  try {
    const ok = await get("/v1/usage/catalog?event=search.submit");
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.event.name, "search.submit");
    assert.ok(body.event.props.query, "the schema lists its props");
    assert.equal((await get("/v1/usage/catalog?event=search.submit:v9")).status, 404);
    assert.equal((await get("/v1/usage/catalog")).status, 200, "the full catalog is still served without ?event=");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
