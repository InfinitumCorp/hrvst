import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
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
    chunk("IDAT", deflateSync(Buffer.alloc(h * (1 + w * 4)))), // 8-bit RGBA rows, each with its filter byte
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

test("base64 wrapped into lines (the base64 tool, openssl, MIME) is read, and blank text is refused", () => {
  const file = jpeg();
  const b64 = file.toString("base64");
  const wrapped = (b64.match(/.{1,76}/g) ?? []).join("\r\n") + "\n";
  assert.ok(wrapped.includes("\n"), "the test file is long enough to wrap");
  assert.deepEqual(decodePhoto(wrapped), file);
  assert.deepEqual(decodePhoto(`data:image/jpeg;base64,${(b64.match(/.{1,64}/g) ?? []).join("\n")}`), file);
  assert.deepEqual(stripPhoto(decodePhoto(` ${wrapped} `)).type, "image/jpeg");
  assert.throws(() => decodePhoto("  \n "), /send the photo/);
  assert.throws(() => decodePhoto("ab cd!"), /not valid base64/);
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
  // 20 x 10 8-bit RGBA: ten rows of a filter byte and 80 bytes, as one zlib stream split over two IDATs.
  const pixels = deflateSync(Buffer.alloc(10 * 81, 1));
  const idat = chunk("IDAT", pixels);
  const src = pngOf(
    chunk("gAMA", Buffer.concat([Buffer.from([0, 1, 0x86, 0xa0]), Buffer.from("HIDDEN-GAMA")])),
    chunk("sRGB", Buffer.from([0])),
    chunk("sRGB", Buffer.from("H")), // a second copy
    hiding("IDAT", pixels.subarray(0, 5), "HID1"),
    hiding("IDAT", pixels.subarray(5), "HID2"),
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
  assert.equal(stripPhoto(pngOf(chunk("PLTE", Buffer.alloc(6)), idat)).width, 20);
});

test("PNG: the image data must be one zlib stream holding exactly the header's rows; anything after it is refused", () => {
  const ihdrOf = (w: number, h: number, depth: number, colour: number, interlace = 0) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr.set([depth, colour, 0, 0, interlace], 8);
    return ihdr;
  };
  const pngOf = (ihdr: Buffer, ...middle: Buffer[]) => Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...middle,
    chunk("IEND", ""),
  ]);
  const rgba = ihdrOf(20, 10, 8, 6);
  const rows = Buffer.alloc(10 * 81, 1);
  assert.equal(stripPhoto(pngOf(rgba, chunk("IDAT", deflateSync(rows)))).width, 20);
  // Bytes after the end of the zlib stream: viewers never read them.
  const tail = Buffer.concat([deflateSync(rows), Buffer.from("HIDDEN-AFTER-STREAM", "latin1")]);
  assert.throws(() => stripPhoto(pngOf(rgba, chunk("IDAT", tail))), /damaged/);
  // More rows than the header has: viewers stop at the last row.
  assert.throws(() => stripPhoto(pngOf(rgba, chunk("IDAT", deflateSync(Buffer.concat([rows, Buffer.from("HIDDEN-ROWS", "latin1")]))))), /damaged/);
  // Too few rows, a stream cut short, not zlib at all, or no image data.
  assert.throws(() => stripPhoto(pngOf(rgba, chunk("IDAT", deflateSync(rows.subarray(0, 800))))), /damaged/);
  assert.throws(() => stripPhoto(pngOf(rgba, chunk("IDAT", deflateSync(rows).subarray(0, 8)))), /damaged/);
  assert.throws(() => stripPhoto(pngOf(rgba, chunk("IDAT", Buffer.from([1, 2, 3, 4])))), /damaged/);
  assert.throws(() => stripPhoto(pngOf(rgba, chunk("sRGB", Buffer.from([0])))), /damaged/);
  // A colour type and bit depth PNG does not have, or an unknown compression, filter or interlace method.
  assert.throws(() => stripPhoto(pngOf(ihdrOf(20, 10, 4, 6), chunk("IDAT", deflateSync(Buffer.alloc(10 * 41))))), /damaged/);
  assert.throws(() => stripPhoto(pngOf(ihdrOf(20, 10, 8, 5), chunk("IDAT", deflateSync(rows)))), /damaged/);
  assert.throws(() => stripPhoto(pngOf(ihdrOf(20, 10, 8, 6, 2), chunk("IDAT", deflateSync(rows)))), /damaged/);
  // Row sizes follow the bit depth: 1-bit greyscale 20 wide is a filter byte and 3 bytes a row.
  assert.equal(stripPhoto(pngOf(ihdrOf(20, 10, 1, 0), chunk("IDAT", deflateSync(Buffer.alloc(10 * 4))))).height, 10);
  // Adam7 interlacing, 3 x 3 8-bit greyscale (each row is a filter byte plus its pixels):
  // Passes: (0,0,8,8) 1x1, (4,0,8,8) none, (0,4,4,8) none, (2,0,4,4) 1x1, (0,2,2,4) 2x1, (1,0,2,2) 1x2, (0,1,1,2) 3x1.
  const interlaced = (1 * 2) + (1 * 2) + (1 * 3) + (2 * 2) + (1 * 4);
  assert.equal(stripPhoto(pngOf(ihdrOf(3, 3, 8, 0, 1), chunk("IDAT", deflateSync(Buffer.alloc(interlaced))))).width, 3);
  assert.throws(() => stripPhoto(pngOf(ihdrOf(3, 3, 8, 0, 1), chunk("IDAT", deflateSync(Buffer.alloc(3 * 4))))), /damaged/);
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
