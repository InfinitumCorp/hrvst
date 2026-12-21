import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("../src/collector/hrvst-usage.js", import.meta.url), "utf8");

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

/** A page whose timers are recorded, not run, so the test decides when each scheduled flush fires. */
function page(storage: ReturnType<typeof memoryStorage>, state: { online: boolean }) {
  const pending: Array<{ delay: number; fn: () => void }> = [];
  const listeners: Record<string, Array<() => void>> = {};
  const attempts: string[] = [];
  const fetch = async (url: string) => {
    attempts.push(url.endsWith("/events") ? "events" : "consents");
    if (!state.online) throw new Error("offline");
    return { ok: true, json: async () => ({}) };
  };
  const fakeTimeout = (fn: () => void, delay: number) => {
    pending.push({ delay, fn });
    return pending.length;
  };
  const window: Record<string, unknown> = { addEventListener: (n: string, f: () => void) => (listeners[n] ??= []).push(f) };
  const document = { documentElement: { lang: "en" }, addEventListener: (n: string, f: () => void) => (listeners[n] ??= []).push(f), visibilityState: "visible" };
  runInNewContext(SOURCE, { window, document, fetch, setTimeout: fakeTimeout, clearTimeout: () => {} });
  const api = (window.HRVSTUsage as { init: (o: unknown) => Record<string, (...a: unknown[]) => Promise<unknown>> }).init({
    app: "hrvst", endpoint: "https://hrvst.example/v1/usage", token: () => "t-ada", owner: () => "cid:ada", storage, auto: false, random: () => 0.5,
  });
  const settle = () => new Promise<void>((r) => globalThis.setTimeout(r, 5));
  /** Run the next scheduled flush; returns the delay it was scheduled with, or null if none. */
  async function step() {
    await settle();
    const next = pending.shift();
    if (!next) return null;
    next.fn();
    await settle();
    return next.delay;
  }
  return { api, attempts, pending, listeners, step, settle, window };
}

test("retryDelay doubles from 30 seconds, caps at 15 minutes and jitters by 20 percent", () => {
  const rd = ((): ((n: number, r?: () => number) => number) => {
    const w: Record<string, unknown> = {};
    runInNewContext(SOURCE, { window: w, document: { addEventListener() {} }, fetch: async () => ({}), setTimeout: () => 0, clearTimeout() {} });
    return (w.HRVSTUsage as { retryDelay: (n: number, r?: () => number) => number }).retryDelay;
  })();
  const mid = () => 0.5;
  assert.deepEqual([1, 2, 3, 4].map((n) => rd(n, mid)), [30000, 60000, 120000, 240000]);
  assert.equal(rd(10, mid), 900000, "capped at 15 minutes");
  assert.equal(rd(500, mid), 900000, "still capped after many failures");
  assert.equal(rd(1, () => 0), 24000, "lowest jitter is 80 percent");
  assert.ok(rd(1, () => 0.999) <= 36000, "highest jitter is 120 percent");
});

test("failed sends are retried with doubling waits, not one fixed window", async () => {
  const storage = memoryStorage();
  const state = { online: false };
  const p = page(storage, state);
  p.api.track!("open");
  const delays: number[] = [];
  for (let i = 0; i < 4; i++) {
    const d = await p.step();
    if (d !== null) delays.push(d);
  }
  assert.deepEqual(delays, [15000, 30000, 60000, 120000], "the first flush is 15 s, then each failure doubles the wait");
  assert.ok(p.attempts.filter((a) => a === "events").length >= 4, "each scheduled retry really tries to send");
});

test("a successful send resets the backoff to 30 seconds", async () => {
  const storage = memoryStorage();
  const state = { online: false };
  const p = page(storage, state);
  p.api.track!("open");
  await p.step(); // 15 s flush fails -> 30 s armed
  await p.step(); // 30 s fails -> 60 s armed
  state.online = true;
  await p.step(); // 60 s succeeds, resets the count
  state.online = false;
  p.api.track!("again");
  const d = await p.step();
  const back = await p.step();
  assert.ok(d !== null && back !== null);
  assert.equal(back, 30000, "after success the next failure waits 30 seconds again");
});

test("a refused consent request keeps enable() waiting before it asks again", async () => {
  const storage = memoryStorage();
  const state = { online: false };
  const p = page(storage, state);
  const first = await p.api.enable!().catch((e: Error) => e.message);
  assert.equal(first, "offline");
  const second = await p.api.enable!().catch((e: Error) => e.message);
  assert.equal(second, "HRVST: retrying later", "no new request inside the backoff window");
  assert.equal(p.attempts.filter((a) => a === "consents").length, 1);
});

test("while offline the stored queue never holds more than 100 events and keeps the newest event", async () => {
  const storage = memoryStorage();
  const p = page(storage, { online: false });
  for (let i = 0; i < 250; i++) p.api.track!(`act_${i}`);
  await p.step();
  await p.step();
  const saved = JSON.parse(storage.getItem("hrvst-usage:q:hrvst") ?? "null") as { events: Array<{ name: string }> } | null;
  assert.ok(saved, "the waiting events are kept on the device");
  assert.ok(saved.events.length <= 100, "at most 100 are stored");
  assert.equal(saved.events.at(-1)?.name, "act_249", "the newest event is kept");
});
