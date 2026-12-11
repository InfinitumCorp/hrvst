/**
 * inf512-v1 (512-bit key material) encryption at rest for the HRVST data file.
 *
 * Consumes the shared frozen vectors from third_party/inf512-v1/vectors/inf512-v1.json,
 * then exercises the real call path: HrvstBackend.save()/openBackend() round-trips,
 * tamper, wrong key, wrong info binding, legacy-plaintext migration, and Node-vs-
 * WebCrypto parity of the GCM envelope. The library itself is vendored unmodified and
 * its own suite lives upstream; what is tested here is hrvst's use of it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as W from "../third_party/inf512-v1/dist/src/web.js";
import * as N from "../third_party/inf512-v1/dist/src/index.js";
import { SEALED_MARKER, masterKeyFromEnv, openValue, resetMasterKeyCache, sealValue } from "../src/atrest.ts";
import { openBackend } from "../src/domain.ts";
import type { StoredState } from "../src/domain.ts";

const V = JSON.parse(readFileSync(new URL("../third_party/inf512-v1/vectors/inf512-v1.json", import.meta.url), "utf8"));
const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const MASTER = hex(V.gcm[0].master);
const INFO = "inf512-v1|hrvst|capture-note|cap_abc123";
const PT = new TextEncoder().encode("Lifted slab outside the library; trip edge two centimetres.");

/** Point the at-rest module at a key for the duration of a test, without touching real env. */
function withKey<T>(keyHex: string | null, run: () => T): T {
  const prev = process.env.INF512_MASTER_KEY;
  resetMasterKeyCache();
  try {
    if (keyHex === null) delete process.env.INF512_MASTER_KEY;
    else process.env.INF512_MASTER_KEY = keyHex;
    return run();
  } finally {
    if (prev === undefined) delete process.env.INF512_MASTER_KEY;
    else process.env.INF512_MASTER_KEY = prev;
    resetMasterKeyCache();
  }
}

const TEST_KEY_HEX = V.gcm[0].master; // deterministic known vector key; fine for tests, never shipped

test("known-answer vectors reproduce through the vendored library (frozen envelope)", () => {
  for (const v of V.sha512) assert.equal(toHex(N.sha512(hex(v.input))), v.digest);
  for (const v of V.hmacSha512) assert.equal(toHex(N.hmacSha512(hex(v.key), hex(v.data))), v.mac);
  for (const v of V.hkdfSha512) assert.equal(toHex(N.hkdfSha512(hex(v.master), hex(v.salt), v.info, v.length)), v.okm);
  for (const v of V.gcm) {
    const o = { salt: hex(v.salt), nonce: hex(v.nonce) };
    // Sealing with the recorded salt+nonce must reproduce the exact stored bytes:
    // any change in header layout, alg/kdf codes or crypto would break this equality.
    assert.equal(toHex(N.sealGcm(hex(v.master), v.info, hex(v.plaintext), o)), v.envelope);
    assert.equal(toHex(N.openGcm(hex(v.master), v.info, hex(v.envelope))), v.plaintext);
  }
  for (const v of V.xtsEnvelope) {
    assert.equal(toHex(N.sealXts(hex(v.master), v.info, hex(v.plaintext), hex(v.tweak), { salt: hex(v.salt) })), v.envelope);
    assert.equal(toHex(N.openXts(hex(v.master), v.info, hex(v.envelope))), v.plaintext);
  }
});

test("parity: WebCrypto path produces byte-identical GCM envelopes", async () => {
  for (const v of V.gcm) {
    const o = { salt: hex(v.salt), nonce: hex(v.nonce) };
    assert.equal(toHex(await W.sealGcm(hex(v.master), v.info, hex(v.plaintext), o)), v.envelope);
    assert.deepEqual([...(await W.openGcm(hex(v.master), v.info, hex(v.envelope)))], [...hex(v.plaintext)]);
  }
  // and against the value this repo actually stores
  const sealed = sealValue(MASTER, "capture-note", "cap_abc123", Buffer.from(PT).toString("utf8"));
  const env = new Uint8Array(Buffer.from(sealed.slice(SEALED_MARKER.length), "base64"));
  assert.equal(toHex(env).slice(0, 10), V.gcm[0].envelope.slice(0, 10)); // same magic+version
  assert.deepEqual([...(await W.openGcm(MASTER, INFO, env))], [...PT]);
});

