import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { HrvstBackend } from "../src/domain.ts";
import { CHECKLISTS } from "../src/checklists.ts";

const capture = (s: HrvstBackend, loudnessDb: unknown) =>
  s.capture({ owner: "cid:ann", note: "Loud music from the bar after midnight.", placeLabel: "Courtyard", placeClass: "street", category: "environment", facts: { kind: "noise", loudnessDb } as never });

test("the environment checklist takes an approximate loudness in whole dB from 20 to 130", () => {
  const field = CHECKLISTS.environment!.find((f) => f.key === "loudnessDb")!;
  assert.deepEqual([field.kind, field.min, field.max, field.whole], ["number", 20, 130, true]);
  const s = new HrvstBackend();
  assert.equal(capture(s, 72).facts!.loudnessDb, 72);
  for (const bad of [10, 140, 65.5]) assert.throws(() => capture(s, bad), /loudnessDb/, String(bad));
});

test("the meter in the app releases the microphone and sends only the number", () => {
  const app = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
  const meter = app.slice(app.indexOf("function meterButton"), app.indexOf("The checklist fields per category"));
  assert.ok(meter.includes("track.stop()"), "tracks are stopped");
  assert.ok(meter.includes("ctx.close()"), "the audio context is closed");
  assert.ok(!/MediaRecorder|fetch\(|api\(/.test(meter), "no recording, no upload");
});
