import assert from "node:assert/strict";
import test from "node:test";
import { HrvstBackend, answersFor, questionsFrom } from "../src/domain.ts";

const QUESTIONS = [
  { text: "Is there a step-free entrance?", kind: "yesno" },
  { text: "How many steps at the main door?", kind: "number" },
  { text: "Surface at the entrance", kind: "choice", options: ["asphalt", "gravel", "tiles", "asphalt"] },
  { text: "Anything else?", kind: "text", required: false },
];

test("questions are numbered and checked", () => {
  const qs = questionsFrom(QUESTIONS);
  assert.deepEqual(qs.map((q) => [q.id, q.kind, q.required]), [["q1", "yesno", true], ["q2", "number", true], ["q3", "choice", true], ["q4", "text", false]]);
  assert.deepEqual(qs[2]!.options, ["asphalt", "gravel", "tiles"], "duplicate options collapse");
  assert.deepEqual(questionsFrom(undefined), []);
  assert.throws(() => questionsFrom(Array.from({ length: 11 }, () => ({ text: "x" }))), /at most 10/);
  assert.throws(() => questionsFrom([{ text: " " }]), /has no text/);
  for (const text of [{ en: "Is it open?" }, ["Is it open?"], 7]) assert.throws(() => questionsFrom([{ text }]), /must be text/, "no \"[object Object]\" question");
  assert.throws(() => questionsFrom([{ text: "x", kind: "essay" }]), /kind must be/);
  for (const bad of [{ en: "red" }, ["red"], null, true]) {
    assert.throws(() => questionsFrom([{ text: "Colour?", kind: "choice", options: ["blue", bad] }]), /each option must be text/, `${JSON.stringify(bad)} is not an option`);
  }
  assert.deepEqual(questionsFrom([{ text: "Floors?", kind: "choice", options: [1, 2, " 3 "] }])[0]!.options, ["1", "2", "3"], "numbers are options");
  assert.throws(() => questionsFrom([{ text: "x", kind: "choice", options: ["one"] }]), /2 to 8 options/);
  assert.throws(() => questionsFrom("q"), /must be a list/);
});

test("answers must fit their questions, and text answers are privacy-filtered", () => {
  const qs = questionsFrom(QUESTIONS);
  assert.deepEqual(answersFor(qs, { q1: false, q2: "3", q3: "tiles", q4: "Call 555-123-4567 or mail ops@example.com" }), {
    q1: false,
    q2: 3,
    q3: "tiles",
    q4: "Call [phone] or mail [email]",
  });
  assert.deepEqual(answersFor(qs, { q1: true, q2: 0, q3: "gravel" }), { q1: true, q2: 0, q3: "gravel" }, "an optional question can be skipped");
  assert.throws(() => answersFor(qs, { q1: true, q3: "gravel" }), /please answer: How many steps/);
  assert.throws(() => answersFor(qs, { q1: "yes", q2: 1, q3: "gravel" }), /answer yes or no/);
  assert.throws(() => answersFor(qs, { q1: true, q2: "lots", q3: "gravel" }), /answer with a number/);
  for (const notANumber of [true, "  ", [], [7], {}]) {
    assert.throws(() => answersFor(qs, { q1: true, q2: notANumber, q3: "gravel" }), /answer with a number/, `${JSON.stringify(notANumber)} is not a number`);
  }
  assert.throws(() => answersFor(qs, { q1: true, q2: 1, q3: "marble" }), /pick one of the options/);
  assert.throws(() => answersFor(qs, { q1: true, q2: 1, q3: "gravel", q9: 1 }), /there is no question q9/);
  assert.throws(() => answersFor(qs, { q1: true, q2: 1, q3: "gravel", q4: "x".repeat(301) }), /too long/);
  assert.deepEqual(answersFor([], undefined), {});
  for (const bad of [{ text: "hi" }, ["hi"], true]) {
    assert.throws(() => answersFor(qs, { q1: true, q2: 1, q3: "gravel", q4: bad }), /answer with text/, `${JSON.stringify(bad)} is not text, no "[object Object]" answer`);
  }
  assert.equal(answersFor(qs, { q1: true, q2: 1, q3: "gravel", q4: 12 }).q4, "12", "a number is a text answer");
  assert.throws(() => answersFor(qs, { q1: true, q2: 1, q3: ["gravel"] }), /pick one of the options/, "a list holding an option is not the option");
});

