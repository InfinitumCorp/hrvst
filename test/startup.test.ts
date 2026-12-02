import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startupTokenCheck } from "../src/server.ts";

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
