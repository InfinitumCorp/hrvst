import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import type { AddressInfo } from "node:net";
import { HrvstBackend, getBackend } from "../src/domain.ts";
import { decodePhoto, PHOTO_MAX_BYTES, stripPhoto } from "../src/photo.ts";
import { createHrvstServer } from "../src/server.ts";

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
/** A Huffman table: class and id, 16 code counts (one code of length 1) and its one value. */
const dht = seg(0xc4, Buffer.from([0x00, 1, ...new Array(15).fill(0), 0x00]));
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
    dht,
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

test("JPEG: EXIF, GPS, XMP, IPTC, comments and trailing bytes are cut; the picture stays", () => {
  const src = jpeg({ trailing: "zip archive hidden here" });
  const out = stripPhoto(src);
  assert.equal(out.type, "image/jpeg");
  assert.deepEqual([out.width, out.height], [640, 480]);
  assert.deepEqual(out.removed, ["EXIF or XMP", "IPTC", "comment", "trailing data"]);
  const text = out.bytes.toString("latin1");
  for (const gone of ["Exif", "GPS", "Canon", "xmpmeta", "Ivan", "IPTC", "at home", "zip archive"]) assert.ok(!text.includes(gone), gone);
  assert.ok(text.includes("JFIF"), "APP0 stays");
  assert.ok(out.bytes.includes(Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])), "the image data is untouched");
  assert.deepEqual([...out.bytes.subarray(-2)], [0xff, 0xd9]);
  assert.deepEqual(stripPhoto(out.bytes).removed, [], "stripping twice finds nothing more");
});

test("PNG: text, EXIF, time chunks and trailing bytes are cut", () => {
  const out = stripPhoto(png());
  assert.equal(out.type, "image/png");
  assert.deepEqual([out.width, out.height], [32, 16]);
  assert.deepEqual(out.removed, ["EXIF or XMP", "text", "time", "trailing data"]);
  const text = out.bytes.toString("latin1");
  for (const gone of ["tEXt", "Ivan", "eXIf", "GPS", "tIME", "hidden"]) assert.ok(!text.includes(gone), gone);
  for (const kept of ["IHDR", "sRGB", "IDAT", "IEND"]) assert.ok(text.includes(kept), kept);
});

test("anything that is not a sound JPEG or PNG is refused", () => {
  assert.throws(() => stripPhoto(Buffer.from("GIF89a....")), /JPEG or PNG/);
  assert.throws(() => stripPhoto(Buffer.from("<svg onload=alert(1)>")), /JPEG or PNG/);
  assert.throws(() => stripPhoto(jpeg().subarray(0, 60)), /damaged/);
  assert.throws(() => stripPhoto(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd9])])), /damaged/, "no frame, no size");
  assert.throws(() => stripPhoto(jpeg({ w: 5000 })), /4096 pixels/);
  assert.throws(() => stripPhoto(png({ w: 0 })), /damaged/);
  assert.throws(() => stripPhoto(Buffer.alloc(PHOTO_MAX_BYTES + 1, 0xff)), /too large/);
  assert.throws(() => decodePhoto("not base64!"), /base64/);
  assert.throws(() => decodePhoto(42), /base64/);
  assert.deepEqual(decodePhoto(`data:image/png;base64,${Buffer.from("ab").toString("base64")}`), Buffer.from("ab"));
});

test("a photo joins a capture before refining, travels with the packet and survives a restart", () => {
  const s = new HrvstBackend();
  const cap = s.capture({ owner: "cid:a", note: "Cracked bollard at the crossing.", placeLabel: "Crossing", placeClass: "street" });
  const photo = stripPhoto(jpeg());
  assert.throws(() => s.addPhoto(cap.id, photo, false, "cid:a"), /no face, number plate or readable screen/);
  assert.throws(() => s.addPhoto(cap.id, photo, true, "cid:b"), /owner/);
  s.addPhoto(cap.id, photo, true, "cid:a");
  assert.equal(cap.photo!.digest, createHash("sha256").update(photo.bytes).digest("hex"));
  assert.deepEqual(cap.photo!.removed, ["EXIF or XMP", "IPTC", "comment"]);

  const plain = s.capture({ owner: "cid:a", note: "Cracked bollard at the crossing.", placeLabel: "Crossing 2", placeClass: "street" });
  const packet = s.refine(cap.id).packet!;
  const without = s.refine(plain.id).packet!;
  assert.equal(packet.photo!.digest, cap.photo!.digest);
  assert.equal(packet.quality, Math.round((without.quality + 0.02) * 100) / 100, "a photo adds a little quality");
  assert.throws(() => s.addPhoto(cap.id, photo, true, "cid:a"), /before the capture is refined/);
  assert.throws(() => s.removePhoto(cap.id, "cid:a"), /delete the packet/);

  s.decide(packet.id, "list", 30, "cid:a");
  s.decide(without.id, "list", 30, "cid:a");
  assert.deepEqual(s.market({ withPhoto: true }).map((l) => [l.id, l.hasPhoto]), [[packet.id, true]]);

  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.deepEqual(back.photoOfCapture(cap.id, "cid:a").bytes, photo.bytes);
});

