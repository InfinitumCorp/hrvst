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
