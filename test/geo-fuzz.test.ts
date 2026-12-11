import assert from "node:assert/strict";
import test from "node:test";
import { GeoDataError, geoIndexFromBuffers, parseIp } from "../src/geo.ts";
import { sampleGeoIp, sampleGeoSite } from "./geo-fixture.ts";

/** A small deterministic generator, so a failure can be replayed. */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 2 ** 32;
  };
}

test("corrupt geo datasets fail with GeoDataError (or load), never another error", () => {
  const ip = sampleGeoIp();
  const site = sampleGeoSite();
  const rand = rng(20261202);
  const mutate = (buf: Buffer) => {
    const out = Buffer.from(buf);
    const kind = Math.floor(rand() * 3);
    if (kind === 0) return out.subarray(0, Math.floor(rand() * out.length)); // truncated
    if (kind === 1) {
      for (let i = 0; i < 1 + Math.floor(rand() * 4); i++) out[Math.floor(rand() * out.length)] = Math.floor(rand() * 256);
      return out; // flipped bytes
    }
    return Buffer.concat([out, Buffer.from(Array.from({ length: 1 + Math.floor(rand() * 16) }, () => Math.floor(rand() * 256)))]); // trailing junk
  };
  let loaded = 0;
  for (let i = 0; i < 1500; i++) {
    const [a, b] = i % 2 ? [mutate(ip), site] : [ip, mutate(site)];
    try {
      const index = geoIndexFromBuffers(a, b);
      loaded++;
      // A dataset that loads must also answer lookups without throwing.
      for (const addr of ["8.8.8.8", "2001:db8::1", "10.1.2.3"]) index.countryOf(addr);
      for (const host of ["example.com", "a.b.example.ru", ""]) index.categoriesOf(host);
    } catch (error) {
      assert.ok(error instanceof GeoDataError, `round ${i}: ${error instanceof Error ? error.stack : String(error)}`);
    }
  }
  assert.ok(loaded > 0, "some mutations still load");
});

test("parseIp takes only real addresses", () => {
  for (const bad of ["", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "::1::", "1.2.3.4/8", "gggg::1"]) {
    assert.equal(parseIp(bad), null, bad);
  }
  assert.ok(parseIp("10.0.0.1"));
  assert.ok(parseIp("2001:db8::1"));
  assert.ok(parseIp("::ffff:1.2.3.4"));
});
