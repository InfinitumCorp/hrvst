import assert from "node:assert/strict";
import test from "node:test";
import { HrvstBackend } from "../src/domain.ts";

const DAY = 24 * 60 * 60 * 1000;

test("a repeating mission posted late still lapses before the next round: one reward held at a time", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const t0 = Date.now();
  const { recurrence } = s.postRecurring({ buyer: "cid:buyer", title: "Queue", brief: "", rewardCredits: 10, placeClass: "retail" }, 7, 4, t0);
  s.sweep(t0 + 10 * DAY);
  // Posted three days late: the next round is a full gap from then, and this one keeps its whole week.
  s.sweep(t0 + 14 * DAY + 60_000);
  assert.equal(recurrence.missionIds.length, 2);
  assert.equal(s.missions.get(recurrence.missionIds[1]!)!.status, "open");
  s.sweep(t0 + 17 * DAY + 60_000);
  const rounds = recurrence.missionIds.map((id) => s.missions.get(id)!);
  assert.equal(rounds.length, 3);
  assert.deepEqual(rounds.map((m) => m.status), ["cancelled", "cancelled", "open"]);
  assert.equal(s.balance("escrow"), 10);
  assert.equal(s.verifyLedger().ok, true);
});

function queue(s: HrvstBackend, owner: string, facts: Record<string, number>, tags: string[] = []) {
  const cap = s.capture({ owner, note: "Queue at the tills this morning.", placeLabel: "Tills", placeClass: "retail", category: "queue", facts, tags });
  const p = s.refine(cap.id, false, owner).packet!;
  s.decide(p.id, "list", 40, owner);
  return p;
}

test("a summary field answered by fewer than 3 people shows only its count", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  for (const w of [3, 4, 5, 6, 47]) queue(s, "cid:alice", { waitMinutes: w, people: 2 });
  queue(s, "cid:bob", { people: 3 });
  queue(s, "cid:carol", { people: 4 });
  const { summary } = s.buySummary({ category: "queue" }, "cid:buyer");
  assert.deepEqual(summary.fields.find((f) => f.key === "waitMinutes"), { key: "waitMinutes", kind: "number", answered: 5 });
  const people = summary.fields.find((f) => f.key === "people")!;
  assert.equal(people.answered, 7);
  assert.equal(typeof people.median, "number");
});

test("a lone outlier never shows as the min or max", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  [2, 3, 3, 4].forEach((n, i) => queue(s, `cid:p${i}`, { people: n }));
  queue(s, "cid:dave", { people: 180 });
  const people = s.buySummary({ category: "queue" }, "cid:buyer").summary.fields.find((f) => f.key === "people")!;
  assert.equal(people.max, 4);
  assert.equal(people.min, 3);
});

test("two summaries whose packets differ by fewer than 5 cannot both be bought", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 10_000, "top up");
  for (let i = 0; i < 6; i++) queue(s, `cid:c${i}`, { people: 2 + i }, ["common"]);
  queue(s, "cid:target", { people: 7 }, ["target"]);
  s.buySummary({ category: "queue" }, "cid:buyer");
  assert.throws(() => s.buySummary({ category: "queue", tag: "common" }, "cid:buyer"), (e: Error & { status?: number }) => e.status === 409 && /differs from one you bought recently by only 1/.test(e.message));
  // The same pool again tells them nothing new and is allowed; so is one that differs by 5 or more.
  assert.ok(s.buySummary({ category: "queue" }, "cid:buyer"));
  for (let i = 0; i < 5; i++) queue(s, `cid:n${i}`, { people: 3 }, ["fresh"]);
  assert.ok(s.buySummary({ category: "queue" }, "cid:buyer"));
  // Another buyer is not held back, and the records survive a restart and age out.
  s.credit("cid:other", 1000, "top up");
  assert.ok(s.buySummary({ category: "queue", tag: "common" }, "cid:other"));
  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(back.summarySales.length, 4);
  assert.equal(back.pruneCohortSales(Date.now() + 31 * DAY), 4);
  assert.equal(s.verifyLedger().ok, true);
});