test("restricted places take no photo; a removed photo is gone; erasing keeps only what a buyer paid for", () => {
  const s = new HrvstBackend();
  const home = s.capture({ owner: "cid:a", note: "Damp patch on the ceiling.", placeLabel: "Flat", placeClass: "home_interior" });
  assert.throws(() => s.addPhoto(home.id, stripPhoto(jpeg()), true, "cid:a"), /restricted place/);

  const draft = s.capture({ owner: "cid:a", note: "Graffiti on the underpass.", placeLabel: "Underpass", placeClass: "street" });
  s.addPhoto(draft.id, stripPhoto(png()), true, "cid:a");
  s.removePhoto(draft.id, "cid:a");
  assert.equal(draft.photo, undefined);
  assert.throws(() => s.photoOfCapture(draft.id, "cid:a"), /no photo/);

  s.credit("cid:buyer", 500, "top up");
  const sold = s.capture({ owner: "cid:a", note: "Broken street light on the corner.", placeLabel: "Corner", placeClass: "street" });
  s.addPhoto(sold.id, stripPhoto(jpeg()), true, "cid:a");
  const soldPacket = s.refine(sold.id).packet!;
  s.decide(soldPacket.id, "list", 20, "cid:a");
  const grant = s.license(soldPacket.id, "cid:buyer");
  const unsold = s.capture({ owner: "cid:a", note: "Bench missing a slat.", placeLabel: "Square", placeClass: "street" });
  s.addPhoto(unsold.id, stripPhoto(jpeg()), true, "cid:a");

  assert.equal(s.exportFor("cid:a").photos.length, 2, "the export carries the person's photo files");
  assert.throws(() => s.photoOfGrant(grant.id, "cid:stranger"), /licensee/);
  assert.equal(s.photoOfGrant(grant.id, "cid:buyer").type, "image/jpeg");

  s.eraseAccount("cid:a");
  assert.equal(s.photoOfGrant(grant.id, "cid:buyer").type, "image/jpeg", "the buyer keeps the photo they paid for");
  assert.equal(s.photos.has(unsold.id), false, "the unsold photo is gone");
  assert.equal(s.captures.get(sold.id)!.photo, undefined, "nothing about it stays on the erased capture");
  assert.equal(s.exportFor("cid:a").photos.length, 0);
});