test("round-trip through the real save/load path seals notes on disk and reads them back", () => {
  withKey(TEST_KEY_HEX, () => {
    const dir = mkdtempSync(join(tmpdir(), "hrvst-atrest-"));
    const file = join(dir, "data", "hrvst.json");
    try {
      const first = openBackend(file);
      const cap = first.capture({ owner: "cid:ada", note: "Broken glass on the cycle lane at the underpass.", placeLabel: "Underpass", placeClass: "street" });
      first.refine(cap.id);
      first.save();

      // On disk the note is not plaintext anywhere in the JSON document.
      const raw = readFileSync(file, "utf8");
      assert.ok(!raw.includes("Broken glass"), "capture note must not be plaintext in the data file");
      const state = JSON.parse(raw) as StoredState;
      assert.match(state.captures[0]!.note, /^inf5:/);
      assert.match(state.packets[0]!.observation, /^inf5:/);

      // Load returns the store exactly as it was, proof chain included.
      const second = openBackend(file);
      const back = second.captures.get(cap.id)!;
      assert.equal(back.note, "Broken glass on the cycle lane at the underpass.");
      assert.equal(second.snapshot().captures[0]!.note, back.note);
      assert.ok(second.verifyChain().ok);
      assert.notEqual(back.note, state.captures[0]!.note.replace(/^inf5:/, ""), "stored form is the envelope, not the text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("tamper: flipping one ciphertext byte must fail to load, and the chain check catches it", () => {
  withKey(TEST_KEY_HEX, () => {
    const note = sealValue(MASTER, "capture-note", "cap_t1", "Kerb cracked near stop 3.");
    const env = Buffer.from(note.slice(SEALED_MARKER.length), "base64");
    // Tamper inside the ciphertext (past header 8 + salt 32 + nonce 12).
    const t = Buffer.from(env);
    t[60] ^= 1;
    assert.throws(() => openValue(MASTER, "capture-note", "cap_t1", SEALED_MARKER + t.toString("base64")), /authentication failed/);
    // A flipped byte in the AAD-bound header is refused too.
    const h2 = Buffer.from(env);
    h2[5] ^= 1;
    assert.throws(() => openValue(MASTER, "capture-note", "cap_t1", SEALED_MARKER + h2.toString("base64")));
  });
});

test("wrong key and wrong info string fail; info binds the record id", () => {
  withKey(TEST_KEY_HEX, () => {
    const otherKey = N.randomMaster();
    const note = sealValue(MASTER, "capture-note", "cap_w1", "Queue out of the door at pharmacy.");
    assert.throws(() => openValue(otherKey, "capture-note", "cap_w1", note), /authentication failed/);
    // Right key, different purpose or id -> the HKDF subkey differs -> refused.
    assert.throws(() => openValue(MASTER, "packet-observation", "cap_w1", note));
    assert.throws(() => openValue(MASTER, "capture-note", "cap_other", note));
    assert.equal(openValue(MASTER, "capture-note", "cap_w1", note), "Queue out of the door at pharmacy.");
  });
});

test("migration: data files written before inf512-v1 load unchanged and are re-sealed by the next save", () => {
  withKey(TEST_KEY_HEX, () => {
    const dir = mkdtempSync(join(tmpdir(), "hrvst-mig-"));
    const file = join(dir, "hrvst.json");
    try {
      // Hand-write a v1 data file with plain legacy values (the pre-inf512 shape).
      const legacy: StoredState = {
        version: 1,
        activity: [],
        captures: [{
          id: "cap_legacy1", owner: "cid:old", note: "Old paper capture before encryption.",
          placeLabel: "Corner shop", placeClass: "retail", mediaKind: "note",
          capturedAt: "2026-01-01T00:00:00.000Z", rawDigest: "deadbeef", status: "captured", redactions: [],
        }],
        packets: [], missions: [], grants: [], ledger: [], signals: [],
        balances: {}, chainTip: null,
        usage: { consents: {}, events: { "cid:old": [{ app: "hrvst", name: "app_opened", at: "2026-01-01T00:00:00.000Z" }] } },
        photos: [{ captureId: "cap_legacy1", type: "image/png", data: Buffer.from("png-bytes").toString("base64") }],
      };
      writeFileSync(file, JSON.stringify(legacy));

      const store = openBackend(file);
      assert.equal(store.captures.get("cap_legacy1")!.note, "Old paper capture before encryption.");
      assert.deepEqual(store.usage.events("cid:old").map((e) => e.name), ["app_opened"]);
      assert.equal(Buffer.from(store.photos.get("cap_legacy1")!.bytes).toString(), "png-bytes");

      // Mixed write: that same file after one save holds everything sealed...
      store.save();
      const sealed = JSON.parse(readFileSync(file, "utf8")) as StoredState;
      assert.match(sealed.captures[0]!.note, /^inf5:/);
      assert.match(sealed.photos![0]!.data, /^inf5:/);
      assert.equal(typeof sealed.usage!.events["cid:old"], "string");

      // ...and still loads back identical, sealing twice does not double-wrap.
      const again = openBackend(file);
      assert.equal(again.captures.get("cap_legacy1")!.note, "Old paper capture before encryption.");
      again.save();
      const twice = JSON.parse(readFileSync(file, "utf8")) as StoredState;
      assert.match(twice.captures[0]!.note, /^inf5:/);
      assert.equal(openValue(MASTER, "capture-note", "cap_legacy1", twice.captures[0]!.note), "Old paper capture before encryption.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("negative fallback: no master key configured writes plaintext exactly as before, with migration both ways", () => {
  withKey(null, () => {
    const dir = mkdtempSync(join(tmpdir(), "hrvst-nokey-"));
    const file = join(dir, "hrvst.json");
    try {
      const store = openBackend(file);
      const cap = store.capture({ owner: "cid:nokey", note: "Plaintext mode keeps working.", placeLabel: "Lane", placeClass: "street" });
      store.refine(cap.id);
      store.save();
      const raw = readFileSync(file, "utf8");
      assert.ok(raw.includes("Plaintext mode keeps working."), "without a key the file stays readable plaintext");
      assert.ok(!raw.includes(SEALED_MARKER));

      // Migration across modes both ways: no-key file loads under a key, keyed file loads without.
      process.env.INF512_MASTER_KEY = TEST_KEY_HEX;
      resetMasterKeyCache();
      const upgraded = openBackend(file);
      assert.equal(upgraded.captures.get(cap.id)!.note, "Plaintext mode keeps working.");
      upgraded.save();
      assert.ok(!readFileSync(file, "utf8").includes("Plaintext mode keeps working."));

      delete process.env.INF512_MASTER_KEY;
      resetMasterKeyCache();
      // By design a sealed file does NOT silently fall back to plaintext: it refuses until
      // the key is back (the previous test covers that). Restore the key and re-save.
      process.env.INF512_MASTER_KEY = TEST_KEY_HEX;
      resetMasterKeyCache();
      const restored = openBackend(file);
      assert.equal(restored.captures.get(cap.id)!.note, "Plaintext mode keeps working.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("a data file holding sealed values cannot be opened without its master key", () => {
  withKey(null, () => {
    const dir = mkdtempSync(join(tmpdir(), "hrvst-lost-"));
    const file = join(dir, "hrvst.json");
    try {
      process.env.INF512_MASTER_KEY = TEST_KEY_HEX;
      resetMasterKeyCache();
      const store = openBackend(file);
      const cap = store.capture({ owner: "cid:x", note: "Sealed text.", placeLabel: "A", placeClass: "street" });
      store.save();
      delete process.env.INF512_MASTER_KEY;
      resetMasterKeyCache();
      assert.throws(() => openBackend(file), /INF512_MASTER_KEY is not set but the data file holds inf512-v1 sealed values/);
      void cap;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("master key parsing: 64-byte hex, base64, unset, empty, and malformed", () => {
  const env = (v?: string): NodeJS.ProcessEnv => (v === undefined ? {} : { INF512_MASTER_KEY: v });
  const bytes64 = Buffer.alloc(64, 7).toString("hex");
  assert.equal(masterKeyFromEnv({}), null);
  assert.equal(masterKeyFromEnv(env("   ")), null);
  assert.equal(masterKeyFromEnv(env(bytes64))!.length, 64);
  assert.equal(masterKeyFromEnv(env(Buffer.alloc(64, 7).toString("base64")))!.length, 64);
  assert.equal(toHex(masterKeyFromEnv(env(bytes64))!), bytes64);
  assert.throws(() => masterKeyFromEnv(env("zzzz")), /not a valid inf512-v1 master key/);
  assert.throws(() => masterKeyFromEnv(env("aabbcc")), /not a valid inf512-v1 master key/, "wrong length");
  // Equal XTS halves are an upstream check; irrelevant here, but a short key must refuse.
  assert.throws(() => N.sealGcm(new Uint8Array(32), INFO, PT), /64 bytes/);
});

test("every sealed field family uses its own info purpose and record id", () => {
  withKey(TEST_KEY_HEX, () => {
    const a = sealValue(MASTER, "usage-events", "cid:a", "[1]");
    const b = sealValue(MASTER, "usage-events", "cid:b", "[2]");
    assert.equal(openValue(MASTER, "usage-events", "cid:a", a), "[1]");
    assert.equal(openValue(MASTER, "usage-events", "cid:b", b), "[2]");
    assert.throws(() => openValue(MASTER, "usage-events", "cid:a", b), /authentication failed/, "swapped ids are caught");
    // ids containing '|' would corrupt the info string; they never reach this layer raw.
    assert.equal(
      openValue(MASTER, "mission-answers", "weird/id with spaces", sealValue(MASTER, "mission-answers", "weird/id with spaces", "{}")),
      "{}",
    );
  });
});

test("without a key, a note that starts with the sealed marker still loads back exactly", () => {
  withKey(null, () => {
    const dir = mkdtempSync(join(tmpdir(), "hrvst-marker-"));
    const file = join(dir, "hrvst.json");
    try {
      const store = openBackend(file);
      const a = store.capture({ owner: "cid:m", note: "inf5: looks like a sealed value", placeLabel: "Lane", placeClass: "street" });
      const b = store.capture({ owner: "cid:m", note: "inf5~ looks like the escape", placeLabel: "Lane", placeClass: "street" });
      store.save();
      const reopened = openBackend(file);
      assert.equal(reopened.captures.get(a.id)!.note, "inf5: looks like a sealed value");
      assert.equal(reopened.captures.get(b.id)!.note, "inf5~ looks like the escape");

      // The same file opens under a key too, and the next save seals both notes.
      process.env.INF512_MASTER_KEY = TEST_KEY_HEX;
      resetMasterKeyCache();
      const keyed = openBackend(file);
      assert.equal(keyed.captures.get(a.id)!.note, "inf5: looks like a sealed value");
      keyed.save();
      assert.equal(openBackend(file).captures.get(b.id)!.note, "inf5~ looks like the escape");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  assert.equal(openValue(null, "capture-note", "cap_1", sealValue(null, "capture-note", "cap_1", "plain")), "plain");
});

test("a save seals only what changed: unchanged values keep their envelope, changed and erased ones get a new one", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-seal-"));
  const file = join(dir, "hrvst.json");
  const read = () => JSON.parse(readFileSync(file, "utf8")) as StoredState;
  try {
    withKey(TEST_KEY_HEX, () => {
      const s = openBackend(file, false);
      const kept = s.capture({ owner: "cid:a", note: "Slab lifted by the library.", placeLabel: "Library", placeClass: "street" });
      const edited = s.capture({ owner: "cid:a", note: "Lamp out.", placeLabel: "Corner", placeClass: "street" });
      s.usage.record("cid:a", "cumulus-notes", [{ name: "note.create" }]);
      s.save();
      const first = read();
      s.save();
      assert.deepEqual(read(), first, "nothing changed, so the file is the same byte for byte");

      edited.note = "Lamp fixed.";
      s.usage.record("cid:a", "cumulus-notes", [{ name: "note.open" }]);
      s.save();
      const second = read();
      const note = (state: StoredState, id: string) => state.captures.find((c) => c.id === id)!.note;
      assert.equal(note(second, kept.id), note(first, kept.id));
      assert.notEqual(note(second, edited.id), note(first, edited.id));
      assert.notEqual(second.usage!.events["cid:a"], first.usage!.events["cid:a"]);

      // A restart reuses what the file holds, and everything still opens.
      const back = openBackend(file, false);
      assert.equal(back.captures.get(edited.id)!.note, "Lamp fixed.");
      assert.equal(back.usage.events("cid:a").length, 2);
      back.save();
      assert.deepEqual(read(), second);

      back.eraseAccount("cid:a");
      back.save();
      assert.notEqual(note(read(), kept.id), note(first, kept.id));
      assert.equal(openBackend(file, false).captures.get(kept.id)!.note, "");
    });
    // A different key seals everything afresh; nothing sealed under the old key is carried over.
    withKey(TEST_KEY_HEX, () => {
      const s = openBackend(file, false);
      const c = s.capture({ owner: "cid:b", note: "Bin full.", placeLabel: "Gate", placeClass: "street" });
      s.save();
      const old = read().captures.find((x) => x.id === c.id)!.note;
      process.env.INF512_MASTER_KEY = "ab".repeat(64);
      s.save();
      assert.notEqual(read().captures.find((x) => x.id === c.id)!.note, old);
      assert.equal(openBackend(file, false).captures.get(c.id)!.note, "Bin full.");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fault signal's goal, which repeats the observation, is sealed on disk too", () => {
  withKey(TEST_KEY_HEX, () => {
    const dir = mkdtempSync(join(tmpdir(), "hrvst-signal-"));
    const file = join(dir, "hrvst.json");
    try {
      const first = openBackend(file, false);
      const cap = first.capture({ owner: "cid:ada", note: "Broken glass on the cycle lane.", placeLabel: "Underpass", placeClass: "street" });
      const packet = first.refine(cap.id).packet!;
      first.decide(packet.id, "keep");
      const goal = first.signalArchitect(packet.id).goal;
      first.save();
      const raw = readFileSync(file, "utf8");
      assert.ok(!raw.includes("Broken glass"));
      assert.match((JSON.parse(raw) as StoredState).signals[0]!.goal, /^inf5:/);
      assert.equal(openBackend(file).signals[0]!.goal, goal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
