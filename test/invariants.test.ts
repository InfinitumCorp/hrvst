import assert from "node:assert/strict";
import test from "node:test";
import { ESCROW, HrvstBackend } from "../src/domain.ts";
import type { Packet } from "../src/types.ts";

/**
 * A deterministic pseudo-random walk over the whole engine. Every step checks the money
 * invariants (escrow holds exactly the rewards of missions still to be decided; no account
 * ever goes negative) and the proof chain, so a fix that quietly breaks conservation or the
 * chain under an unusual ordering fails here rather than only in production.
 */

// xorshift32: reproducible across runs and platforms (Math.random is neither).
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0x1_0000_0000;
  };
}

function checkInvariants(store: HrvstBackend, where: string) {
  const chain = store.verifyChain();
  assert.equal(chain.ok, true, `${where}: proof chain broke (${chain.reason} at ${chain.brokenAt})`);
  // Escrow holds exactly the rewards of missions awaiting a decision.
  let held = 0;
  for (const m of store.missions.values()) {
    if (m.escrowed && ["open", "claimed", "submitted"].includes(m.status)) held += m.rewardCredits;
  }
  assert.equal(store.balance(ESCROW), held, `${where}: escrow ${store.balance(ESCROW)} != held ${held}`);
  // No account below zero (credit() enforces it per step; this catches drift after sweeps).
  for (const [who, v] of store.balances) assert.ok(v >= 0, `${where}: ${who} went negative`);
  // Saving and loading changes nothing.
  const saved = JSON.stringify(store.toJSON());
  assert.deepEqual(JSON.parse(JSON.stringify(HrvstBackend.fromJSON(JSON.parse(saved)).toJSON())), JSON.parse(saved), `${where}: a reload changed the data`);
  // Nothing a person can read names anyone else.
  const people = [...store.balances.keys()].filter((who) => who.startsWith("cid:"));
  for (const me of people) {
    const seen = JSON.stringify([store.snapshotFor(me), store.exportFor(me), store.purchasesFor(me), store.market()]);
    for (const other of people) if (other !== me) assert.ok(!seen.includes(other), `${where}: ${me} can see ${other}`);
  }
}

test("a random-but-seeded run keeps credits, escrow and the proof chain intact", () => {
  for (const seed of [20261205, 991, 4242, 7777, 123456789]) walk(seed);
});

function walk(seed: number) {
  const next = rng(seed);
  const pick = (n: number) => Math.floor(next() * n);
  const people = ["cid:a", "cid:b", "cid:c"];

  const store = new HrvstBackend();
  for (const p of people) store.topUp(p, 100_000, "seed");
  const packetIds: string[] = [];

  const benign = [
    "the buyer already turned this packet down",
    "you already have a copy of this mission",
    "does not have enough Harvest Credits",
    "buyer cannot cover",
    "not enough people have joined",
    "a summary needs at least",
    "costs ",
    "only an open mission",
    "mission is not open",
    "packet is not listed",
    "packet has expired",
    "licensee already holds",
    "owner already holds",
    "the mission's deadline has passed",
    "mission has no submission",
    "is not claimed",
    "must be kept or listed",
    "observations from",
    "was seen more than",
    "wants an observation within",
    "already hold this observation",
  ];

  for (let step = 0; step < 400; step++) {
    const roll = pick(21);
    try {
      if (roll <= 3) {
        const who = people[pick(people.length)]!;
        const cap = store.capture({ owner: who, note: `queue note ${step}`, placeLabel: `place ${step % 7}`, placeClass: "street" });
        const refined = store.refine(cap.id);
        if (refined.packet) packetIds.push(refined.packet.id);
      } else if (roll <= 5 && packetIds.length) {
        const p = store.packets.get(packetIds[pick(packetIds.length)]!)!;
        if (p.status !== "retired") store.decide(p.id, pick(3) === 2 ? "delete" : pick(2) ? "list" : "keep", undefined, p.owner);
      } else if (roll <= 8 && packetIds.length) {
        const buyer = people[pick(people.length)]!;
        const listed = [...store.packets.values()].filter((p: Packet) => p.status === "listed" && p.owner !== buyer);
        if (listed.length && !store.grants.some((g) => g.packetId === listed[0]!.id && g.licensee === buyer)) {
          store.license(listed[0]!.id, buyer);
        }
      } else if (roll <= 12) {
        store.postMission({
          buyer: people[pick(people.length)]!, title: `t${step}`, brief: "b",
          rewardCredits: 1 + pick(500), placeClass: "street",
          ...(roll === 12 ? { deadlineDays: 1 + pick(5) } : {}),
        });
      } else if (roll <= 14) {
        const open = [...store.missions.values()].filter((m) => m.status === "open");
        const m = open[pick(open.length)];
        if (m && !m.claimer) {
          const claimer = people.find((p) => p !== m.buyer)!;
          store.claimMission(m.id, claimer);
          const mine = [...store.packets.values()].find((p) => p.owner === claimer && ["listed", "private"].includes(p.status));
          if (mine) store.submitMission(m.id, mine.id, claimer);
        }
      } else if (roll <= 16) {
        const subm = [...store.missions.values()].filter((m) => m.status === "submitted");
        const m = subm[pick(subm.length)];
        if (m) (pick(2) ? store.acceptMission(m.id) : store.rejectMission(m.id));
      } else if (roll === 17) {
        store.sweep(Date.now() + pick(40) * 86_400_000);
      } else if (roll === 18) {
        const buyer = people[pick(people.length)]!;
        try { store.buySummary({ category: "queue" }, buyer); } catch { /* optional path */ }
      } else if (roll === 19) {
        store.eraseAccount(people[pick(people.length)]!);
      } else if (roll === 20) {
        store.postRecurring({
          buyer: people[pick(people.length)]!, title: `r${step}`, brief: "b",
          rewardCredits: 10 + pick(200), placeClass: "street", deadlineDays: 2,
        }, 2, 3);
      }
    } catch (error) {
      const message = (error as Error).message ?? "";
      if (!benign.some((b) => message.includes(b))) throw error;
    }
    if (step % 25 === 24) checkInvariants(store, `seed ${seed} step ${step}`);
  }

  store.sweep(Date.now() + 100 * 86_400_000);
  checkInvariants(store, `seed ${seed} after final sweep`);
}

test("new ids carry 80 random bits, so a large store does not hand out the same id twice", () => {
  const s = new HrvstBackend();
  const ids = new Set<string>();
  for (let i = 0; i < 5_000; i++) {
    const c = s.capture({ owner: "cid:a", note: `Note ${i}`, placeLabel: "Gate", placeClass: "street" });
    assert.match(c.id, /^cap_[0-9a-f]{20}$/);
    ids.add(c.id);
  }
  assert.equal(ids.size, 5_000);
  assert.equal(s.captures.size, 5_000, "no capture replaced another");
});
