import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
const USAGE = APP.slice(APP.indexOf("  /** Usage already collected into the Infinitum user file."), APP.indexOf("  function markActivitySeen("));

test("the group-report box goes back to what the server holds when the change is refused", async () => {
  const handlers: Array<() => Promise<unknown>> = [];
  let box: { checked: boolean; addEventListener: (ev: string, fn: () => Promise<unknown>) => void } | null = null;
  let refuse = true;
  const api = async (path: string) => {
    if (path === "/v1/usage") return { apps: [{ app: "veil", events: 3 }], consents: [{ app: "veil" }] };
    if (refuse) throw Object.assign(new Error("HTTP 503"), { status: 503 });
    return {};
  };
  const h = (tag: string, attrs: Record<string, unknown>) => {
    if (tag === "input") return (box = { checked: !!attrs.checked, addEventListener: (_e, fn) => void handlers.push(fn) });
    return { replaceChildren() {} };
  };
  const act = async (_label: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch { /* shown as a status line */ }
  };
  const make = new Function("api", "h", "chip", "fill", "t", "when", "status", "act", "$", `${USAGE}\nreturn { renderUsage };`);
  const { renderUsage } = make(api, h, () => ({}), () => {}, (s: string) => s, (s: string) => s, () => {}, act, () => ({})) as { renderUsage: () => Promise<void> };
  await renderUsage();
  assert.equal(box!.checked, false);
  box!.checked = true; // the person ticks it
  await handlers[0]!();
  assert.equal(box!.checked, false, "refused: unticked again");
  refuse = false;
  box!.checked = true;
  await handlers[0]!();
  assert.equal(box!.checked, true, "accepted: stays ticked");
});
