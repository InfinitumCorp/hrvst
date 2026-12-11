import assert from "node:assert/strict";
import test from "node:test";
import { checkBatch } from "../src/usage.ts";

// A dry run of an event batch: the same name, schema and privacy rules as a real send, nothing stored.

test("a valid catalogued event is kept and a bad name is refused with a reason", () => {
  const r = checkBatch("hrvst", [
    { name: "app.open", props: { platform: "web" } },
    { name: "Not A Name!", props: {} },
  ]);
  assert.equal(r.total, 2);
  assert.equal(r.wouldAccept, 1);
  assert.deepEqual(r.wouldReject, { bad_name: 1 });
  assert.equal(r.events[0]!.ok, true);
  assert.equal(r.events[1]!.ok, false);
  assert.equal(r.events[1]!.reason, "bad_name");
});

test("a catalogued event missing a required prop reports the missing prop", () => {
  const r = checkBatch("hrvst", [{ name: "app.open", props: {} }]);
  assert.equal(r.wouldAccept, 0);
  assert.deepEqual(r.wouldReject, { missing_platform: 1 });
});

test("a generic event reports the properties the privacy lint would remove", () => {
  const r = checkBatch("hrvst", [{ name: "sheet.edit", props: { cells: 4, email: "someone@example.com" } }]);
  assert.equal(r.wouldAccept, 1);
  const [e] = r.events;
  assert.equal(e!.ok, true);
  assert.ok(e!.props && e!.props.cells === 4, "harmless properties are kept");
  assert.ok(e!.props && !("email" in e!.props), "identity properties are not kept");
  assert.ok(e!.dropped?.some((d) => d.key === "email"), "the dropped email is reported");
});

test("a dry run names what it cannot know, and an invalid app or batch is refused", () => {
  const r = checkBatch("hrvst", []);
  assert.equal(r.wouldAccept, 0);
  assert.ok(r.notes.length > 0);
  assert.throws(() => checkBatch("Bad App!", []));
  assert.throws(() => checkBatch("hrvst", "nope"), /events must be a list/);
  assert.throws(() => checkBatch("hrvst", Array.from({ length: 101 }, () => ({ name: "app.open" }))), /at most 100/);
});
