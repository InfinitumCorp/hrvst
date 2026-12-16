import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
// The capture form's submit, from its guard to just before the category listener.
const SUBMIT = APP.slice(APP.indexOf("    let capturing = false;"), APP.indexOf('    $("capture-form").elements.category.addEventListener'));

test("a second tap while a capture is being sent does not send it twice", async () => {
  let submit: (ev: unknown) => void = () => {};
  const form = { addEventListener: (_e: string, fn: (ev: unknown) => void) => void (submit = fn), reset() {} };
  const sent: unknown[] = [];
  let finish: () => void = () => {};
  const sendCapture = (body: unknown) => {
    sent.push(body);
    return new Promise<boolean>((resolve) => (finish = () => resolve(false)));
  };
  const acts: Promise<unknown>[] = [];
  const act = (_label: string, fn: () => Promise<unknown>) => {
    const p = fn().catch(() => {});
    acts.push(p);
    return p;
  };
  const values: Record<string, string> = { note: "Bin overflowing", placeLabel: "Gate", placeClass: "street", category: "other" };
  const make = new Function(
    "$", "FormData", "act", "roughPosition", "sendCapture", "RESTRICTED", "factsIfAny", "captureFacts", "newRef", "showCaptureFacts", "t",
    `${SUBMIT}`,
  );
  make(
    () => form,
    class { get(k: string) { return values[k] ?? null; } },
    act,
    async () => null,
    sendCapture,
    new Set(),
    () => ({}),
    { read: () => ({}) },
    () => `ref${sent.length}`,
    () => {},
    (s: string) => s,
  );
  const ev = { preventDefault() {}, target: form };
  submit(ev);
  submit(ev);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 1, "the double tap sends once");
  finish();
  await Promise.all(acts);
  submit(ev);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 2, "once it is done, the next capture goes out");
  finish();
  await Promise.all(acts);
});

test("a second tap on Post mission while the first post is under way does not post (and pay) twice", async () => {
  const MISSION = APP.slice(APP.indexOf("    let posting = false;"), APP.indexOf('    $("missions-near").addEventListener'));
  let submit: (ev: unknown) => void = () => {};
  const form = { addEventListener: (_e: string, fn: (ev: unknown) => void) => void (submit = fn), reset() {} };
  const posted: unknown[] = [];
  let finish: () => void = () => {};
  const api = (_path: string, body: unknown) => {
    posted.push(body);
    return new Promise((resolve) => (finish = () => resolve({})));
  };
  const acts: Promise<unknown>[] = [];
  const act = (_label: string, fn: () => Promise<unknown>) => {
    const p = fn().catch(() => {});
    acts.push(p);
    return p;
  };
  const values: Record<string, string> = { title: "Shelf check", brief: "Aisle 6", rewardCredits: "40", placeClass: "retail" };
  let refs = 0;
  new Function("$", "FormData", "act", "api", "roughPosition", "parseQuestions", "t", "newRef", MISSION)(
    () => form,
    class { get(k: string) { return values[k] ?? null; } },
    act,
    api,
    async () => null,
    () => [],
    (s: string) => s,
    () => `missionref${++refs}`,
  );
  const ev = { preventDefault() {}, target: form };
  submit(ev);
  submit(ev);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posted.length, 1, "the double tap posts once");
  finish();
  await Promise.all(acts);
  submit(ev);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posted.length, 2, "once it is done, the next mission can be posted");
  finish();
  await Promise.all(acts);
});

test("a second tap on Save follow-up while the first is being saved does not make two follow-ups", async () => {
  const FOLLOW = APP.slice(APP.indexOf("  function followUpForm(p) {"), APP.indexOf('  /** "Look again in'));
  const buttons: { onclick?: () => unknown }[] = [];
  const h = (_tag: string, attrs: Record<string, unknown> = {}) => {
    const el = { ...attrs, value: "" } as { onclick?: () => unknown; value: string };
    if (typeof attrs.onclick === "function") buttons.push(el);
    return el;
  };
  const sent: unknown[] = [];
  let finish: () => void = () => {};
  const api = (path: string, body: unknown) => {
    sent.push([path, body]);
    return new Promise((resolve) => (finish = () => resolve({})));
  };
  const acts: Promise<unknown>[] = [];
  const act = (_label: string, fn: () => Promise<unknown>) => {
    const p = fn().catch(() => {});
    acts.push(p);
    return p;
  };
  const followUpForm = new Function("h", "t", "act", "api", "factForm", "factsIfAny", "FOLLOW_UP", "newRef", `${FOLLOW}\nreturn followUpForm;`)(
    h, (s: string) => s, act, api, () => ({ el: {}, read: () => ({}) }), () => ({}), { same: "Same" }, () => "followref1",
  );
  followUpForm({ id: "pkt_1", category: "other" });
  const save = buttons.at(-1)!.onclick!;
  save();
  save();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 1, "the double tap saves one follow-up");
  finish();
  await Promise.all(acts);
  save();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(sent.length, 2, "once it is saved, another follow-up can be sent");
  finish();
  await Promise.all(acts);
});

