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

// The sign-in screen names only the providers the issuer returns right now, and only Google and Apple.
import { signInProviders } from "../src/cid.ts";

function stubIssuer(body: unknown, calls: string[], status = 200) {
  return async (input: string) => {
    calls.push(input);
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
}

test("only Google and Apple are offered, and only when the issuer lists them", async () => {
  const issuer = `https://providers-a-${Date.now()}.example.test`;
  const calls: string[] = [];
  const got = await signInProviders(issuer, stubIssuer([{ id: "google", label: "Google" }, { id: "cognito", label: "Amazon Cognito" }, { id: "apple" }], calls));
  assert.deepEqual(got, ["google", "apple"], "Cognito is dropped even when the issuer lists it");
  assert.deepEqual(calls, [`${issuer}/api/auth/providers`]);
});

test("a provider the issuer leaves out is not named, and Cognito alone names nothing", async () => {
  const issuer = `https://providers-b-${Date.now()}.example.test`;
  assert.deepEqual(await signInProviders(issuer, stubIssuer([{ id: "google" }, { id: "cognito" }], [])), ["google"]);
  const other = `https://providers-c-${Date.now()}.example.test`;
  assert.deepEqual(await signInProviders(other, stubIssuer([{ id: "cognito" }], [])), []);
});

test("an unreachable issuer, a server error or a bad reply means no provider is named", async () => {
  const down = `https://providers-d-${Date.now()}.example.test`;
  assert.deepEqual(await signInProviders(down, stubIssuer(new Error("ECONNREFUSED"), [])), []);
  const broken = `https://providers-e-${Date.now()}.example.test`;
  assert.deepEqual(await signInProviders(broken, stubIssuer({ error: "boom" }, [], 500)), []);
  const junk = `https://providers-f-${Date.now()}.example.test`;
  assert.deepEqual(await signInProviders(junk, stubIssuer("not a list", [])), []);
});

test("answers are cached, and an issuer that is not https is never asked", async () => {
  const issuer = `https://providers-g-${Date.now()}.example.test`;
  const calls: string[] = [];
  const f = stubIssuer([{ id: "google" }], calls);
  await signInProviders(issuer, f);
  await signInProviders(issuer, f);
  assert.equal(calls.length, 1, "the second call is served from the cache");
  const none: string[] = [];
  assert.deepEqual(await signInProviders("http://issuer.example.test", stubIssuer([{ id: "google" }], none)), []);
  assert.equal(none.length, 0);
});

test("calls made while the issuer is still answering share one question", async () => {
  const issuer = `https://providers-h-${Date.now()}.example.test`;
  let calls = 0;
  let answer!: (res: Response) => void;
  const slow = () => {
    calls++;
    return new Promise<Response>((resolve) => (answer = resolve));
  };
  const all = Array.from({ length: 20 }, () => signInProviders(issuer, slow));
  assert.equal(calls, 1);
  answer(new Response(JSON.stringify([{ id: "apple" }])));
  for (const got of await Promise.all(all)) assert.deepEqual(got, ["apple"]);
  assert.deepEqual(await signInProviders(issuer, slow), ["apple"]);
  assert.equal(calls, 1);
});

test("an error reply from the issuer is discarded unread", async () => {
  const issuer = `https://providers-i-${Date.now()}.example.test`;
  let cancelled = false;
  const body = new ReadableStream({ cancel: () => void (cancelled = true) });
  assert.deepEqual(await signInProviders(issuer, async () => new Response(body, { status: 502 })), []);
  assert.equal(cancelled, true);
});

test("the sign-in note in the page and script names providers only through the filtered answer", () => {
  const html = readFileSync(join(ROOT, "src/app/index.html"), "utf8");
  assert.doesNotMatch(html, /Google or Apple account/, "the page must not name providers before the answer arrives");
  const js = readFileSync(join(ROOT, "src/app/cumulus-id.js"), "utf8");
  assert.match(js, /\/v1\/sign-in\/providers/);
});
