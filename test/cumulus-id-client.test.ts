import assert from "node:assert/strict";
import test from "node:test";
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