test("the photo API: upload strips, only the owner and the licensee can fetch, images are sandboxed", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const auth = { authorization: "Bearer svc", "content-type": "application/json" };
  try {
    const cap = await (await fetch(`${base}/v1/captures`, { method: "POST", headers: auth, body: JSON.stringify({ owner: "cid:ph", note: "Pothole by the bus stop.", placeLabel: "Bus stop", placeClass: "street" }) })).json();
    const upload = (body: unknown) => fetch(`${base}/v1/captures/${cap.id}/photo`, { method: "POST", headers: auth, body: JSON.stringify(body) });
    const image = `data:image/jpeg;base64,${jpeg({ trailing: "secret" }).toString("base64")}`;
    assert.equal((await upload({ image })).status, 400, "the confirmation is required");
    assert.equal((await upload({ image: Buffer.from("GIF89a").toString("base64"), confirmClear: true })).status, 400);
    const made = await upload({ image, confirmClear: true });
    assert.equal(made.status, 201);
    const withPhoto = await made.json();
    assert.deepEqual(withPhoto.photo.removed, ["EXIF or XMP", "IPTC", "comment", "trailing data"]);

    const got = await fetch(`${base}/v1/captures/${cap.id}/photo`, { headers: auth });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/jpeg");
    assert.equal(got.headers.get("cache-control"), "no-store");
    assert.match(got.headers.get("content-security-policy") ?? "", /sandbox/);
    const bytes = Buffer.from(await got.arrayBuffer());
    assert.equal(createHash("sha256").update(bytes).digest("hex"), withPhoto.photo.digest);
    assert.ok(!bytes.toString("latin1").includes("GPS"));

    assert.equal(getBackend().captures.get(cap.id)!.photo!.width, 640);
    assert.equal((await fetch(`${base}/v1/market?withPhoto=1`, { headers: auth })).status, 200);
    const removed = await fetch(`${base}/v1/captures/${cap.id}/photo`, { method: "DELETE", headers: auth });
    assert.equal(removed.status, 200);
    assert.equal((await fetch(`${base}/v1/captures/${cap.id}/photo`, { headers: auth })).status, 404);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("JPEG: a JFIF or JFXX thumbnail is cut and a plain JFIF header is kept", () => {
  const thumbPixels = Buffer.from("THUMB-UNCROPPED-PIXELS".padEnd(2 * 2 * 3, "x").slice(0, 12), "latin1");
  const src = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.concat([Buffer.from("JFIF\0\x01\x02\0\0\x01\0\x01\x02\x02", "latin1"), thumbPixels])),
    seg(0xe0, "JFXX\0\x10JFXX-THUMBNAIL-JPEG"),
    seg(0xee, "Adobe\0\x64\0\0\0\0\x01"),
    seg(0xee, "NotAdobe hidden text"),
    seg(0xdb, Buffer.alloc(65, 1)),
    sof(320, 200),
    dht,
    seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x12, 0x34]),
    Buffer.from([0xff, 0xd9]),
  ]);
  const out = stripPhoto(src);
  const text = out.bytes.toString("latin1");
  assert.ok(!text.includes("THUMB"), "the JFIF thumbnail pixels are gone");
  assert.ok(!text.includes("JFXX"), "the JFXX thumbnail segment is gone");
  assert.ok(!text.includes("NotAdobe"), "an APP14 that is not Adobe's is metadata");
  assert.ok(text.includes("Adobe"), "the Adobe colour transform stays");
  const app0 = out.bytes.subarray(2, 20);
  assert.deepEqual([...app0.subarray(0, 4)], [0xff, 0xe0, 0x00, 16], "one JFIF header of 16 bytes");
  assert.equal(app0.toString("latin1", 4, 9), "JFIF\0");
  assert.deepEqual([app0[16], app0[17]], [0, 0], "no thumbnail size");
  assert.ok(out.removed.includes("thumbnail"));
  assert.equal(out.width, 320);
});

test("JPEG: data under reserved extension markers (0xF0-0xFD) is cut", () => {
  const src = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, "JFIF\0\x01\x02\0\0\x01\0\x01\0\0"),
    seg(0xf1, "HIDDEN-IN-JPG1 GPS 55.75"),
    seg(0xfd, "HIDDEN-IN-JPG13"),
    seg(0xdb, Buffer.alloc(65, 1)),
    sof(100, 50),
    dht,
    seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x12, 0x34]),
    Buffer.from([0xff, 0xd9]),
  ]);
  const out = stripPhoto(src);
  assert.ok(!out.bytes.toString("latin1").includes("HIDDEN"));
  assert.ok(out.removed.includes("other metadata"));
  assert.equal(out.height, 50);
});

test("JPEG: data under reserved markers (0x02-0xBF, 0xC8) is cut", () => {
  const src = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0x02, "HIDDEN-RES02 GPS 55.75"),
    seg(0xbf, "HIDDEN-RESBF"),
    seg(0xc8, "HIDDEN-JPG"),
    seg(0xdb, Buffer.alloc(65, 1)),
    sof(100, 50),
    dht,
    seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x12, 0x34]),
    Buffer.from([0xff, 0xd9]),
  ]);
  const out = stripPhoto(src);
  assert.ok(!out.bytes.toString("latin1").includes("HIDDEN"));
  assert.ok(out.removed.includes("other metadata"));
  assert.equal(out.width, 100);
});

