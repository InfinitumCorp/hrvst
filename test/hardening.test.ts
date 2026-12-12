import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { dataFileFromEnv, getBackend } from "../src/domain.ts";
import { settingsPath } from "../src/settings.ts";
import { createHrvstServer, createRateLimiter, portFromEnv, rateFromEnv } from "../src/server.ts";
import { request } from "node:http";
import { createCidVerifier } from "../src/cid.ts";

test("the rate limiter counts reads and writes separately and resets each minute", () => {
  let t = 0;
  const allow = createRateLimiter(3, 2, () => t);
  assert.equal(allow("cid:a", true), true);
  assert.equal(allow("cid:a", true), true);
  assert.equal(allow("cid:a", true), false, "third write in the minute is refused");
  assert.equal(allow("cid:a", false), true, "reads have their own budget");
  assert.equal(allow("cid:b", true), true, "budgets are per person");
  t = 60_000;
  assert.equal(allow("cid:a", true), true, "a new minute starts fresh");
  const unlimited = createRateLimiter(0, 0, () => t);
  for (let i = 0; i < 1000; i++) assert.equal(unlimited("cid:a", true), true);
});

async function withServer(fn: (base: string) => Promise<void>) {
  const verify = createCidVerifier("https://id.example", async () => new Response(JSON.stringify({ cid: "cid:ada", username: "ada" }), { status: 200 }));
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("API replies are never cached, a person is rate limited, and a service is not", async () => {
  process.env.HRVST_RATE_WRITES = "3";
  try {
    await withServer(async (base) => {
      const board = await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer t-ada" } });
      assert.equal(board.headers.get("cache-control"), "no-store");
      assert.equal(board.headers.get("x-content-type-options"), "nosniff");
      const health = await (await fetch(`${base}/healthz`)).json();
      assert.equal(health.storage, "memory");

      const post = (token: string) =>
        fetch(`${base}/v1/captures`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ note: "Loose paving stone.", placeLabel: "Square", placeClass: "street", owner: "cid:ada" }),
        });
      for (let i = 0; i < 3; i++) assert.equal((await post("t-ada")).status, 201);
      const limited = await post("t-ada");
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get("retry-after"), "60");
      for (let i = 0; i < 5; i++) assert.equal((await post("svc")).status, 201, "services are not limited");
    });
  } finally {
    delete process.env.HRVST_RATE_WRITES;
  }
});

test("an unexpected failure is a plain 500 that does not reveal internals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-"));
  const store = getBackend();
  const before = store.file;
  store.file = dir; // renaming a file over a folder fails
  try {
    await withServer(async (base) => {
      const res = await fetch(`${base}/v1/captures`, {
        method: "POST",
        headers: { authorization: "Bearer svc", "content-type": "application/json" },
        body: JSON.stringify({ owner: "cid:x", note: "Leaning lamp post.", placeLabel: "Corner", placeClass: "street" }),
      });
      assert.equal(res.status, 500);
      const body = await res.json();
      assert.deepEqual(body, { error: "internal error" });
      assert.equal(JSON.stringify(body).includes(dir), false);
    });
  } finally {
    store.file = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rate from the environment must be a whole number; anything else keeps the default", () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    assert.equal(rateFromEnv(undefined, 60), 60);
    assert.equal(rateFromEnv("", 60), 60);
    assert.equal(rateFromEnv("  ", 60), 60);
    assert.equal(rateFromEnv("0", 60), 0, "0 turns the limit off on purpose");
    assert.equal(rateFromEnv("25", 60), 25);
    assert.equal(rateFromEnv("abc", 60), 60, "a typo never turns the limit off");
    assert.equal(rateFromEnv("-5", 60), 60);
    assert.equal(rateFromEnv("2.5", 60), 60);
  } finally {
    console.error = quiet;
  }
});

test("a request path that is not a valid URL gets a 400 and the server keeps running", async () => {
  await withServer(async (base) => {
    const { hostname, port } = new URL(base);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ hostname, port, path: "//", method: "GET" }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 400);
    const after = await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer t-ada" } });
    assert.equal(after.status, 200, "the server still answers afterwards");
  });
});

