import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HrvstBackend } from "../src/domain.ts";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
// The app's request helper, up to the photo loader's comment.
const API = APP.slice(APP.indexOf("  async function api("), APP.indexOf("   * A stored photo as a data: URL")).replace(/\/\*\*\s*$/, "");

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The app's api() on a device whose clock is `ahead` ms off, talking to a real store that keeps true time. */
function device(ahead: number) {
  const store = new HrvstBackend();
  const deviceNow = () => Date.now() + ahead;
  const fetch = async (_path: string, init: { body?: string }) => {
    const headers = { date: new Date().toUTCString() };
    if (!init.body) return new Response("{}", { status: 200, headers });
    try {
      const { capture } = store.submitCapture({ ...JSON.parse(init.body), owner: "cid:ann" });
      return new Response(JSON.stringify(capture), { status: 201, headers });
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 400, headers });
    }
  };
  const FakeDate = class extends Date {
    static now() { return deviceNow(); }
  };
  const api = new Function("window", "fetch", "trackCall", "signedOut", "t", "Date", `${API}\nreturn api;`)(
    { CumulusID: { token: () => "token" } }, fetch, () => {}, () => {}, (s: string) => s, FakeDate,
  ) as (path: string, body?: unknown) => Promise<{ observedAt?: string }>;
  const capture = (agoMs: number) => ({
    note: "Bin overflowing", placeLabel: "Gate", placeClass: "street", mediaKind: "note",
    clientRef: "abcdefgh1234", observedAt: new Date(deviceNow() - agoMs).toISOString(),
  });
  return { api, capture };
}

for (const [name, ahead] of [["an hour fast", 60 * MINUTE], ["ten days slow", -10 * DAY]] as const) {
  test(`a device clock ${name} does not get a capture refused`, async () => {
    const { api, capture } = device(ahead);
    await api("/v1/board"); // the page's first load, which tells the app the server's time
    const body = capture(0);
    const saved = await api("/v1/captures", body);
    assert.equal(saved.observedAt, undefined, "just seen, by the server's clock");
    assert.equal(Date.parse(body.observedAt) > Date.now() + 30 * MINUTE, ahead > 0, "the app's own copy is not rewritten");
  });
}

test("a waiting capture keeps how long ago it was seen on a wrong clock", async () => {
  const { api, capture } = device(60 * MINUTE);
  await api("/v1/board");
  const saved = await api("/v1/captures", capture(30 * MINUTE));
  const ago = Date.now() - Date.parse(saved.observedAt as string);
  assert.ok(ago > 28 * MINUTE && ago < 33 * MINUTE, `seen about 30 minutes ago, got ${ago / MINUTE}`);
});
