import assert from "node:assert/strict";
import test from "node:test";
import { HrvstBackend, HrvstError } from "../src/domain.ts";

/**
 * A seeded random walk over every operation that creates, moves or removes a person's words. Each note,
 * place name and mission answer carries its own marker word, so after any ordering of deletes, erasures,
 * follow-ups, sales and sweeps the whole saved state can be searched for text that should be gone.
 */

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0;
    return s / 0x1_0000_0000;
  };
}
const word = (n: number) => "Mq" + [...n.toString(26).padStart(4, "0")].map((c) => "abcdefghijklmnopqrstuvwxyz"[parseInt(c, 26)]).join("") + "qx";

const people = ["cid:a", "cid:b", "cid:c", "cid:d"];

function run(seed: number, steps: number) {
  const next = rng(seed);
  const pick = (n: number) => Math.floor(next() * n);
  const any = <T>(a: T[]): T | undefined => a[pick(a.length)];
  const store = new HrvstBackend();
  for (const p of people) store.topUp(p, 100_000, "seed");
  let n = seed % 1000;
  const notes = new Map<string, string>(); // marker -> capture id
  const places = new Map<string, Set<string>>(); // place marker -> captures holding it
  const placeOf = new Map<string, string>();
  const hold = (marker: string, id: string) => { placeOf.set(id, marker); places.set(marker, (places.get(marker) ?? new Set()).add(id)); };
  const answers: Array<{ marker: string; mission: string }> = [];
  let clock = Date.now();

  const check = (where: string) => {
    const books = store.checkBooks();
    assert.ok(books.ok, `${where} books ${JSON.stringify(books.problems)}`);
    const chain = store.verifyChain();
    assert.ok(chain.ok, `${where} chain ${chain.reason}`);
    const json = JSON.stringify(store.toJSON());
    const back = HrvstBackend.fromJSON(JSON.parse(json));
    assert.deepEqual(JSON.parse(JSON.stringify(back.toJSON())), JSON.parse(json), `${where} reload`);
    for (const me of people) {
      const seen = JSON.stringify([store.snapshotFor(me), store.exportFor(me), store.purchasesFor(me), store.market()]);
      for (const o of people) assert.ok(o === me || !seen.includes(o), `${where} ${me} sees ${o}`);
    }
    const sold = new Set(store.grants.map((g) => store.packets.get(g.packetId)!.captureId));
    const gone = (id: string) => store.captures.get(id)!.status === "deleted" && !sold.has(id);
    const strings = [...notes].filter(([, id]) => gone(id)).map(([m, id]) => (placeOf.get(id) === m ? `seen ${m}` : null) ?? m);
    for (const [m, ids] of places) if ([...ids].every(gone)) strings.push(`Gate ${m}`);
    for (const marker of strings) {
      const at = json.indexOf(marker);
      assert.ok(at < 0, `${where} deleted unsold text ${marker} remains: ${json.slice(Math.max(0, at - 200), at + 80)}`);
    }
    for (const { marker, mission } of answers) {
      const m = store.missions.get(mission)!;
      const at = json.indexOf(marker);
      if (at >= 0) assert.ok(m.status === "submitted" || m.status === "accepted", `${where} answer ${marker} kept on ${m.status} mission`);
    }
    for (const id of store.photos.keys()) {
      const c = store.captures.get(id);
      assert.ok(c && (c.status !== "deleted" || sold.has(id)), `${where} photo of deleted capture ${id}`);
    }
  };

  for (let step = 0; step < steps; step++) {
    const who = any(people)!;
    const op = pick(24);
    const packets = [...store.packets.values()];
    const missions = [...store.missions.values()];
    try {
      if (op <= 2) {
        const marker = word(++n);
        const cap = store.capture({
          owner: who, note: `seen ${marker} here`, placeLabel: `Gate ${marker}`,
          placeClass: pick(10) === 0 ? "school" : "street", category: "queue", facts: { people: pick(30) },
        });
        notes.set(marker, cap.id);
        hold(marker, cap.id);
        if (pick(4) === 0) store.addPhoto(cap.id, { type: "image/jpeg", bytes: Buffer.from(`img${marker}`), width: 1, height: 1, removed: [] } as never, true);
        if (pick(6)) store.refine(cap.id, pick(2) === 0);
      } else if (op === 3) {
        const c = any([...store.captures.values()].filter((c) => c.status !== "refined"));
        if (c) (pick(3) ? store.refine(c.id, pick(2) === 0) : store.removePhoto(c.id));
      } else if (op <= 6) {
        const p = any(packets);
        if (p) store.decide(p.id, any(["keep", "list", "list", "delete"] as const)!, pick(2) ? 1 + pick(80) : undefined);
      } else if (op === 7) {
        const p = any(packets.filter((p) => p.status === "listed" && p.owner !== who));
        if (p) store.license(p.id, who);
      } else if (op === 8) {
        const g = any(store.grants);
        if (g) store.askFollowUp(g.id, g.licensee, clock);
      } else if (op === 9) {
        const p = any(packets);
        if (p) {
          const marker = word(++n);
          const cap = store.followUp(p.id, { note: `again ${marker}`, status: "worse" }, p.owner);
          notes.set(marker, cap.id);
          if (placeOf.has(p.captureId)) hold(placeOf.get(p.captureId)!, cap.id);
          const r = store.refine(cap.id);
          if (r.packet && pick(2)) store.decide(r.packet.id, "list");
        }
      } else if (op === 10) {
        const input = { buyer: who, title: `t${step}`, brief: "b", rewardCredits: 1 + pick(200), placeClass: "street" as const, questions: [{ text: "what", kind: "text", required: false }], ...(pick(2) ? { deadlineDays: 1 + pick(5) } : {}) };
        if (pick(3) === 0) store.postMissionBatch(input, 2 + pick(3));
        else store.postMission(input, clock);
      } else if (op === 11 || op === 12) {
        const m = any(missions.filter((m) => m.status === "open"));
        if (m) store.claimMission(m.id, who);
      } else if (op === 13 || op === 14) {
        const m = any(missions.filter((m) => m.status === "claimed"));
        const p = m && any(packets.filter((p) => p.owner === m.claimer && (p.status === "listed" || p.status === "private")));
        if (m && p) {
          const marker = word(++n);
          store.submitMission(m.id, p.id, m.claimer, { q1: `ans ${marker}` });
          answers.push({ marker, mission: m.id });
        }
      } else if (op === 15) {
        const m = any(missions.filter((m) => m.status === "submitted"));
        if (m) (pick(2) ? store.acceptMission(m.id) : store.rejectMission(m.id));
      } else if (op === 16) {
        const m = any(missions.filter((m) => m.status === "claimed" || m.status === "open"));
        if (m) (m.status === "claimed" && pick(2) ? store.releaseMission(m.id, m.claimer) : store.cancelMission(m.id));
      } else if (op === 17) {
        const p = any(packets);
        if (p) (pick(2) ? store.signalArchitect(p.id) : store.remindMe(p.id, pick(4) ? 1 + pick(30) : null));
        const s = any(store.signals);
        if (s && pick(2)) store.markDelivered(s.id);
      } else if (op === 18) {
        clock += pick(pick(10) === 0 ? 200 : 4) * 86_400_000;
        store.sweep(clock);
        store.pruneCohortSales(clock);
      } else if (op === 19) {
        if (pick(4) === 0) store.eraseAccount(who);
      } else if (op === 20) {
        const r = any([...store.recurrences.values()]);
        if (r && pick(2)) store.stopRecurring(r.id);
        else store.postRecurring({ buyer: who, title: `r${step}`, brief: "b", rewardCredits: 10 + pick(100), placeClass: "street" }, 1 + pick(5), 2 + pick(4), clock);
      } else if (op === 21) {
        store.buySummary({ category: "queue" }, who);
      } else if (op === 22) {
        const marker = word(++n);
        const r = store.importCaptures(who, [{ note: `imp ${marker}`, placeLabel: `Gate ${marker}`, placeClass: "street" }], pick(2) === 0);
        for (const id of r.captureIds) { notes.set(marker, id); hold(marker, id); }
      } else {
        for (let i = 0; i < 25; i++) store.usage.record(who, "veil", [{ name: `tap_${pick(3)}` }]);
        if (pick(2)) store.packageUsage(who, "veil");
        store.usage.setPooled(who, "veil", true);
      }
    } catch (error) {
      // A refusal is expected when operations land in a random order; anything else is a bug.
      if (!(error instanceof HrvstError)) throw new Error(`seed ${seed} step ${step} op ${op}`, { cause: error });
    }
    if (step % 10 === 9) check(`seed ${seed} step ${step}`);
  }
}

test("random orderings never leave deleted words, unpaid answers or orphaned photos behind", () => {
  for (const seed of [7919, 15838, 23757, 39595, 71271, 79190]) run(seed, 400);
});