test("closing the server stops its sweep and prune timers", async () => {
  const started: unknown[] = [];
  const stopped: unknown[] = [];
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const handle = realSet(...args);
    started.push(handle);
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
    stopped.push(handle);
    realClear(handle);
  }) as typeof clearInterval;
  try {
    const server = createHrvstServer("svc", async () => null);
    assert.equal(started.length, 2, "a sweep timer and a prune timer");
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await new Promise((r) => server.close(r));
    for (const handle of started) assert.ok(stopped.includes(handle), "each timer is stopped once the server closes");
  } finally {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test("an oversized body to the @conjure, @scalvs and @search routes is a 413, not an internal error", async () => {
  await withServer(async (base) => {
    const big = JSON.stringify({ text: "x".repeat(70 * 1024) });
    for (const path of ["/v1/conjure", "/v1/openclaw", "/v1/search"]) {
      const res = await fetch(`${base}${path}?owner=cid:ada`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: big });
      assert.equal(res.status, 413, path);
      assert.deepEqual(await res.json(), { error: "body too large" }, path);
    }
  });
});

test("rate limiter: past 50,000 live windows, new people do not each rescan them all; old ones are still swept", () => {
  let t = 0;
  const allow = createRateLimiter(1, 1, () => t);
  for (let i = 0; i < 50_001; i++) allow(`cid:old${i}`, false);
  t = 1_000;
  const started = performance.now();
  for (let i = 0; i < 5_000; i++) assert.equal(allow(`cid:new${i}`, false), true);
  assert.ok(performance.now() - started < 1_000, `took ${Math.round(performance.now() - started)} ms`);
  assert.equal(allow("cid:new0", false), false, "the read limit still holds");
  assert.equal(allow("cid:old0", false), false, "a live window still counts");
  t = 61_000;
  assert.equal(allow("cid:old1", false), true, "an expired window starts afresh");
});

test("a top-up with a payment ref is credited once, even when the settlement service retries", async () => {
  const { HrvstBackend } = await import("../src/domain.ts");
  const s = new HrvstBackend();
  assert.equal(s.topUp("cid:pay", 50, "invoice 7", "pi_7"), 50);
  assert.equal(s.topUp("cid:pay", 50, "invoice 7", "pi_7"), 50, "the retry is not credited again");
  assert.equal(s.topUp("cid:other", 50, "invoice 7", "pi_7"), 50, "a ref is per account");
  assert.equal(s.topUp("cid:pay", 50, "invoice 8", "pi_8"), 100, "another payment is credited");
  assert.equal(s.topUp("cid:pay", 5, "manual"), 105, "no ref: every call is credited, as before");
  assert.equal(s.topUp("cid:pay", 5, "manual"), 110);
  assert.throws(() => s.topUp("cid:pay", 5, "bad", "has space"), /ref must be/);
  const reloaded = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(reloaded.topUp("cid:pay", 50, "invoice 7", "pi_7"), 110, "the ref survives a restart");
  // A reason that merely looks like a ref does not mark that ref as used, before or after a restart.
  s.topUp("cid:pay", 1, "promo [ref pi_9]");
  const again = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(again.topUp("cid:pay", 50, "invoice 9", "pi_9"), 161, "pi_9 was never paid in, so it is credited");

  await withServer(async (base) => {
    const post = (body: unknown) => fetch(`${base}/v1/credits`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
    const account = `cid:topup-${Date.now()}`;
    const first = await post({ account, credits: 30, reason: "invoice 9", ref: "inv-9" });
    assert.deepEqual(await first.json(), { account, balance: 30 });
    const again = await post({ account, credits: 30, reason: "invoice 9", ref: "inv-9" });
    assert.deepEqual(await again.json(), { account, balance: 30, duplicate: true });
    assert.equal((await post({ account, credits: 30, reason: "x", ref: { a: 1 } })).status, 400);
    assert.equal((await post({ account, credits: 30, reason: "x", ref: "no spaces allowed" })).status, 400);
  });
});

test("a service cannot act as HRVST's own escrow or platform account, nor as a non-text owner", async () => {
  await withServer(async (base) => {
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
    const mission = { title: "Queue", brief: "How long?", rewardCredits: 1, placeClass: "retail" };
    assert.equal((await post("/v1/missions", { ...mission, buyer: "escrow" })).status, 403, "would spend every buyer's held rewards");
    assert.equal((await post("/v1/missions", { ...mission, buyer: " platform " })).status, 403);
    assert.equal((await post("/v1/captures", { owner: "escrow", note: "n", placeLabel: "p", placeClass: "street" })).status, 403);
    assert.equal((await post("/v1/missions", { ...mission, buyer: { cid: "x" } })).status, 400);
    const cap = await (await post("/v1/captures", { owner: "cid:seller-esc", note: "Broken bench by the fountain.", placeLabel: "Park", placeClass: "street" })).json();
    const { packet } = await (await post(`/v1/captures/${cap.id}/refine`, {})).json();
    assert.equal((await post(`/v1/packets/${packet.id}/decide`, { action: "list", priceCredits: 5 })).status, 200);
    assert.equal((await post(`/v1/packets/${packet.id}/license`, { licensee: "escrow" })).status, 403, "the escrow pool cannot buy");
  });
});

test("a service token configured with a line end still matches; one of only spaces refuses everyone", async () => {
  for (const [configured, sent, status] of [["svc-token\n", "svc-token", 200], ["  ", "x", 401]] as const) {
    const server = createHrvstServer(configured, async () => null);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      assert.equal((await fetch(`${base}/v1/proof`, { headers: { authorization: `Bearer ${sent}` } })).status, status, JSON.stringify(configured));
      assert.equal((await fetch(`${base}/v1/proof`)).status, 401, "no header is never a service once a token is set");
    } finally {
      await new Promise((r) => server.close(r));
    }
  }
});