test("a post that got no answer is sent again with the same clientRef; a changed or answered one gets a new ref", async () => {
  const MISSION = APP.slice(APP.indexOf("    let posting = false;"), APP.indexOf('    $("missions-near").addEventListener'));
  let submit: (ev: unknown) => void = () => {};
  const form = { addEventListener: (_e: string, fn: (ev: unknown) => void) => void (submit = fn), reset() {} };
  const posted: { clientRef: string; area?: unknown }[] = [];
  let lost = true;
  const api = async (_path: string, body: { clientRef: string }) => {
    posted.push(body);
    if (lost) throw new TypeError("Failed to fetch");
    return {};
  };
  const acts: Promise<unknown>[] = [];
  const act = (_label: string, fn: () => Promise<unknown>) => void acts.push(fn().catch(() => {}));
  const values: Record<string, string> = { title: "Shelf check", brief: "Aisle 6", rewardCredits: "40", placeClass: "retail", missionArea: "on", withinKm: "5" };
  let refs = 0;
  let drift = 0;
  new Function("$", "FormData", "act", "api", "roughPosition", "parseQuestions", "t", "newRef", MISSION)(
    () => form,
    class { get(k: string) { return values[k] ?? null; } },
    act,
    api,
    async () => ({ lat: 55.75 + drift++ / 100, lon: 37.62 }),
    () => [],
    (s: string) => s,
    () => `missionref${++refs}`,
  );
  const post = async () => {
    submit({ preventDefault() {}, target: form });
    await Promise.all(acts);
  };
  await post();
  await post();
  assert.deepEqual(posted.map((p) => p.clientRef), ["missionref1", "missionref1"], "the retry is the same request");
  assert.ok(posted[1]!.area, "the area still goes with it");
  values.rewardCredits = "50";
  await post();
  assert.equal(posted[2]!.clientRef, "missionref2", "an edited mission is a new one");
  lost = false;
  await post();
  await post();
  assert.deepEqual(posted.slice(3).map((p) => p.clientRef), ["missionref2", "missionref3"], "once answered, the next post is new");
});

test("a follow-up that got no answer is sent again with the same clientRef, even from a rebuilt form", async () => {
  const FOLLOW = APP.slice(APP.indexOf("  function followUpForm(p) {"), APP.indexOf('  /** "Look again in'));
  const elements: { tag: string; value: string; onclick?: () => unknown }[] = [];
  const h = (tag: string, attrs: Record<string, unknown> = {}) => {
    const el = { tag, ...attrs, value: "" } as { tag: string; value: string; onclick?: () => unknown };
    elements.push(el);
    return el;
  };
  const sent: { note: string; clientRef: string }[] = [];
  let lost = true;
  const api = async (_path: string, body: { note: string; clientRef: string }) => {
    sent.push(body);
    if (lost) throw new TypeError("Failed to fetch");
    return {};
  };
  const acts: Promise<unknown>[] = [];
  const act = (_label: string, fn: () => Promise<unknown>) => void acts.push(fn().catch(() => {}));
  let refs = 0;
  const followUpForm = new Function("h", "t", "act", "api", "factForm", "factsIfAny", "FOLLOW_UP", "newRef", `${FOLLOW}\nreturn followUpForm;`)(
    h, (s: string) => s, act, api, () => ({ el: {}, read: () => ({}) }), () => ({}), { same: "Same" }, () => `followref${++refs}`,
  );
  const send = async (note: string) => {
    elements.length = 0;
    followUpForm({ id: "pkt_1", category: "other" });
    elements.find((e) => e.tag === "textarea")!.value = note;
    elements.find((e) => e.onclick)!.onclick!();
    await Promise.all(acts);
  };
  await send("Still broken");
  await send("Still broken");
  await send("Fixed today");
  lost = false;
  await send("Fixed today");
  await send("Fixed today");
  assert.deepEqual(sent.map((s) => s.clientRef), ["followref1", "followref1", "followref2", "followref2", "followref3"]);
});

test("a capture that got an error is sent again with the same clientRef; an edited one gets a new ref", async () => {
  let submit: (ev: unknown) => void = () => {};
  const form = { addEventListener: (_e: string, fn: (ev: unknown) => void) => void (submit = fn), reset() {} };
  const sent: { note: string; clientRef: string; area?: unknown }[] = [];
  let failing = true;
  const sendCapture = async (body: { note: string; clientRef: string }) => {
    sent.push(body);
    if (failing) throw new Error("Request failed (500)");
    return false;
  };
  const acts: Promise<unknown>[] = [];
  const act = (_label: string, fn: () => Promise<unknown>) => void acts.push(fn().catch(() => {}));
  const values: Record<string, string> = { note: "Bin overflowing", placeLabel: "Gate", placeClass: "street", category: "other", shareArea: "on" };
  let refs = 0;
  let drift = 0;
  new Function(
    "$", "FormData", "act", "roughPosition", "sendCapture", "RESTRICTED", "factsIfAny", "captureFacts", "newRef", "showCaptureFacts", "t",
    SUBMIT,
  )(
    () => form,
    class { get(k: string) { return values[k] ?? null; } },
    act,
    async () => ({ lat: 55.75 + drift++ / 100, lon: 37.62 }),
    sendCapture,
    new Set(),
    () => ({}),
    { read: () => ({}) },
    () => `captureref${++refs}`,
    () => {},
    (s: string) => s,
  );
  const send = async () => {
    submit({ preventDefault() {}, target: form });
    await Promise.all(acts);
  };
  await send();
  await send();
  assert.deepEqual(sent.map((s) => s.clientRef), ["captureref1", "captureref1"], "the retry is the same capture");
  assert.ok(sent[1]!.area, "the area still goes with it");
  values.note = "Bin overflowing, glass on the ground";
  await send();
  assert.equal(sent[2]!.clientRef, "captureref2", "an edited capture is a new one");
  failing = false;
  await send();
  await send();
  assert.deepEqual(sent.slice(3).map((s) => s.clientRef), ["captureref2", "captureref3"], "once accepted, the next capture is new");
});
