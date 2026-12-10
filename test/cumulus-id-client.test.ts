import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const SOURCE = readFileSync(new URL("../src/app/cumulus-id.js", import.meta.url), "utf8");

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
