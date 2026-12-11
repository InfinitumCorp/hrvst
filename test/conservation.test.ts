import assert from "node:assert/strict";
import test from "node:test";
import { HrvstBackend } from "../src/domain.ts";

/** Sum of every account's balance. Credits are only created by top-ups; every internal
 * payout is paired credits that sum to zero, so this total must never drift. */
function totalCredits(s: HrvstBackend): number {
  let sum = 0;
  for (const v of s.balances.values()) sum += v;
  return sum;
}

/** The ledger is the audit trail: its deltas must always sum to the live balances. */
function ledgerTotal(s: HrvstBackend): number {
  return s.ledger.reduce((a, e) => a + e.delta, 0);
}

function listed(s: HrvstBackend, owner: string, price: number) {
  const cap = s.capture({ owner, note: "Broken slat on the bench by the stop.", placeLabel: "Stop 3", placeClass: "street" });
  const p = s.refine(cap.id, false, owner).packet!;
  s.decide(p.id, "list", price, owner);
  return p;
}

function queue(s: HrvstBackend, owner: string, people: number) {
  const cap = s.capture({ owner, note: `Queue at the tills, ${people} waiting.`, placeLabel: "Tills", placeClass: "retail", category: "queue", facts: { people } });
  const p = s.refine(cap.id, false, owner).packet!;
  s.decide(p.id, "list", 40, owner);
  return p;
}

test("no credits are created or destroyed across every payout path", () => {
  const s = new HrvstBackend();
  const toppedUp = 2000;
  s.credit("cid:buyer", toppedUp, "top up");
  assert.equal(totalCredits(s), toppedUp);

  // License sale (2-party split: owner + platform).
  const p = listed(s, "cid:ann", 20);
  s.license(p.id, "cid:buyer");
  assert.equal(totalCredits(s), toppedUp, "license sale conserves credits");

  // Mission (escrow -> contributor + platform).
  const m = s.postMission({ buyer: "cid:buyer", title: "Ramps", brief: "", rewardCredits: 70, placeClass: "street" });
  assert.equal(totalCredits(s), toppedUp, "holding a reward in escrow conserves credits");
  const mp = listed(s, "cid:field", 20);
  s.claimMission(m.id, "cid:field");
  s.submitMission(m.id, mp.id);
  s.acceptMission(m.id);
  assert.equal(totalCredits(s), toppedUp, "accepting a mission conserves credits");

  // Summary (multi-party equal split with the remainder to the platform).
  queue(s, "cid:ann", 4);
  queue(s, "cid:ann", 6);
  queue(s, "cid:bob", 12);
  queue(s, "cid:bob", 8);
  queue(s, "cid:cat", 5);
  const { priceCredits } = s.buySummary({ category: "queue" }, "cid:buyer");
  assert.ok(priceCredits > 0);
  assert.equal(totalCredits(s), toppedUp, "buying a summary conserves credits");

  // A refunded mission (cancelled before claim) returns exactly what was held.
  const open = s.postMission({ buyer: "cid:buyer", title: "Shelf", brief: "", rewardCredits: 30, placeClass: "retail" });
  s.cancelMission(open.id, "cid:buyer");
  assert.equal(totalCredits(s), toppedUp, "cancelling an open mission conserves credits");

  // Erasing a person's data must not touch the money record.
  const before = totalCredits(s);
  s.eraseAccount("cid:ann");
  assert.equal(totalCredits(s), before, "erase leaves balances untouched");

  // The ledger always reconciles with the live balances.
  assert.equal(ledgerTotal(s), totalCredits(s), "ledger deltas reconcile with balances");
});