test("asking for a follow-up is answered when the owner follows up a later packet in the history", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  const cap = s.capture({ owner: "cid:a", note: "Lifted slab on the cycle lane.", placeLabel: "Cycle lane", placeClass: "street", category: "hazard" });
  const root = s.refine(cap.id).packet!;
  s.decide(root.id, "list", 20);
  const b = s.refine(s.followUp(root.id, { note: "Still lifted.", status: "same" }, "cid:a").id).packet!;
  s.decide(b.id, "keep");
  const grant = s.license(root.id, "cid:buyer");
  s.askFollowUp(grant.id, "cid:buyer");
  const c = s.refine(s.followUp(b.id, { note: "Fixed now.", status: "fixed" }, "cid:a").id).packet!;
  s.decide(c.id, "list", 20);
  assert.ok(s.snapshotFor("cid:buyer").activity.some((x) => x.kind === "follow_up_listed"));
  assert.equal(s.grants.find((g) => g.id === grant.id)!.followUpAskedAt, undefined);
});

test("summary min and max stay in order around the median when one person gave many answers", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  for (const n of [1, 2, 3, 4, 5]) queue(s, "cid:a", { people: n });
  queue(s, "cid:b", { people: 100 });
  queue(s, "cid:c", { people: 100 });
  const f = s.buySummary({ category: "queue" }, "cid:buyer").summary.fields.find((x) => x.key === "people")!;
  assert.ok(f.min! <= f.median! && f.median! <= f.max!, JSON.stringify(f));
});

test("padding with packets that do not answer a field does not let two summaries be subtracted", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 10_000, "top up");
  for (let i = 0; i < 6; i++) queue(s, `cid:c${i}`, { people: 2 + i, waitMinutes: 3 + i }, ["base"]);
  s.buySummary({ category: "queue", tag: "base" }, "cid:buyer");
  for (let i = 0; i < 4; i++) queue(s, `cid:pad${i}`, { people: 3 });
  queue(s, "cid:target", { people: 4, waitMinutes: 40 });
  assert.throws(() => s.buySummary({ category: "queue" }, "cid:buyer"), /differs from one you bought recently by only 1/);
});

test("erasing an account drops the sale records that name it", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 1000, "top up");
  for (let i = 0; i < 5; i++) queue(s, `cid:c${i}`, { people: 2 + i });
  s.buySummary({ category: "queue" }, "cid:buyer");
  s.eraseAccount("cid:buyer");
  assert.equal(s.summarySales.length, 0);
});

test("usage: a refused batch makes no collection record, and first/last are by time", async () => {
  const { UsageLedger } = await import("../src/usage.ts");
  const u = new UsageLedger();
  assert.throws(() => u.record("cid:u", "zzz", "nope"), /must be a list/);
  assert.equal(u.hasConsent("cid:u", "zzz"), false);
  const now = Date.parse("2026-12-02T10:00:00Z");
  u.record("cid:u", "notes", [{ name: "note.save" }], now);
  u.record("cid:u", "notes", [{ name: "note.save", at: "2026-11-29T10:00:00Z" }], now);
  const app = u.overview("cid:u").apps.find((a) => a.app === "notes")!;
  assert.ok(app.firstAt! < app.lastAt!, JSON.stringify(app));
});

test("return URLs: an empty one uses the default; origins are compared as origins; orgName is checked", async () => {
  const { checkReturnUrl, orgNameOf } = await import("../src/server.ts");
  assert.equal(checkReturnUrl("https://ru.hrvst.app/x", { HRVST_RETURN_ORIGINS: "https://RU.hrvst.app:443/" }), "https://ru.hrvst.app/x");
  assert.equal(orgNameOf(undefined), undefined);
  assert.equal(orgNameOf("  Acme  "), "Acme");
  assert.throws(() => orgNameOf({ evil: 1 }), /orgName/);
  assert.throws(() => orgNameOf("x".repeat(121)), /orgName/);
});
