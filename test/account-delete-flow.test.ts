import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const APP = read("src/app/app.js");
const between = (from: string, to: string) => {
  const start = APP.indexOf(from);
  const end = APP.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${from} … ${to}`);
  return APP.slice(start, end);
};
const HELPERS = between('  const DELETED_KEY = "hrvst:deleted";', "  /** beforeSignOut, when given").replace(/\/\*\*[^/]*\*\/\s*$/, "");
const HANDLER = between('    $("delete-account").addEventListener', "    const signedIn = ");

/** The app's Delete account control with its page, server and Cumulus ID replaced. */
function harness(erase: () => Promise<unknown>, typed = "delete") {
  const els: Record<string, { textContent: string; hidden: boolean; className: string; click?: () => void; addEventListener: (k: string, f: () => void) => void }> = {};
  const $ = (id: string) => (els[id] ||= { textContent: "", hidden: true, className: "", addEventListener(_k, f) { this.click = f; } });
  const stored = new Map<string, string>();
  const log: string[] = [];
  const make = new Function(
    "$", "prompt", "api", "usage", "writeQueue", "writeTemplates", "forgetSeen", "t", "window", "sessionStorage",
    `${HELPERS}\n${HANDLER}`,
  );
  make(
    $, () => typed,
    async (path: string) => { log.push(path); return erase(); },
    { clear: () => log.push("usage cleared") },
    () => log.push("queue cleared"), () => log.push("templates cleared"),
    () => log.push("seen mark removed"),
    (s: string) => s,
    { CumulusID: { signOut: () => log.push("signed out") } },
    { setItem: (k: string, v: string) => void stored.set(k, v) },
  );
  const press = async () => {
    $("delete-account").click!();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { press, $, stored, log };
}

test("a successful deletion erases, signs out and confirms, with no error shown", async () => {
  const app = harness(async () => ({}));
  await app.press();
  assert.deepEqual(app.log, ["/v1/me/erase", "usage cleared", "queue cleared", "templates cleared", "seen mark removed", "signed out"]);
  assert.equal(app.$("deleted-note").hidden, false);
  assert.match(app.$("deleted-note").textContent, /^Your HRVST data is erased and you are signed out\./);
  assert.doesNotMatch(app.$("status").className, /error/);
  assert.equal(app.stored.get("hrvst:deleted"), "1", "kept for the page that loads after the sign-out");
});

test("a failed erase says why and keeps the person signed in with their waiting captures", async () => {
  const app = harness(async () => { throw new Error("Request failed (500)"); });
  await app.press();
  assert.deepEqual(app.log, ["/v1/me/erase"]);
  assert.equal(app.$("status").textContent, "Delete account: Request failed (500)");
  assert.match(app.$("status").className, /error/);
  assert.equal(app.$("deleted-note").hidden, true);
  assert.equal(app.stored.size, 0);
});

test("anything but the word 'delete' does nothing", async () => {
  const app = harness(async () => ({}), "erase");
  await app.press();
  assert.deepEqual(app.log, []);
});

test("the note sits in the signed-out panel and the next load shows it once", () => {
  const html = read("src/app/index.html");
  const panel = html.slice(html.indexOf('<section id="signed-out"'), html.indexOf('<div id="signed-in"'));
  assert.match(panel, /id="deleted-note" class="status" role="status" hidden/);
  assert.match(APP, /sessionStorage\.getItem\(DELETED_KEY\)\) \{\n\s+sessionStorage\.removeItem\(DELETED_KEY\);\n\s+showDeletedNote\(\);/);
});

test("the activity 'seen' mark, stored under the Cumulus ID, is removed from the device", () => {
  const source = between("  const seenKey = ", "  function renderActivity");
  const stored = new Map([["hrvst:seen:cid:ada", "2026-01-01"], ["hrvst:seen:cid:bo", "2026-01-02"]]);
  const storage = { getItem: (k: string) => stored.get(k) ?? null, removeItem: (k: string) => void stored.delete(k) };
  new Function("me", "localStorage", `${source}\nforgetSeen();`)("cid:ada", storage);
  assert.deepEqual([...stored.keys()], ["hrvst:seen:cid:bo"], "only this person's mark goes");
  const blocked = { removeItem: () => { throw new Error("blocked"); } };
  assert.doesNotThrow(() => new Function("me", "localStorage", `${source}\nforgetSeen();`)("cid:ada", blocked));
});

test("Erase my data removes it too", () => {
  const handler = between('    $("erase").addEventListener', "    // STORE-LAUNCH-RULES");
  assert.match(handler, /writeTemplates\(\[\]\);\n\s+forgetSeen\(\);/);
});
