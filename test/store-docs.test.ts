// Keeps the store-facing docs and mobile scripts in step with the code they describe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("play data safety doc does not say location is never collected (approximate area is opt-in)", () => {
  const doc = read("docs/play-data-safety.md");
  assert.ok(!/Precise or approximate location/.test(doc), "doc still denies approximate location");
  assert.match(doc, /Approximate location/, "doc must list the opt-in approximate area");
  // The area is real: the web app sends shareArea and the server snaps it.
  assert.match(read("src/app/app.js"), /getCurrentPosition/);
  assert.match(read("src/domain.ts"), /export function coarseArea/);
});

test("play data safety doc states that the microphone records no audio", () => {
  const doc = read("docs/play-data-safety.md");
  assert.match(doc, /no audio is recorded or sent/);
  assert.doesNotMatch(read("src/app/app.js"), /MediaRecorder/);
});

test("mobile npm scripts point at files that exist", () => {
  const pkg = JSON.parse(read("mobile/package.json"));
  const check: string = pkg.scripts.check;
  const target = check.split(" ").find((part) => part.endsWith(".ts"));
  assert.ok(target, "check script names a .ts file");
  assert.ok(existsSync(join(root, "mobile", target)), `missing ${target} relative to mobile/`);
});

test("mobile admob manifest tells people the real apply command", () => {
  const manifest = JSON.parse(read("mobile/admob.json"));
  assert.match(manifest._comment, /npm run admob -- apply/);
  const scripts = JSON.parse(read("package.json")).scripts;
  assert.ok(scripts.admob, "root package.json has the admob script");
});
