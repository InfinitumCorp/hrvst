import assert from "node:assert/strict";
import test from "node:test";
import { cleanProps, lintProps } from "../src/usage.ts";

// Privacy lint for usage event properties: every drop has a reason, and cleanProps keeps the same rules.

test("harmless scalars are kept and nothing is reported as dropped", () => {
  const { kept, dropped } = lintProps({ plan: "pro", count: 3, ratio: 0.25, beta: true });
  assert.deepEqual(kept, { plan: "pro", count: 3, ratio: 0.25, beta: true });
  assert.deepEqual(dropped, []);
});

test("identity keys are dropped with reason identity-key", () => {
  const { kept, dropped } = lintProps({ email: "x", plan: "pro" });
  assert.deepEqual(kept, { plan: "pro" });
  assert.deepEqual(dropped, [{ key: "email", reason: "identity-key" }]);
});

test("keys that do not match the property key rule are dropped with bad-key", () => {
  const { dropped } = lintProps({ "Bad Key!": 1, ok_key: 2 });
  assert.deepEqual(dropped, [{ key: "Bad Key!", reason: "bad-key" }]);
});

test("numbers: too large and too precise are reported separately", () => {
  const { kept, dropped } = lintProps({ big: 12345, precise: 3.14159, fine: 2.5, nan: Number.NaN });
  assert.deepEqual(kept, { fine: 2.5 });
  assert.deepEqual(dropped, [
    { key: "big", reason: "over-limit" },
    { key: "precise", reason: "number-too-precise" },
    { key: "nan", reason: "not-scalar" },
  ]);
});

test("text: too long, digit runs, private data and empty text each have their own reason", () => {
  const long = "a".repeat(500);
  const { kept, dropped } = lintProps({
    long,
    note: "call 5551234567 now",
    message: "reach me at someone@example.com",
    blank: "   ",
    short: "ok",
  });
  assert.deepEqual(kept, { short: "ok" });
  const reasons = Object.fromEntries(dropped.map((d) => [d.key, d.reason]));
  assert.equal(reasons.long, "text-too-long");
  assert.equal(reasons.note, "contains-digits");
  assert.equal(reasons.message, "contains-private-data");
  assert.equal(reasons.blank, "empty");
});

test("objects, arrays and null values are not scalar", () => {
  const { kept, dropped } = lintProps({ nested: { a: 1 }, list: [1, 2], nothing: null });
  assert.deepEqual(kept, {});
  assert.deepEqual(dropped.map((d) => d.reason), ["not-scalar", "not-scalar", "not-scalar"]);
});

test("a non-object payload lints to nothing", () => {
  assert.deepEqual(lintProps(null), { kept: {}, dropped: [] });
  assert.deepEqual(lintProps(["a"]), { kept: {}, dropped: [] });
  assert.deepEqual(lintProps("text"), { kept: {}, dropped: [] });
});

test("cleanProps returns the same kept properties, or undefined when nothing is left", () => {
  const raw = { plan: "pro", email: "x", big: 99999 };
  assert.deepEqual(cleanProps(raw), lintProps(raw).kept);
  assert.equal(cleanProps({ email: "x" }), undefined);
  assert.equal(cleanProps(undefined), undefined);
});
