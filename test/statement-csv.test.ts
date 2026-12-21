import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { getBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { statementCsv } from "../src/export-csv.ts";
import type { CreditEntry } from "../src/types.ts";

const line = (at: string, delta: number, reason: string, ref?: string): CreditEntry => ({ id: at, account: "cid:ann", delta, reason, at, ...(ref ? { ref } : {}) });

test("a statement carries a running balance, and a date range keeps the earlier balance", () => {
  const entries = [
    line("2026-01-05T10:00:00.000Z", 100, "top up: =1+1", "pay-1"),
    line("2026-02-01T00:00:00.000Z", -40, "license pkt_1"),
    line("2026-02-28T23:59:59.999Z", 17, "license pkt_2"),
    line("2026-03-01T00:00:00.000Z", -7, "escrow mis_1"),
  ];
  assert.deepEqual(statementCsv(entries).trim().split("\r\n"), [
    "at,credits,balance,reason,paymentRef",
    "2026-01-05T10:00:00.000Z,100,100,top up: =1+1,pay-1",
    "2026-02-01T00:00:00.000Z,-40,60,license pkt_1,",
    "2026-02-28T23:59:59.999Z,17,77,license pkt_2,",
    "2026-03-01T00:00:00.000Z,-7,70,escrow mis_1,",
  ]);
  const february = statementCsv(entries, { from: Date.parse("2026-02-01T00:00:00.000Z"), to: Date.parse("2026-02-28T23:59:59.999Z") });
  assert.deepEqual(february.trim().split("\r\n").slice(1).map((l) => l.split(",").slice(1, 3)), [["-40", "60"], ["17", "77"]]);
});

test("GET /v1/me/statement.csv gives a person only their own lines", async () => {
  const store = getBackend();
  store.topUp("cid:stmt-ann", 50, "card payment");
  store.topUp("cid:stmt-bob", 999, "card payment");
  const server = createHrvstServer("svc", async (t) => (t === "ann" ? { cid: "cid:stmt-ann" } : null));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/me/statement.csv`;
  const get = (query: string, token = "ann") => fetch(root + query, { headers: { authorization: `Bearer ${token}` } });
  try {
    const res = await get("");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /^text\/csv/);
    assert.match(res.headers.get("content-disposition")!, /hrvst-statement\.csv/);
    const rows = (await res.text()).trim().split("\r\n");
    assert.equal(rows.length, 2);
    assert.match(rows[1]!, /,50,50,top up: card payment,$/);
    assert.equal((await get("?owner=cid:stmt-bob")).status, 403);
    assert.match(await (await get("?owner=cid:stmt-bob", "svc")).text(), /,999,999,/);
    assert.equal((await get("", "svc")).status, 400, "a service must name the owner");
    assert.equal((await (await get("?to=2000-01-01")).text()).trim().split("\r\n").length, 1);
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    assert.equal((await (await get(`?from=${today}&to=${today}`)).text()).trim().split("\r\n").length, 2, "`to` covers the whole named day");
    assert.equal((await (await get(`?from=${tomorrow}`)).text()).trim().split("\r\n").length, 1);
    for (const bad of ["?from=yesterday", "?from=2026-02-31", "?to=2026-13-01"]) assert.equal((await get(bad)).status, 400, bad);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("statementCsv: without a range every line is listed, even one whose time cannot be parsed", () => {
  const entries = [
    { id: "1", account: "a", delta: 10, reason: "x", at: "2026-01-01T00:00:00.000Z" },
    { id: "2", account: "a", delta: 5, reason: "y", at: "not a date" },
  ] as CreditEntry[];
  assert.equal(statementCsv(entries).trim().split("\r\n").length, 3);
  assert.equal(statementCsv(entries, { from: 0 }).trim().split("\r\n").length, 2, "a range still needs a valid time");
});

test("statementCsv: bounds are inclusive, a one-sided range works, and the balance counts lines before `from`", () => {
  const entries = [
    line("2026-01-01T00:00:00.000Z", 10, "a"),
    line("2026-01-02T00:00:00.000Z", 5, "b"),
    line("2026-01-03T00:00:00.000Z", -3, "c"),
  ];
  const rows = (opts: { from?: number; to?: number }) => statementCsv(entries, opts).trim().split("\r\n").slice(1).map((l) => l.split(",")[2]);
  assert.deepEqual(rows({ from: Date.parse("2026-01-02T00:00:00.000Z") }), ["15", "12"]);
  assert.deepEqual(rows({ to: Date.parse("2026-01-02T00:00:00.000Z") }), ["10", "15"]);
  assert.deepEqual(rows({ from: Date.parse("2026-01-02T00:00:00.000Z"), to: Date.parse("2026-01-02T00:00:00.000Z") }), ["15"]);
});

test("statementCsv: a reason or payment ref that starts like a formula is defused, negative credits stay numeric", () => {
  const out = statementCsv([line("2026-01-01T00:00:00.000Z", -3, "=HYPERLINK(\"x\")", "+123")]);
  assert.equal(out.split("\r\n")[1], `2026-01-01T00:00:00.000Z,-3,-3,"'=HYPERLINK(""x"")",'+123`);
});

test("statementCsv: an inverted range (from after to) lists no lines but still writes the header", () => {
  const entries = [line("2026-01-05T10:00:00.000Z", 100, "top up"), line("2026-02-01T00:00:00.000Z", -40, "license pkt_1")];
  const out = statementCsv(entries, { from: Date.parse("2026-03-01T00:00:00.000Z"), to: Date.parse("2026-01-01T00:00:00.000Z") });
  assert.equal(out, "at,credits,balance,reason,paymentRef\r\n");
});

test("statementCsv: a non-finite delta does not poison the running balance", () => {
  const entries = [line("2026-01-01T00:00:00.000Z", 100, "top up"), line("2026-01-02T00:00:00.000Z", NaN, "corrupt"), line("2026-01-03T00:00:00.000Z", -40, "license")];
  const rows = statementCsv(entries).trim().split("\r\n");
  assert.equal(rows[3].split(",")[2], "60");
});

test("statementCsv: a NaN bound is treated as unbounded rather than hiding every line", () => {
  const entries = [line("2026-01-01T00:00:00.000Z", 100, "top up"), line("2026-02-01T00:00:00.000Z", -40, "license")];
  assert.equal(statementCsv(entries, { from: NaN, to: NaN }), statementCsv(entries));
  const onlyTo = statementCsv(entries, { from: NaN, to: Date.parse("2026-01-15T00:00:00.000Z") }).trim().split("\r\n");
  assert.equal(onlyTo.length, 2);
});

test("statementCsv: an infinite delta is still listed but leaves the running balance unchanged", () => {
  const entries = [line("2026-01-01T00:00:00.000Z", 100, "top up"), line("2026-01-02T00:00:00.000Z", Infinity, "corrupt")];
  const rows = statementCsv(entries).trim().split("\r\n");
  assert.equal(rows.length, 3);
  assert.equal(rows[2].split(",")[2], "100");
});

test("statementCsv: a line with an unparseable time is listed without a range but hidden by one, and still counts toward the balance", () => {
  const entries = [line("not-a-date", 100, "legacy"), line("2026-01-02T00:00:00.000Z", -40, "license")];
  assert.equal(statementCsv(entries).trim().split("\r\n").length, 3);
  const ranged = statementCsv(entries, { from: Date.parse("2026-01-01T00:00:00.000Z") }).trim().split("\r\n");
  assert.equal(ranged.length, 2);
  assert.equal(ranged[1].split(",")[2], "60");
});

test("statementCsv: an empty ledger gives just the header, and a line without a payment ref leaves that cell empty", () => {
  assert.equal(statementCsv([]), "at,credits,balance,reason,paymentRef\r\n");
  const out = statementCsv([line("2026-01-01T00:00:00.000Z", 5, "earned")]);
  assert.equal(out.split("\r\n")[1], "2026-01-01T00:00:00.000Z,5,5,earned,");
});

test("ledgerFor returns only that account's lines in the order they were posted", () => {
  const store = getBackend();
  store.topUp("cid:led-ann", 10, "first");
  store.topUp("cid:led-bob", 99, "other");
  store.topUp("cid:led-ann", 5, "second");
  const lines = store.ledgerFor("cid:led-ann");
  assert.deepEqual(lines.map((e) => e.delta), [10, 5]);
  assert.ok(lines.every((e) => e.account === "cid:led-ann"));
  assert.deepEqual(store.ledgerFor("cid:led-nobody"), []);
});

test("statementCsv: a reason or payment ref that starts like a formula is neutralised, and commas/quotes are quoted", () => {
  const out = statementCsv([line("2026-01-01T00:00:00.000Z", 5, '=HYPERLINK("x"), y', "@ref")]);
  assert.equal(out.split("\r\n")[1], `2026-01-01T00:00:00.000Z,5,5,"'=HYPERLINK(""x""), y",'@ref`);
});

test("statementCsv: a NaN bound means unbounded instead of emptying the statement", () => {
  const entries = [line("2026-01-01T00:00:00.000Z", 10, "a"), line("2026-01-02T00:00:00.000Z", 5, "b")];
  assert.equal(statementCsv(entries, { from: NaN, to: NaN }).trim().split("\r\n").length, 3);
  const onlyTo = statementCsv(entries, { from: NaN, to: Date.parse("2026-01-01T00:00:00.000Z") }).trim().split("\r\n");
  assert.equal(onlyTo.length, 2);
  assert.equal(onlyTo[1]!.split(",")[2], "10");
});
