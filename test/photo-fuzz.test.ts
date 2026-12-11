import assert from "node:assert/strict";
import test from "node:test";
import { HrvstError } from "../src/domain.ts";
import { stripPhoto } from "../src/photo.ts";

/** A JPEG segment: marker, then a length that counts itself. */
const seg = (marker: number, body: Buffer | string) => {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1");
  const head = Buffer.alloc(4);
  head[0] = 0xff;
  head[1] = marker;
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
};
const sof = (w: number, h: number) => {
  const b = Buffer.alloc(9);
  b[0] = 8;
  b.writeUInt16BE(h, 1);
  b.writeUInt16BE(w, 3);
  b[5] = 1; // one component
  b.set([1, 0x11, 0], 6);
  return seg(0xc0, b);
};
/** Structurally a JPEG (no real pixels), with metadata of every kind planted in it. */
function jpeg({ w = 640, h = 480, trailing = "" } = {}) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, "JFIF\0\x01\x02\0\0\x01\0\x01\0\0"),
    seg(0xe1, "Exif\0\0GPSLatitude 55.7558 GPSLongitude 37.6173 Canon EOS serial 12345678"),
    seg(0xe1, "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>Creator: Ivan</x:xmpmeta>"),
    seg(0xed, "Photoshop 3.0\0IPTC byline"),
    seg(0xfe, "taken at home"),
    seg(0xdb, Buffer.alloc(65, 1)),
    sof(w, h),
    seg(0xc4, Buffer.from([0x00, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x05])),
    seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]), // entropy data: a stuffed byte and a restart marker
    Buffer.from([0xff, 0xd9]),
    Buffer.from(trailing, "latin1"),
  ]);
}

const chunk = (type: string, data: Buffer | string) => {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
};
function png({ w = 32, h = 16 } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("tEXt", "Author\0Ivan Petrov"),
    chunk("eXIf", "MM\0*GPS 55.75"),
    chunk("tIME", Buffer.alloc(7)),
    chunk("sRGB", Buffer.from([0])),
    chunk("IDAT", Buffer.from([1, 2, 3, 4])),
    chunk("IEND", ""),
    Buffer.from("hidden after the end", "latin1"),
  ]);
}

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 2 ** 32;
  };
}

/** Planted metadata that must never come out of a photo HRVST accepted. */
const SECRETS = ["GPSLatitude", "Canon EOS", "Creator: Ivan", "IPTC byline", "taken at home", "Ivan Petrov", "GPS 55.75", "hidden after the end"];

test("mangled photos are refused with a 4xx HrvstError or come out clean, never a crash or a leak", () => {
  const rand = rng(1202);
  const sources = [jpeg(), png()];
  let accepted = 0;
  const started = Date.now();
  for (let i = 0; i < 4000; i++) {
    const out = Buffer.from(sources[i % 2]!);
    const kind = Math.floor(rand() * 4);
    let input: Buffer;
    if (kind === 0) input = out.subarray(0, 2 + Math.floor(rand() * (out.length - 2)));
    else if (kind === 1) {
      for (let k = 0; k < 1 + Math.floor(rand() * 6); k++) out[Math.floor(rand() * out.length)] = Math.floor(rand() * 256);
      input = out;
    } else if (kind === 2) {
      // Corrupt a length field next to a marker.
      const at = 2 + Math.floor(rand() * (out.length - 4));
      out.writeUInt16BE(Math.floor(rand() * 65536), at);
      input = out;
    } else input = Buffer.concat([out.subarray(0, Math.floor(rand() * out.length)), out]);
    let clean: ReturnType<typeof stripPhoto> | null = null;
    try {
      clean = stripPhoto(input);
    } catch (error) {
      assert.ok(error instanceof HrvstError, `round ${i}: ${error instanceof Error ? error.stack : String(error)}`);
      assert.ok(error.status >= 400 && error.status < 500, `round ${i}: status ${error.status}`);
      continue;
    }
    accepted++;
    const text = clean.bytes.toString("latin1");
    for (const secret of SECRETS) {
      if (text.includes(secret) && process.env.FUZZ_DUMP) console.log(i, kind, JSON.stringify(input.toString("latin1")), "=>", JSON.stringify(text));
      assert.ok(!text.includes(secret), `round ${i}: "${secret}" survived`);
    }
  }
  assert.ok(accepted > 0);
  assert.ok(Date.now() - started < 10_000, "no pathological slowness");
});

test("JPEG: a reserved or unknown marker segment is dropped, not copied (it can carry any metadata)", () => {
  const src = jpeg();
  const at = src.indexOf(Buffer.from([0xff, 0xed]));
  const smuggled = Buffer.from(src);
  smuggled[at + 1] = 0xbb; // APP13 (IPTC) relabelled as a reserved marker
  const out = stripPhoto(smuggled);
  assert.ok(!out.bytes.toString("latin1").includes("IPTC byline"));
  assert.ok(out.removed.includes("other metadata"));
  for (const marker of [0xc8, 0xde, 0xdf, 0xf0, 0xfd, 0x02]) {
    const s2 = Buffer.from(src);
    s2[at + 1] = marker;
    assert.ok(!stripPhoto(s2).bytes.toString("latin1").includes("IPTC byline"), marker.toString(16));
  }
});

test("bytes padded after a kept table are refused (JPEG) or the chunk dropped (PNG)", () => {
  const src = jpeg();
  const dqt = src.indexOf(Buffer.from([0xff, 0xdb]));
  const padded = Buffer.concat([src.subarray(0, dqt), Buffer.from([0xff, 0xdb, 0x00, 0x43 + 12]), src.subarray(dqt + 4, dqt + 4 + 65), Buffer.from("secret note!", "latin1"), src.subarray(dqt + 2 + 0x43)]);
  assert.throws(() => stripPhoto(padded), (e: unknown) => e instanceof HrvstError && e.status === 400);

  const p = png();
  const phys = Buffer.alloc(4 + 4 + 20 + 4);
  phys.writeUInt32BE(20, 0);
  phys.write("pHYs", 4, "latin1");
  phys.write("hidden in pHYs......", 8, "latin1");
  const iend = p.indexOf(Buffer.from("IEND", "latin1")) - 4;
  // The chunk's checksum is wrong, so it is either refused as damaged or cut out: its text never comes through.
  try {
    const out = stripPhoto(Buffer.concat([p.subarray(0, iend), phys, p.subarray(iend)]));
    assert.ok(!out.bytes.toString("latin1").includes("hidden in pHYs"));
  } catch (e) {
    assert.ok(e instanceof HrvstError && e.status === 400);
  }
});
