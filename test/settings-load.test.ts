import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSettings } from "../src/settings.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "hrvst-settings-"));

test("loadSettings rejects JSON that is not an object", () => {
  const dir = tmp();
  for (const body of ["[]", "null", "42", '"on"']) {
    const file = path.join(dir, "s.json");
    writeFileSync(file, body);
    assert.throws(() => loadSettings(file), /must be an object/, body);
  }
});

test("loadSettings rejects an oversized file and a directory", () => {
  const dir = tmp();
  const big = path.join(dir, "big.json");
  writeFileSync(big, JSON.stringify({ geoRouting: true, pad: "x".repeat(65_000) }));
  assert.throws(() => loadSettings(big), /too large/);
  const sub = path.join(dir, "sub");
  mkdirSync(sub);
  assert.throws(() => loadSettings(sub), /not a file/);
});

test("loadSettings treats a non-true geoRouting value as off", () => {
  const dir = tmp();
  const file = path.join(dir, "s.json");
  for (const v of ['"true"', "1", "null"]) {
    writeFileSync(file, `{"geoRouting":${v}}`);
    assert.equal(loadSettings(file).geoRouting, false, v);
  }
});