test("JPEG: data under DNL, DHP and EXP (0xDC, 0xDE, 0xDF) is cut; a restart interval of the wrong size is refused", () => {
  const src = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xde, "HIDDEN-DHP GPS 55.75"),
    seg(0xdf, "HIDDEN-EXP"),
    seg(0xdb, Buffer.alloc(65, 1)),
    sof(100, 50),
    dht,
    seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x12, 0x34]),
    seg(0xdc, Buffer.concat([Buffer.from([0, 50]), Buffer.from("HIDDEN-DNL")])),
    Buffer.from([0xff, 0xd9]),
  ]);
  const out = stripPhoto(src);
  assert.ok(!out.bytes.toString("latin1").includes("HIDDEN"));
  assert.ok(out.removed.includes("other metadata"));
  assert.equal(out.height, 50);

  const withDri = (dri: Buffer) => Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xdd, dri),
    sof(100, 50),
    seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
    Buffer.from([0x12, 0x34]),
    Buffer.from([0xff, 0xd9]),
  ]);
  assert.equal(stripPhoto(withDri(Buffer.from([0, 8]))).width, 100);
  assert.throws(() => stripPhoto(withDri(Buffer.from("\0\x08HIDDEN-DRI", "latin1"))), /damaged/);
});

test("PNG: CRCs are written afresh; oversized, repeated or late ancillary chunks are cut; a bad palette is refused", () => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(20, 0);
  ihdr.writeUInt32BE(10, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  /** A chunk whose CRC field carries 4 chosen bytes instead of the real CRC. */
  const hiding = (type: string, data: Buffer | string, crc: string) =>
    Buffer.concat([chunk(type, data).subarray(0, -4), Buffer.from(crc, "latin1")]);
  const pngOf = (...middle: Buffer[]) => Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...middle,
    chunk("IEND", ""),
  ]);
  const src = pngOf(
    chunk("gAMA", Buffer.concat([Buffer.from([0, 1, 0x86, 0xa0]), Buffer.from("HIDDEN-GAMA")])),
    chunk("sRGB", Buffer.from([0])),
    chunk("sRGB", Buffer.from("H")), // a second copy
    hiding("IDAT", Buffer.from([1, 2]), "HID1"),
    hiding("IDAT", Buffer.from([3, 4]), "HID2"),
    chunk("pHYs", Buffer.alloc(9)), // after the image data: viewers ignore it
  );
  const out = stripPhoto(src);
  const text = out.bytes.toString("latin1");
  for (const gone of ["HIDDEN", "HID1", "HID2", "gAMA", "pHYs"]) assert.ok(!text.includes(gone), gone);
  assert.equal(text.split("sRGB").length - 1, 1, "one sRGB stays");
  assert.ok(out.removed.includes("other metadata"));
  // Every kept chunk carries its real CRC-32.
  for (let i = 8; i < out.bytes.length;) {
    const length = out.bytes.readUInt32BE(i);
    const want = crc32(out.bytes.subarray(i + 4, i + 8 + length)) >>> 0;
    assert.equal(out.bytes.readUInt32BE(i + 8 + length), want, out.bytes.toString("latin1", i + 4, i + 8));
    i += 12 + length;
  }
  assert.deepEqual(stripPhoto(out.bytes).removed, [], "stripping twice finds nothing more");
  assert.ok(stripPhoto(out.bytes).bytes.equals(out.bytes), "stripping twice changes nothing");

  assert.throws(() => stripPhoto(pngOf(chunk("IHDR", ihdr), chunk("IDAT", Buffer.from([1])))), /damaged/);
  assert.throws(() => stripPhoto(pngOf(chunk("PLTE", "HIDDEN-PLTE"), chunk("IDAT", Buffer.from([1])))), /damaged/);
  assert.equal(stripPhoto(pngOf(chunk("PLTE", Buffer.alloc(6)), chunk("IDAT", Buffer.from([1])))).width, 20);
});

