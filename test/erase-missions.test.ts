import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HrvstBackend, openBackend } from "../src/domain.ts";

test("erasing wipes the words and area of every mission the person posted, finished ones too", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-erase-missions-"));
  try {
    const file = join(dir, "data.json");
    const store = openBackend(file, false);
    store.credit("cid:ada", 200, "top up");
    store.credit("cid:other", 100, "top up");
    const words = {
      buyer: "cid:ada", title: "SECRET-title", brief: "SECRET-brief", rewardCredits: 10, placeClass: "street" as const,
      questions: [{ text: "SECRET-question", type: "text" }], area: { lat: 55.75, lon: 37.62 },
    };
    const done = store.postMission(words);
    store.claimMission(done.id, "cid:field");
    const cap = store.capture({ owner: "cid:field", note: "Kerb is cracked.", placeLabel: "4th", placeClass: "street", area: done.area });
    const packet = store.refine(cap.id).packet!;
    store.decide(packet.id, "keep");
    store.submitMission(done.id, packet.id, undefined, { [done.questions![0].id]: "yes" });
    store.acceptMission(done.id);
    const open = store.postMission(words);
    const repeat = store.postRecurring(words, 7, 3);
    const theirs = store.postMission({ buyer: "cid:other", title: "Keep me", brief: "Still here", rewardCredits: 10, placeClass: "street" });
    const paid = store.balance("cid:field");

    store.eraseAccount("cid:ada");
    store.save(file);

    for (const id of [done.id, open.id, repeat.mission.id]) {
      const m = store.missions.get(id)!;
      assert.equal(m.title, "deleted");
      assert.equal(m.brief, "");
      assert.equal(m.area, undefined);
      assert.equal(m.withinKm, undefined);
      assert.equal(m.questions, undefined);
      assert.equal(m.answers, undefined);
    }
    assert.equal(done.status, "accepted");
    assert.equal(store.balance("cid:field"), paid, "the contributor keeps what they were paid");
    assert.equal(theirs.title, "Keep me");
    assert.equal(theirs.brief, "Still here");
    assert.ok(!JSON.stringify(store.exportFor("cid:field")).includes("SECRET"), "not in the contributor's feed or board");
    assert.ok(!readFileSync(file, "utf8").includes("SECRET"), "not in the saved file");
    const reloaded: HrvstBackend = openBackend(file, false);
    assert.equal(reloaded.missions.get(done.id)!.title, "deleted");
    assert.equal(reloaded.recurrences.get(repeat.recurrence.id)!.template.title, "deleted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
