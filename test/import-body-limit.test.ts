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