test("erasing an account keeps the photo of a packet a buyer licensed, even after the packet expired", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 500, "top up");
  const cap = s.capture({ owner: "cid:a", note: "Cracked bollard at the crossing.", placeLabel: "Crossing", placeClass: "street" });
  const photo = stripPhoto(jpeg());
  s.addPhoto(cap.id, photo, true, "cid:a");
  const packet = s.refine(cap.id, false, "cid:a").packet!;
  s.decide(packet.id, "list", 30, "cid:a");
  const grant = s.license(packet.id, "cid:buyer");
  s.sweep(Date.now() + 181 * 24 * 60 * 60 * 1000);
  assert.equal(packet.status, "retired", "the packet passed its sale window");
  s.eraseAccount("cid:a");
  assert.deepEqual(s.photoOfGrant(grant.id, "cid:buyer").bytes, photo.bytes, "the buyer still has the photo they paid for");
  assert.equal(cap.note, "", "the owner's own capture is still erased");
});

test("JPEG: frame, scan and table segments longer than what they hold are refused", () => {
  const sos = seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
  const make = (parts: { dqt?: Buffer; frame?: Buffer; huff?: Buffer; scan?: Buffer }) => Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    parts.dqt ?? seg(0xdb, Buffer.alloc(65, 1)),
    parts.frame ?? sof(100, 50),
    parts.huff ?? dht,
    parts.scan ?? sos,
    Buffer.from([0x12, 0x34]),
    Buffer.from([0xff, 0xd9]),
  ]);
  const plain = stripPhoto(make({}));
  assert.equal(plain.width, 100);
  assert.equal(plain.height, 50);
  // Two quantization tables (8-bit and 16-bit) and two Huffman tables in one segment each are fine.
  const twoDqt = seg(0xdb, Buffer.concat([Buffer.from([0x00]), Buffer.alloc(64, 1), Buffer.from([0x11]), Buffer.alloc(128, 1)]));
  const twoDht = seg(0xc4, Buffer.from([0x00, 1, ...new Array(15).fill(0), 0x00, 0x10, 0, 2, ...new Array(14).fill(0), 0x01, 0x02]));
  assert.equal(stripPhoto(make({ dqt: twoDqt, huff: twoDht })).width, 100);

  const hidden = Buffer.from("HIDDEN GPS 55.75", "latin1");
  const sofBody = sof(100, 50).subarray(4);
  for (const parts of [
    { dqt: seg(0xdb, Buffer.concat([Buffer.alloc(65, 1), hidden])) },
    { dqt: seg(0xdb, Buffer.concat([Buffer.from([0x20]), Buffer.alloc(64, 1)])) },
    { huff: seg(0xc4, Buffer.concat([dht.subarray(4), hidden])) },
    { huff: seg(0xc4, Buffer.from([0x00, 1, 0])) },
    { frame: seg(0xc0, Buffer.concat([sofBody, hidden])) },
    { scan: seg(0xda, Buffer.concat([Buffer.from([1, 1, 0, 0, 0x3f, 0]), hidden])) },
  ]) {
    assert.throws(() => stripPhoto(make(parts)), /damaged/, JSON.stringify(Object.keys(parts)));
  }
});

test("data hidden in a PNG end chunk, or under JPEG markers that start no segment, is refused", () => {
  const good = png();
  const end = chunk("IEND", Buffer.alloc(0));
  const at = good.indexOf(end);
  assert.ok(at > 0);
  assert.throws(() => stripPhoto(Buffer.concat([good.subarray(0, at), chunk("IEND", "SECRET-GPS 55.75,37.61")])), /JPEG or PNG|photo/i);
  const picture = jpeg();
  for (const marker of [0x00, 0xd8]) {
    const hidden = Buffer.concat([picture.subarray(0, 2), seg(marker, "SECRET-GPS 55.75,37.61"), picture.subarray(2)]);
    assert.throws(() => stripPhoto(hidden), /JPEG or PNG|photo/i, `marker ${marker}`);
  }
});

