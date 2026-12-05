import assert from "node:assert/strict";
import test from "node:test";
import { UsageLedger } from "../src/usage.ts";

// A person downloads one app's usage on its own: the consent for that app and its kept events.

test("the export holds one app's consent and events and nothing from other apps", () => {
  const u = new UsageLedger();
  const now = Date.parse("2026-12-05T10:00:00Z");
  u.grant("cid:ada", "veil", now);
  u.grant("cid:ada", "cumulus-mail", now);
  u.record("cid:ada", "veil", [{ name: "connect" }, { name: "connect" }], now);
  u.record("cid:ada", "cumulus-mail", [{ name: "mail.open" }], now);
  const out = u.exportApp("cid:ada", "veil", now);
  assert.equal(out.app, "veil");
  assert.equal(out.exportedAt, "2026-12-05T10:00:00.000Z");
  assert.equal(out.consent?.app, "veil");
  assert.ok(out.events.length > 0);
  assert.ok(out.events.every((e) => e.app === "veil"), "no event from another app");
});

test("an app the person never used exports an empty file, not someone else's data", () => {
  const u = new UsageLedger();
  u.grant("cid:ada", "veil");
  u.record("cid:ada", "veil", [{ name: "connect" }]);
  const other = u.exportApp("cid:bob", "veil");
  assert.equal(other.consent, null);
  assert.deepEqual(other.events, []);
});

test("an invalid app name is refused before anything is read", () => {
  const u = new UsageLedger();
  assert.throws(() => u.exportApp("cid:ada", "Bad App!"));
});
