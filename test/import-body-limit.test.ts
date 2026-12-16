import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";

// The web app takes an import file of up to 190,000 characters. A Cyrillic letter is two bytes in UTF-8,
// so the import route must allow more bytes than the other JSON routes do.

test("over HTTP: a Russian import within the app's character limit is accepted, and an oversized body is not", async () => {
  const server = createHrvstServer("svc");
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${base}/v1/captures/import`, {
      method: "POST",
      headers: { authorization: "Bearer svc", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const word = "мусор ";
    const csv = "note\n" + Array.from({ length: 100 }, (_, n) => `${n} ${word.repeat(300)}`).join("\n");
    assert.ok(csv.length < 190_000, "within the app's limit");
    assert.ok(Buffer.byteLength(csv) > 200_000, "beyond the general body limit");
    const res = await post({ owner: "anna", csv });
    assert.equal(res.status, 201);
    const out = (await res.json()) as { imported: number; errors: unknown[] };
    assert.deepEqual([out.imported, out.errors], [100, []]);

    const huge = await post({ owner: "anna", csv: "note\n" + "я".repeat(400_000) });
    assert.equal(huge.status, 413);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("over HTTP: a trailing or doubled comma in a tag list is not counted as a tag", async () => {
  const server = createHrvstServer("svc");
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer svc", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const csv = 'note,tags\nfive tags,"a,b,,c,d,e,"\nsemicolons,a;b;c;d;e;\nsix tags,"a,b,c,d,e,f"';
    const res = await post("/v1/captures/import", { owner: "anna", csv });
    assert.equal(res.status, 201);
    const out = (await res.json()) as { imported: number; errors: { error: string }[] };
    assert.equal(out.imported, 2);
    assert.deepEqual(out.errors.map((e) => e.error), ["at most 5 tags"]);

    const one = await post("/v1/captures", { owner: "anna", note: "single", placeLabel: "yard", placeClass: "street", mediaKind: "note", tags: "a, b, c, d, e, " });
    assert.equal(one.status, 201);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// Excel capitalises the first letter of a cell, and people write "Private residence" with a space.
test("over HTTP: an import reads placeClass and category whatever their case", async () => {
  const server = createHrvstServer("svc");
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${base}/v1/captures/import`, {
      method: "POST",
      headers: { authorization: "Bearer svc", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const csv = "note,placeClass,category\nbroken step,Street,Hazard\nnew price,Public Building,PRICE\nquiet yard,private-residence,\nodd one,Moon,Hazard";
    const res = await post({ owner: "anna", csv, refine: true });
    assert.equal(res.status, 201);
    const out = (await res.json()) as { imported: number; excluded: number; errors: { row: number; error: string }[] };
    // The private residence is still treated as one: it stays out of the packets.
    assert.deepEqual([out.imported, out.excluded, out.errors], [3, 1, [{ row: 4, error: "invalid placeClass" }]]);

    const rows = await post({ owner: "boris", rows: [{ note: "blank values", placeClass: " ", category: " " }] });
    const got = (await rows.json()) as { imported: number; errors: unknown[] };
    assert.deepEqual([got.imported, got.errors], [1, []]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// A body refused half-way must still be read to its end, or the connection stays open and close() never returns.
for (const path of ["/v1/captures", "/v1/conjure/predict"]) {
  test(`over HTTP: the server closes after refusing an oversized body on ${path}`, async () => {
    const server = createHrvstServer("svc");
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { authorization: "Bearer svc", "content-type": "application/json" },
        body: "x".repeat(2_000_000),
      });
      assert.equal(res.status, 413);
      await res.arrayBuffer();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
}