test("PNG: transparency, background and bit-depth chunks must fit the colour type; a stray palette is cut", () => {
  const pngOf = (colour: number, ...middle: Buffer[]) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(20, 0);
    ihdr.writeUInt32BE(10, 4);
    ihdr.set([8, colour, 0, 0, 0], 8);
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      ...middle,
      chunk("IEND", ""),
    ]);
  };
  const idat = chunk("IDAT", Buffer.from([1]));
  const kept = (src: Buffer) => stripPhoto(src).bytes.toString("latin1");
  const hidden = (n: number) => Buffer.from("HIDDEN-".padEnd(n, "x"), "latin1");

  // Colour without alpha: tRNS is one 6-byte colour, bKGD 6 bytes, sBIT 3.
  const rgb = kept(pngOf(2, chunk("tRNS", hidden(200)), chunk("bKGD", hidden(1)), chunk("sBIT", hidden(4)), idat));
  for (const gone of ["tRNS", "bKGD", "sBIT", "HIDDEN"]) assert.ok(!rgb.includes(gone), gone);
  const rgbOk = kept(pngOf(2, chunk("sBIT", Buffer.alloc(3)), chunk("tRNS", Buffer.alloc(6)), chunk("bKGD", Buffer.alloc(6)), idat));
  for (const stays of ["tRNS", "bKGD", "sBIT"]) assert.ok(rgbOk.includes(stays), stays);

  // An image with an alpha channel has no tRNS; grey with alpha has a 2-byte bKGD.
  const rgba = kept(pngOf(6, chunk("tRNS", Buffer.alloc(6)), chunk("bKGD", Buffer.alloc(2)), idat));
  assert.ok(!rgba.includes("tRNS") && !rgba.includes("bKGD"));
  assert.ok(kept(pngOf(4, chunk("bKGD", Buffer.alloc(2)), idat)).includes("bKGD"));

  // Palette: tRNS at most one byte per entry; no palette before the image data is refused.
  const pal = chunk("PLTE", Buffer.alloc(6));
  assert.ok(!kept(pngOf(3, pal, chunk("tRNS", hidden(3)), idat)).includes("HIDDEN"), "2 entries, 3 alpha bytes");
  assert.ok(kept(pngOf(3, pal, chunk("tRNS", Buffer.alloc(2)), idat)).includes("tRNS"));
  assert.throws(() => stripPhoto(pngOf(3, idat, pal)), /damaged/);
  assert.throws(() => stripPhoto(pngOf(5, idat)), /damaged/, "no such colour type");

  // A palette after the image data, or in a grey image, is never used.
  assert.ok(!kept(pngOf(2, idat, chunk("PLTE", hidden(768)))).includes("HIDDEN"));
  assert.ok(!kept(pngOf(0, chunk("PLTE", hidden(768)), idat)).includes("HIDDEN"));
  assert.ok(kept(pngOf(2, chunk("PLTE", Buffer.alloc(6)), idat)).includes("PLTE"), "a suggested palette before the data stays");
});

test("JPEG: one frame, scans that belong to it, and nothing kept after a sequential picture is complete", () => {
  const sos = (...ids: number[]) => seg(0xda, Buffer.from([ids.length, ...ids.flatMap((id) => [id, 0]), 0, 0x3f, 0]));
  const frame = (marker: number, ids: number[]) => {
    const b = Buffer.alloc(6 + 3 * ids.length);
    b[0] = 8;
    b.writeUInt16BE(50, 1);
    b.writeUInt16BE(100, 3);
    b[5] = ids.length;
    ids.forEach((id, k) => b.set([id, 0x11, 0], 6 + 3 * k));
    return seg(marker, b);
  };
  const data = Buffer.from([0x12, 0x34]);
  const make = (...parts: Buffer[]) => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xdb, Buffer.alloc(65, 1)), ...parts, Buffer.from([0xff, 0xd9])]);
  const secret = Buffer.from("SECOND PICTURE, UNCROPPED, GPS 55.75", "latin1");

  // A sequential picture scanned one component at a time, with a table between scans, is kept whole.
  const threeScans = make(frame(0xc0, [1, 2, 3]), dht, sos(1), data, dht, sos(2), data, sos(3), data);
  assert.deepEqual(stripPhoto(threeScans).bytes, threeScans);
  // A progressive picture scans the same component many times.
  const progressive = make(frame(0xc2, [1]), dht, sos(1), data, sos(1), data, sos(1), data);
  assert.deepEqual(stripPhoto(progressive).bytes, progressive);

  // Scans and tables after a sequential picture is complete are never drawn: cut.
  const picture = make(frame(0xc0, [1]), dht, sos(1), data);
  const extra = make(frame(0xc0, [1]), dht, sos(1), data, seg(0xdb, Buffer.alloc(65, 7)), sos(1), secret, frame(0xc0, [1]));
  const out = stripPhoto(extra);
  assert.deepEqual(out.bytes, picture);
  assert.ok(out.removed.includes("data after the picture"));
  assert.ok(!out.bytes.includes(secret));

  for (const [name, bad] of [
    ["two frames", make(frame(0xc0, [1]), frame(0xc0, [1]), dht, sos(1), data)],
    ["a scan before the frame", make(dht, sos(1), data, frame(0xc0, [1]))],
    ["a scan of a component the frame lacks", make(frame(0xc0, [1, 2]), dht, sos(1), data, sos(9), data)],
    ["a component scanned twice", make(frame(0xc0, [1, 2]), dht, sos(1), data, sos(1), secret)],
    ["two components with one id", make(frame(0xc0, [1, 1]), dht, sos(1), data)],
    ["no scan at all", make(frame(0xc0, [1]), dht)],
  ] as const) {
    assert.throws(() => stripPhoto(bad), /damaged/, name);
  }
});

