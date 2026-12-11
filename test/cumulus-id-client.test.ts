import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("../src/app/cumulus-id.js", import.meta.url), "utf8");

/** Run the sign-in script in a bare stand-in for a browser tab that has just come back from the issuer. */
function landWith(fragment: Record<string, string>, pendingState: string) {
  const session = new Map<string, string>([["cumulus-id:hrvst:pending", JSON.stringify({ verifier: "v", state: pendingState, redirect: "https://hrvst.example/", scroll: 0 })]]);
  const location = { href: `https://hrvst.example/#${new URLSearchParams(fragment)}`, search: "", hash: `#${new URLSearchParams(fragment)}`, assign() {} };
  const window: Record<string, unknown> = { dispatchEvent() {} };
  runInNewContext(SOURCE, {
    window,
    document: { currentScript: { dataset: { client: "hrvst", issuer: "https://id.example" } }, readyState: "complete", querySelectorAll: () => [] },
    sessionStorage: { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => void session.set(k, v), removeItem: (k: string) => void session.delete(k) },
    location,
    history: { replaceState() {} },
    CustomEvent: class { type: string; constructor(type: string) { this.type = type; } },
    requestAnimationFrame() {},
    scrollTo() {},
    scrollY: 0,
    atob, btoa, URL, URLSearchParams, TextEncoder, TextDecoder, crypto, Uint8Array, JSON, Date, Number, String,
  });
  return window.CumulusID as { profile(): Record<string, string> | null; token(): string | null };
}

const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

test("a Cyrillic name and email in the returned profile read correctly (UTF-8, not byte by byte)", () => {
  const profile = { cid: "cid:ivan", username: "Иван Петров", email: "иван@почта.рф" };
  const id = landWith({ cid_token: "tok-1", profile: b64url(JSON.stringify(profile)), state: "s1", expires_in: "3600" }, "s1");
  assert.equal(id.token(), "tok-1");
  assert.equal(id.profile()!.username, "Иван Петров");
  assert.equal(id.profile()!.email, "иван@почта.рф");
});

test("a returned token whose state does not match the pending sign-in is not accepted", () => {
  const id = landWith({ cid_token: "tok-2", profile: b64url(JSON.stringify({ cid: "cid:x" })), state: "other" }, "s1");
  assert.equal(id.token(), null);
});

/** Runs the sign-in button script as a page coming back from Cumulus ID with a token in the fragment. */
function returnWithProfile(profile: unknown, state = "st", expires = "3600") {
  const storage = new Map<string, string>([["cumulus-id:hrvst:pending", JSON.stringify({ verifier: "v", state, redirect: "https://hrvst.example/app/", scroll: 0 })]]);
  const sessionStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };
  const encoded = Buffer.from(JSON.stringify(profile), "utf8").toString("base64url");
  const href = `https://hrvst.example/app/#cid_token=tok&expires_in=${expires}&state=${state}&profile=${encoded}`;
  const url = new URL(href);
  const events: unknown[] = [];
  const window = { dispatchEvent: (e: { detail: unknown }) => void events.push(e.detail), CumulusID: undefined as unknown };
  runInNewContext(SOURCE, {
    document: { currentScript: { dataset: { client: "hrvst" } }, readyState: "complete", querySelectorAll: () => [] },
    location: { href, search: url.search, hash: url.hash, assign: () => assert.fail("must not navigate") },
    history: { replaceState: () => {} },
    sessionStorage,
    window,
    CustomEvent: class { detail: unknown; constructor(_t: string, init: { detail: unknown }) { this.detail = init.detail; } },
    URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, crypto,
    requestAnimationFrame: () => {},
    scrollTo: () => {},
    scrollY: 0,
  });
  return { saved: JSON.parse(storage.get("cumulus-id:hrvst") ?? "null"), events };
}

test("a profile with a Cyrillic name and non-ASCII email comes back intact after sign-in", () => {
  const profile = { cid: "cid:1", username: "ада", email: "ада@пример.рф", name: "Ада Лавлейс" };
  const { saved, events } = returnWithProfile(profile);
  assert.equal(saved.token, "tok");
  assert.deepEqual(saved.profile, profile);
  assert.deepEqual(JSON.parse(JSON.stringify(events.at(-1))), profile, "the page hears the same profile");
});

test("an ASCII profile still decodes as before", () => {
  const profile = { cid: "cid:2", username: "ada", email: "ada@example.com", name: "Ada" };
  assert.deepEqual(returnWithProfile(profile).saved.profile, profile);
});

test("an unreadable or non-positive expires_in keeps the person signed in for an hour instead of signing them out at once", () => {
  const profile = { cid: "cid:3", username: "ada" };
  for (const expires of ["soon", "-5", "0", ""]) {
    const { saved, events } = returnWithProfile(profile, "st", expires);
    assert.ok(Number.isFinite(saved.until) && saved.until > Date.now() + 3_500_000, `expires_in=${expires}`);
    assert.deepEqual(JSON.parse(JSON.stringify(events.at(-1))), profile, "the page hears the person as signed in");
  }
  const { saved } = returnWithProfile(profile, "st", "120");
  assert.ok(saved.until <= Date.now() + 120_000 && saved.until > Date.now() + 100_000);
});
