import assert from "node:assert/strict";
import { test } from "node:test";
import { authBucket, createAuthFailureGuard } from "../src/server.ts";

test("IPv6 failed sign-ins are counted per /64, however the address is written", () => {
  const bucket = authBucket("2001:db8:1:2::1");
  for (const same of ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:0DB8:0001:0002:0:0:0:9", "2001:db8:1:2:a:b:192.0.2.1"]) {
    assert.equal(authBucket(same), bucket, same);
  }
  assert.notEqual(authBucket("2001:db8:1:3::1"), bucket);
  assert.equal(authBucket("fe80::1%eth0"), authBucket("fe80::2"));
  assert.equal(authBucket("::1"), authBucket("::"));
});

test("IPv4 stays per address, also when mapped into IPv6; other text is kept as it is", () => {
  assert.equal(authBucket("192.0.2.7"), "192.0.2.7");
  assert.equal(authBucket("::ffff:192.0.2.7"), "192.0.2.7");
  assert.equal(authBucket("::ffff:c000:207"), "192.0.2.7");
  assert.notEqual(authBucket("::ffff:192.0.2.8"), authBucket("::ffff:192.0.2.7"));
  assert.equal(authBucket("unknown"), "unknown");
});

test("moving to another address in the same /64 does not reset the failure budget", () => {
  let t = 0;
  const guard = createAuthFailureGuard(3, () => t);
  for (const host of [1, 2, 3]) guard.fail(`2001:db8:1:2::${host}`);
  assert.equal(guard.blocked("2001:db8:1:2::4"), true);
  assert.equal(guard.blocked("2001:db8:1:3::4"), false);
  t = 60_000;
  assert.equal(guard.blocked("2001:db8:1:2::4"), false);
});