test("HRVST_DATA_FILE and HRVST_SETTINGS_PATH are trimmed, so a line end from a .env file does not name another file", () => {
  assert.deepEqual(dataFileFromEnv({ HRVST_DATA_FILE: " data/hrvst.json\r\n" }), { file: "data/hrvst.json", seed: false });
  assert.deepEqual(dataFileFromEnv({ HRVST_DATA_FILE: "data/hrvst.json", HRVST_SEED: "1\n" }), { file: "data/hrvst.json", seed: true });
  assert.deepEqual(dataFileFromEnv({ HRVST_DATA_FILE: "  " }), { seed: true }, "blank is memory only, with the demo data");
  assert.deepEqual(dataFileFromEnv({}), { seed: true });
  assert.equal(settingsPath({ HRVST_SETTINGS_PATH: " /srv/hrvst/settings.json\r\n" }), "/srv/hrvst/settings.json");
  assert.match(settingsPath({ HRVST_SETTINGS_PATH: "   " }), /\.hrvst[\\/]settings\.json$/);
});

test("PORT: unset or blank is 7340, a line end is ignored, anything else that is not 0 to 65535 stops startup", () => {
  assert.equal(portFromEnv(undefined), 7340);
  assert.equal(portFromEnv(""), 7340);
  assert.equal(portFromEnv(" "), 7340, "a space is not port 0 (a random port)");
  assert.equal(portFromEnv("\r\n"), 7340);
  assert.equal(portFromEnv("8080\r\n"), 8080);
  assert.equal(portFromEnv("0"), 0);
  assert.equal(portFromEnv("65535"), 65535);
  for (const bad of ["65536", "-1", "80.5", "0x50", "1e3", "eighty"]) assert.equal(portFromEnv(bad), null, bad);
});

test("a JSON body that starts with a byte order mark (Notepad, PowerShell 5 Out-File) is read", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/captures`;
    const body = JSON.stringify({ owner: "cid:bom", note: "Broken bench by the bus stop.", placeLabel: "Bus stop", placeClass: "street" });
    const send = (bytes: Buffer) => fetch(url, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: new Uint8Array(bytes) });
    const withBom = await send(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body)]));
    assert.equal(withBom.status, 201, await withBom.clone().text());
    assert.equal((await withBom.json()).owner, "cid:bom");
    const broken = await send(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{nope")]));
    assert.equal(broken.status, 400);
    assert.match((await broken.json()).error, /not valid JSON/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