test("JPEG: tables defined again before any scan uses them, or never used, are cut", () => {
  const sos = seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
  const data = Buffer.from([0x12, 0x34]);
  const soi = Buffer.from([0xff, 0xd8]);
  const eoi = Buffer.from([0xff, 0xd9]);
  const hiddenQ = (n: number) => seg(0xdb, Buffer.concat([Buffer.from([0x00]), Buffer.from(`GPS 55.75 ${n} `.padEnd(64, "x"), "latin1")]));
  const dqt0 = seg(0xdb, Buffer.concat([Buffer.from([0x00]), Buffer.alloc(64, 1)])); // table 0
  const dri = (n: number) => seg(0xdd, Buffer.from([0, n]));

  // 100 quantization tables with id 0, each overwriting the last: only the one the scan uses is kept.
  const spam = Buffer.concat([soi, ...Array.from({ length: 100 }, (_, n) => hiddenQ(n)), dqt0, dri(9), dri(4), sof(100, 50), dht, sos, data, eoi]);
  const out = stripPhoto(spam);
  assert.deepEqual(out.bytes, Buffer.concat([soi, dqt0, dri(4), sof(100, 50), dht, sos, data, eoi]));
  assert.ok(out.removed.includes("unused tables"));
  assert.ok(!out.bytes.includes(Buffer.from("GPS")));

  // A segment holding a table still in use alongside a superseded one keeps only the table in use.
  const dqt1 = Buffer.concat([Buffer.from([0x01]), Buffer.alloc(64, 2)]);
  const both = seg(0xdb, Buffer.concat([hiddenQ(7).subarray(4), dqt1]));
  const trimmed = stripPhoto(Buffer.concat([soi, both, dqt0, sof(100, 50), dht, sos, data, eoi]));
  assert.deepEqual(trimmed.bytes, Buffer.concat([soi, seg(0xdb, dqt1), dqt0, sof(100, 50), dht, sos, data, eoi]));
  assert.ok(trimmed.removed.includes("unused tables"));

  // One segment defining the same table again and again: only its last copy is used, so only it is kept.
  const repeated = seg(0xdb, Buffer.concat([...Array.from({ length: 50 }, (_, n) => hiddenQ(n).subarray(4)), dqt0.subarray(4)]));
  const once = stripPhoto(Buffer.concat([soi, repeated, sof(100, 50), dht, sos, data, eoi]));
  assert.deepEqual(once.bytes, Buffer.concat([soi, dqt0, sof(100, 50), dht, sos, data, eoi]));
  assert.ok(!once.bytes.includes(Buffer.from("GPS")));

  // A segment whose tables are all used is kept byte for byte.
  const pair = seg(0xdb, Buffer.concat([dqt0.subarray(4), dqt1]));
  const keep = Buffer.concat([soi, pair, sof(100, 50), dht, sos, data, eoi]);
  assert.deepEqual(stripPhoto(keep).bytes, keep);

  // A progressive picture: tables between scans are used by the next scan; tables after the last scan are cut.
  const prog = sof(100, 50);
  prog[1] = 0xc2;
  const used = Buffer.concat([soi, dqt0, prog, dht, sos, data, dht, sos, data]);
  assert.deepEqual(stripPhoto(Buffer.concat([used, hiddenQ(1), dht, eoi])).bytes, Buffer.concat([used, eoi]));
});
