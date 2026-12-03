import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

// STORE-LAUNCH-RULES section 0 (2026-12-03): no product signs anyone in with Amazon Cognito.
// Sign-in is Cumulus ID only. This test fails if a Cognito sign-in path, provider entry,
// COGNITO_* setting or Amplify/Cognito dependency comes back into the shipped code.

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

// Paths that ship or run: app code, server, scripts, mobile shell, config and docs.
const SCANNED_DIRS = ["src", "scripts", "test", "examples", "docs", "mobile/www", "mobile/android/app/src", "mobile/ios/App/App"];
const SCANNED_FILES = [".env.example", "README.md", "mobile/README.md", "package.json", "mobile/package.json", "Dockerfile", ".github/workflows/ci.yml"];
// This test names the term on purpose; PROGRESS.md is the dated history log, not shipped code.
// Test files name the term on purpose (they assert it is absent); they are not shipped code.
const SKIP = new Set(["test/sign-in-providers.test.ts", "test/account-delete-in-app.test.ts", "PROGRESS.md"]);
const TEXT_EXT = /\.(ts|tsx|js|mjs|cjs|mts|html|css|json|md|xml|plist|xcprivacy|swift|java|kt|gradle|pro|txt|yml|yaml|example|sh)$/i;

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "build" || name === ".gradle") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

test("no shipped source, config or docs mention Amazon Cognito or its settings", () => {
  const files = [
    ...SCANNED_DIRS.flatMap((d) => {
      try {
        return listFiles(join(ROOT, d));
      } catch {
        return [];
      }
    }),
    ...SCANNED_FILES.map((f) => join(ROOT, f)),
  ].filter((f) => {
    const rel = relative(ROOT, f).split(sep).join("/");
    return !SKIP.has(rel) && (TEXT_EXT.test(f) || rel === ".env.example");
  });

  const hits: string[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (/cognito/i.test(text)) hits.push(relative(ROOT, file).split(sep).join("/"));
  }
  assert.deepEqual(hits, [], `Cognito must not be offered anywhere: ${hits.join(", ")}`);
});

test("the sign-in page offers Cumulus ID and no Cognito provider", () => {
  const html = readFileSync(join(ROOT, "src/app/index.html"), "utf8");
  assert.match(html, /Cumulus ID/);
  assert.doesNotMatch(html, /cognito/i);
  const js = readFileSync(join(ROOT, "src/app/cumulus-id.js"), "utf8");
  assert.doesNotMatch(js, /cognito/i);
});
