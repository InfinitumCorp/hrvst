import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { ESCROW, HrvstBackend, openBackend, seed } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

test("the books balance through a sale and a held reward, and each kind of drift is named", () => {
  const s = new HrvstBackend();
  seed(s);
  s.topUp("cid:buyer", 500, "card");
  s.postMission({ buyer: "cid:buyer", title: "Queue length", brief: "How long is the queue?", rewardCredits: 30, placeClass: "retail" });
  const good = s.checkBooks();
  assert.deepEqual(good.problems, []);
  assert.equal(good.ok, true);
  assert.equal(good.escrow, good.held);
  assert.ok(good.held >= 30);

  s.balances.set("cid:buyer", s.balance("cid:buyer") + 1);
  assert.match(s.checkBooks().problems.join("\n"), /cid:buyer: balance 471, but its credit lines add up to 470/);
  s.balances.set("cid:buyer", s.balance("cid:buyer") - 1);

  s.credit(ESCROW, 5, "stray");
  assert.equal(s.checkBooks().ok, false);
  assert.match(s.checkBooks().problems.join("\n"), /^escrow holds/);
});

test("an edited data file is warned about on load, without naming the account", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-books-"));
  const file = join(dir, "data.json");
  const warn = console.warn;
  const said: string[] = [];
  console.warn = (m: string) => void (m.includes("books") && said.push(m));
  try {
    const s = openBackend(file);
    s.topUp("cid:secret-name", 10, "card");
    s.save();
    openBackend(file);
    assert.equal(said.length, 0);
    const data = JSON.parse(readFileSync(file, "utf8"));
    data.balances["cid:secret-name"] = 1_000_000;
    writeFileSync(file, JSON.stringify(data));
    openBackend(file);
    assert.equal(said.length, 1);
    assert.match(said[0]!, /books do not balance/);
    assert.ok(!said[0]!.includes("secret-name"));
  } finally {
    console.warn = warn;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /v1/books is for services only", async () => {
  const server = createHrvstServer("svc", async (t) => (t === "ann" ? { cid: "cid:ann" } : null));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/books`;
  try {
    assert.equal((await fetch(url, { headers: { authorization: "Bearer ann" } })).status, 403);
    const res = await fetch(url, { headers: { authorization: "Bearer svc" } });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { ok: boolean }).ok, true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
