import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// STORE-LAUNCH-RULES §2 (2026-12-03): every app with accounts has an in-app Delete account control.
// HRVST's control erases its data (same server route as "Erase my data"), then signs out. It does not
// close the Cumulus ID itself: that needs an issuer endpoint this repo does not have.

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the signed-in Your data section offers Delete account next to Erase my data", () => {
  const html = read("src/app/index.html");
  assert.match(html, /<button type="button" id="delete-account">Delete account<\/button>/);
  assert.match(html, /id="erase"/);
});

test("Delete account asks for the word 'delete', erases via the erase route, then signs out", () => {
  const js = read("src/app/app.js");
  const start = js.indexOf('$("delete-account").addEventListener');
  assert.ok(start > 0, "delete-account handler exists");
  const handler = js.slice(start, js.indexOf("const signedIn", start));
  assert.match(handler, /typed !== "delete"/, "requires typing delete");
  assert.match(handler, /api\("\/v1\/me\/erase", \{ confirm: "erase" \}\)/, "uses the server erase route");
  assert.match(handler, /signedOut\(\)/, "ends the Cumulus ID session");
  assert.doesNotMatch(handler, /cognito/i);
});

test("the new Delete account strings are translated to Russian", () => {
  const i18n = read("src/app/i18n.js");
  assert.match(i18n, /"Delete account": "Удалить аккаунт"/);
  assert.match(i18n, /"Your HRVST data is erased and you are signed out\. To close the Cumulus ID itself/);
});
