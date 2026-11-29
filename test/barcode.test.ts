import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, isGtin } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

const MILK = "4600605027349"; // EAN-13, valid check digit
const base = { owner: "cid:ann", note: "Milk on the bottom shelf, aisle 3.", placeLabel: "Shop", placeClass: "retail" as const };

test("GTIN check digits: EAN-8, UPC-A, EAN-13 and GTIN-14", () => {
  for (const ok of ["96385074", "036000291452", MILK, "10614141000415"]) assert.ok(isGtin(ok), ok);
  for (const bad of ["4600605027348", "12345", "46006050273490", "abcdefghijklm", ""]) assert.ok(!isGtin(bad), bad);
});

test("a barcode on a price or availability checklist is checked and kept as digits", () => {
  const s = new HrvstBackend();
  const c = s.capture({ ...base, category: "price", facts: { item: "Milk 1 l", barcode: "4 600605 027349", price: 89, currency: "RUB" } });
  assert.equal(c.facts!.barcode, MILK, "spaces are dropped, not filtered as a card or phone");
  assert.throws(() => s.capture({ ...base, category: "price", facts: { barcode: "4600605027348" } }), /valid check digit/);
  assert.throws(() => s.capture({ ...base, category: "queue", facts: { barcode: MILK } }), /not on the queue checklist/);
  assert.equal(s.capture({ ...base, category: "availability", facts: { barcode: Number(MILK), inStock: false } }).facts!.barcode, MILK);
});

test("buyers find packets about one product by its barcode", () => {
  const s = new HrvstBackend();
  const a = s.refine(s.capture({ ...base, category: "price", facts: { barcode: MILK, price: 89 } }).id, false, "cid:ann").packet!;
  const b = s.refine(s.capture({ ...base, note: "Bread is out today, shelf empty.", category: "availability", facts: { barcode: "96385074", inStock: false } }).id, false, "cid:ann").packet!;
  s.decide(a.id, "list", 40, "cid:ann");
  s.decide(b.id, "list", 40, "cid:ann");
  assert.deepEqual(s.market({ barcode: MILK }).map((l) => l.id), [a.id]);
  assert.deepEqual(s.market({ fact: "barcode" }).map((l) => l.id).sort(), [a.id, b.id].sort());
});

test("GET /v1/market?barcode= checks the code", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/market`;
  const get = (q: string) => fetch(`${root}?${q}`, { headers: { authorization: "Bearer svc" } });
  try {
    assert.equal((await get(`barcode=${MILK}`)).status, 200);
    assert.equal((await get("barcode=4600605027348")).status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
