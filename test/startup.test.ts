import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { envInt, startupTokenCheck } from "../src/server.ts";

test("a token lets the server start", () => {
  const check = startupTokenCheck({ HRVST_API_TOKEN: "svc" } as NodeJS.ProcessEnv);
  assert.deepEqual(check, { ok: true });
});

test("whitespace-only token counts as no token", () => {
  const check = startupTokenCheck({ HRVST_API_TOKEN: "   " } as NodeJS.ProcessEnv);
  assert.equal(check.ok, false);
});

test("no token refuses to start by default", () => {
  const check = startupTokenCheck({} as NodeJS.ProcessEnv);
  assert.equal(check.ok, false);
  assert.ok(check.ok === false && /HRVST_API_TOKEN is not set/.test(check.error));
});

test("HRVST_ALLOW_OPEN lets local dev start without a token, but warns", () => {
  for (const value of ["1", "true", "on", "yes", "YES"]) {
    const check = startupTokenCheck({ HRVST_ALLOW_OPEN: value } as NodeJS.ProcessEnv);
    assert.equal(check.ok, true, `HRVST_ALLOW_OPEN=${value} should allow`);
    assert.ok(check.ok === true && typeof check.warn === "string" && check.warn.length > 0);
  }
});

test("a token is honoured even when HRVST_ALLOW_OPEN is off", () => {
  const check = startupTokenCheck({ HRVST_API_TOKEN: "svc", HRVST_ALLOW_OPEN: "no" } as NodeJS.ProcessEnv);
  assert.deepEqual(check, { ok: true });
});

test("the real process exits non-zero when started open with no token", () => {
  const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const env = { ...process.env };
  delete env.HRVST_API_TOKEN;
  delete env.HRVST_ALLOW_OPEN;
  const run = spawnSync(process.execPath, ["--experimental-strip-types", server], {
    env: { ...env, PORT: "0" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(run.status, 1, "process should exit 1");
  assert.ok(/refused to start/.test(run.stderr), `stderr should explain the refusal: ${run.stderr}`);
});

test("whole-number settings: blank is the default, a typo stops the server instead of turning a limit off", () => {
  const env = (v: string) => ({ X: v }) as NodeJS.ProcessEnv;
  assert.equal(envInt({} as NodeJS.ProcessEnv, "X", 60), 60);
  assert.equal(envInt(env("  "), "X", 60), 60);
  assert.equal(envInt(env("0"), "X", 60), 0);
  assert.equal(envInt(env(" 120 "), "X", 60), 120);
  for (const bad of ["sixty", "-1", "1.5", "1e9", "NaN"]) assert.throws(() => envInt(env(bad), "X", 60), /X must be a whole number/);
  assert.throws(() => envInt({ PORT: "70000" } as NodeJS.ProcessEnv, "PORT", 7340, 0, 65_535), /PORT must be a whole number from 0 to 65535/);
});

test("the real process refuses a mistyped limit with a clear message", () => {
  const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", server], {
    env: { ...process.env, HRVST_API_TOKEN: "svc", HRVST_RATE_WRITES: "sixty", PORT: "0" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /HRVST_RATE_WRITES must be a whole number/);
});

test("starting without HRVST_DATA_FILE warns that the board lives in memory only", async () => {
  const { startupStorageWarning } = await import("../src/server.ts");
  assert.match(startupStorageWarning({} as NodeJS.ProcessEnv) ?? "", /in memory/);
  assert.equal(startupStorageWarning({ HRVST_DATA_FILE: "/data/hrvst.json" } as NodeJS.ProcessEnv), undefined);
});

test("REVENUE_URL must be https, since every billing call carries the person's sign-in token", async () => {
  const { checkRevenueUrl, createRevenueClient } = await import("../src/billing.ts");
  assert.equal(checkRevenueUrl("https://rev.example/base/"), "https://rev.example/base");
  assert.equal(checkRevenueUrl("http://localhost:8787"), "http://localhost:8787");
  assert.throws(() => checkRevenueUrl("http://rev.example"), /https/);
  assert.throws(() => checkRevenueUrl("https://u:p@rev.example"), /user name/);
  assert.throws(() => checkRevenueUrl("rev.example"), /valid URL/);
  assert.throws(() => createRevenueClient("http://rev.example"), /https/);

  const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", server], {
    env: { ...process.env, HRVST_API_TOKEN: "svc", REVENUE_URL: "http://rev.example", PORT: "0" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /REVENUE_URL must use https/);
});

test("CID_ISSUER must be https too: it receives every sign-in token", async () => {
  const { createCidVerifier } = await import("../src/cid.ts");
  assert.throws(() => createCidVerifier("http://id.example"), /CID_ISSUER must use https/);
  assert.ok(createCidVerifier("https://ru.id.example/"));
  const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", server], {
    env: { ...process.env, HRVST_API_TOKEN: "svc", CID_ISSUER: "http://id.example", PORT: "0" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /CID_ISSUER must use https/);
});

test("the real process refuses a mistyped return site with a clear message", () => {
  const server = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", server], {
    env: { ...process.env, HRVST_API_TOKEN: "svc", HRVST_BILLING: "on", HRVST_EDITION: "", HRVST_RETURN_ORIGINS: "hrvst.example", PORT: "0" },
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /refused to start: HRVST_RETURN_ORIGINS/);
});