function mission() {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 500, "top up");
  const m = s.postMission({ buyer: "cid:buyer", title: "Entrances on 4th", brief: "", rewardCredits: 40, placeClass: "street", questions: QUESTIONS });
  s.claimMission(m.id, "cid:field");
  const cap = s.capture({ owner: "cid:field", note: "Library entrance has a ramp on the left side.", placeLabel: "Library", placeClass: "public_building" });
  const packet = s.refine(cap.id).packet!;
  s.decide(packet.id, "keep");
  return { s, m, packet };
}

test("the buyer sees how many questions were answered, and the answers only after paying", () => {
  const { s, m, packet } = mission();
  assert.throws(() => s.submitMission(m.id, packet.id, "cid:field", { q1: true }), /please answer/);
  assert.equal(m.status, "claimed", "a bad submission changes nothing");
  s.submitMission(m.id, packet.id, "cid:field", { q1: true, q2: 0, q3: "tiles" });

  const preview = s.submissionPreview(m.id, "cid:buyer");
  assert.deepEqual([preview.answered, preview.questions], [3, 4]);
  assert.equal(s.missionFor(m, "cid:buyer").answers, undefined, "not before accepting");
  assert.deepEqual(s.missionFor(m, "cid:field").answers, { q1: true, q2: 0, q3: "tiles" }, "the claimer sees their own");
  assert.equal(s.missionFor(m, "cid:stranger").answers, undefined);
  assert.equal(s.snapshotFor("cid:buyer").missions.find((x) => x.id === m.id)!.answers, undefined, "nor on the buyer's board");

  s.acceptMission(m.id, "cid:buyer");
  assert.deepEqual(s.missionFor(m, "cid:buyer").answers, { q1: true, q2: 0, q3: "tiles" });
  const grant = s.snapshotFor("cid:buyer").grants.find((g) => g.terms === `mission:${m.id}`)!;
  const delivery = s.delivery(grant.id, "cid:buyer");
  assert.deepEqual(delivery.answers, { q1: true, q2: 0, q3: "tiles" });
  assert.equal(delivery.questions!.length, 4);
});

test("turning a submission down drops its answers", () => {
  const { s, m, packet } = mission();
  s.submitMission(m.id, packet.id, "cid:field", { q1: false, q2: 4, q3: "gravel", q4: "Steep." });
  s.rejectMission(m.id, "cid:buyer");
  assert.equal(m.answers, undefined);
  assert.equal(m.status, "open");
});

test("a mission without questions works as before", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 100, "top up");
  const m = s.postMission({ buyer: "cid:buyer", title: "Benches", brief: "", rewardCredits: 10, placeClass: "street" });
  assert.equal(m.questions, undefined);
  s.claimMission(m.id, "cid:field");
  const cap = s.capture({ owner: "cid:field", note: "Two benches by the pond.", placeLabel: "Pond", placeClass: "street" });
  const p = s.refine(cap.id).packet!;
  s.decide(p.id, "keep");
  assert.throws(() => s.submitMission(m.id, p.id, "cid:field", { q1: true }), /there is no question q1/);
  s.submitMission(m.id, p.id, "cid:field");
  s.acceptMission(m.id, "cid:buyer");
  const grant = s.snapshotFor("cid:buyer").grants[0]!;
  assert.equal(s.delivery(grant.id, "cid:buyer").answers, undefined);
});
