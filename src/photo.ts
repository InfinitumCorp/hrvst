import { crc32 } from "node:zlib";
import { HrvstError } from "./domain.ts";

/** Largest photo accepted, after decoding from base64. */
export const PHOTO_MAX_BYTES = 1_500_000;
/** Largest width or height accepted. */
export const PHOTO_MAX_SIDE = 4096;

export type PhotoType = "image/jpeg" | "image/png";

export interface StrippedPhoto {
  type: PhotoType;
  bytes: Buffer;
  width: number;
  height: number;
  /** What was taken out, for the person to see: "EXIF or XMP", "comment", "trailing data", ... */
  removed: string[];
}

/**
 * Rewrite a JPEG or PNG keeping only what is needed to show the picture. Everything else goes:
 * EXIF (camera, time, GPS position), XMP, IPTC, thumbnails, comments, text chunks and any bytes hidden
 * after the end of the image. Anything that is not a well-formed JPEG or PNG is refused.
 */
export function stripPhoto(input: Buffer): StrippedPhoto {
  if (input.length > PHOTO_MAX_BYTES) throw new HrvstError(`the photo is too large (at most ${PHOTO_MAX_BYTES / 1_000_000} MB)`, 413);
  if (input.length > 3 && input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff) return stripJpeg(input);
  if (input.length > 8 && input.subarray(0, 8).equals(PNG_SIGNATURE)) return stripPng(input);
  throw new HrvstError("a photo must be a JPEG or PNG image");
}

const bad = () => new HrvstError("the photo file is damaged or not an image");

/** APP0 (JFIF) and APP14 (Adobe colour transform) are needed to show some JPEGs; other APPn are metadata. */
const JPEG_KEEP_APP = new Set([0xe0, 0xee]);
const JPEG_APP_NAMES: Record<number, string> = { 0xe1: "EXIF or XMP", 0xe2: "colour profile", 0xed: "IPTC" };

function stripJpeg(src: Buffer): StrippedPhoto {
  const out: Buffer[] = [src.subarray(0, 2)];
  const removed = new Set<string>();
  let width = 0;
  let height = 0;
  /** Component ids of the frame, once its SOF is read; whether it is progressive; components already scanned. */
  let components: number[] | undefined;
  let progressive = false;
  const scanned = new Set<number>();
  /** A sequential picture whose every component has been scanned: decoders read nothing more before EOI. */
  let complete = false;
  /**
   * Table segments (quantization, Huffman, arithmetic, restart interval) by their place in `out`, each table
   * apart, and the tables defined since the last scan. A scan uses what is defined; a table defined again before
   * any scan (in a later segment or the same one), or never followed by a scan, is never used, so it is cut, and
   * a segment left with no table is cut whole.
   */
  const tableSegments = new Map<number, { marker: number; tables: JpegTable[] }>();
  const unused = new Map<string, JpegTable>();
  const cutUnused = (table: JpegTable) => {
    table.cut = true;
    removed.add("unused tables");
  };
  let i = 2;
  for (;;) {
    if (i + 1 >= src.length || src[i] !== 0xff) throw bad();
    while (src[i + 1] === 0xff) i++; // fill bytes
    const marker = src[i + 1]!;
    if (marker === 0xd9) {
      // An end with no scan holds no picture.
      if (!scanned.size) throw bad();
      for (const table of unused.values()) cutUnused(table);
      out.push(src.subarray(i, i + 2));
      if (i + 2 < src.length) removed.add("trailing data");
      break;
    }
    // None of these starts a segment here (restart markers live in scan data, a second SOI nowhere, and
    // FF 00 is a stuffed byte), so a "segment" under one is only a place to hide data.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) throw bad();
    if (i + 3 >= src.length) throw bad();
    const length = src.readUInt16BE(i + 2);
    const end = i + 2 + length;
    if (length < 2 || end > src.length) throw bad();
    const isApp = marker >= 0xe0 && marker <= 0xef;
    if (complete) {
      // Everything between the last scan a sequential picture needs and its end (more scans, tables, a second
      // frame) is never drawn, so it could only pass hidden data, even a whole second picture, to buyers.
      removed.add("data after the picture");
      i = marker === 0xda ? scanEnd(src, end) : end;
      continue;
    }
    if (JPEG_KEEP_APP.has(marker)) {
      // Keep only the plain JFIF header (APP0) and Adobe colour transform (APP14). A JFIF thumbnail,
      // a JFXX thumbnail segment or anything else under these markers can show the uncropped picture.
      const kept = keptAppSegment(marker, src.subarray(i + 4, end));
      if (kept.removed) removed.add(kept.removed);
      if (kept.segment) out.push(kept.segment);
      i = end;
      continue;
    }
    // 0xF0-0xFD are reserved extension markers, and 0x02-0xBF and 0xC8 reserved markers: no browser needs
    // them to draw a picture, and they can carry anything.
    // DNL (0xDC), DHP (0xDE) and EXP (0xDF) are skipped by decoders or only used by hierarchical JPEG, which
    // browsers do not draw (and a height of 0, which needs DNL, is refused): they can carry anything too.
    const reserved = (marker >= 0xf0 && marker <= 0xfd) || (marker >= 0x02 && marker <= 0xbf) || marker === 0xc8 ||
      marker === 0xdc || marker === 0xde || marker === 0xdf;
    if (isApp || marker === 0xfe || reserved) {
      removed.add(marker === 0xfe ? "comment" : (JPEG_APP_NAMES[marker] ?? "other metadata"));
      i = end;
      continue;
    }
    // A restart interval is always 2 bytes; a longer DRI segment would pass hidden data to buyers.
    if (marker === 0xdd && length !== 4) throw bad();
    // Frame, scan and table segments must be exactly as long as what they hold. Decoders stop at the end
    // of their tables, so bytes past it would pass hidden data to buyers.
    if (!jpegSegmentFits(marker, src.subarray(i + 4, end))) throw bad();
    // Start of frame (baseline, progressive, ...): the picture's size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      // One frame per file: decoders refuse a second one, or (for a frame after the picture) never draw it.
      if (components || length < 7) throw bad();
      height = src.readUInt16BE(i + 5);
      width = src.readUInt16BE(i + 7);
      components = [];
      for (let k = 0; k < src[i + 9]!; k++) components.push(src[i + 10 + 3 * k]!);
      if (new Set(components).size !== components.length) throw bad();
      progressive = marker === 0xc2 || marker === 0xc6 || marker === 0xca || marker === 0xce;
    }
    if (marker === 0xda) {
      // A scan belongs to the frame before it and names only that frame's components. In a sequential frame
      // each component is scanned once; a second scan of it is not part of the picture.
      if (!components) throw bad();
      for (let k = 0; k < src[i + 4]!; k++) {
        const id = src[i + 5 + 2 * k]!;
        if (!components.includes(id) || (!progressive && scanned.has(id))) throw bad();
        scanned.add(id);
      }
      if (!progressive && scanned.size === components.length) complete = true;
      unused.clear();
    }
    const tables = jpegTables(marker, src.subarray(i + 4, end));
    if (tables.length) {
      tableSegments.set(out.length, { marker, tables });
      for (const table of tables) {
        const before = unused.get(table.key);
        if (before) cutUnused(before);
        unused.set(table.key, table);
      }
    }
    out.push(src.subarray(i, end));
    i = end;
    if (marker === 0xda) {
      const j = scanEnd(src, i);
      out.push(src.subarray(i, j));
      i = j;
    }
  }
  // Rebuild each table segment that lost a table from the tables it still holds.
  for (const [at, { marker, tables }] of tableSegments) {
    const kept = tables.filter((table) => !table.cut);
    if (kept.length === tables.length) continue;
    const body = Buffer.concat(kept.map((table) => table.bytes));
    out[at] = kept.length ? Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]) : Buffer.alloc(0);
  }
  return finish("image/jpeg", Buffer.concat(out), width, height, removed);
}

/** One table in a JPEG table segment: which table it defines, its bytes, and whether it is cut as never used. */
type JpegTable = { key: string; bytes: Buffer; cut: boolean };

/** The tables a quantization, Huffman, arithmetic conditioning or restart interval segment defines, in order. */
function jpegTables(marker: number, data: Buffer): JpegTable[] {
  const tables: JpegTable[] = [];
  const add = (key: string, from: number, to: number) => tables.push({ key, bytes: data.subarray(from, to), cut: false });
  if (marker === 0xdd) add("restart", 0, data.length);
  else if (marker === 0xcc) for (let p = 0; p + 1 < data.length; p += 2) add(`arithmetic ${data[p]}`, p, p + 2);
  else if (marker === 0xdb) {
    for (let p = 0, next; p < data.length; p = next) {
      next = p + 1 + (data[p]! >> 4 ? 128 : 64);
      add(`quantization ${data[p]! & 0x0f}`, p, next);
    }
  } else if (marker === 0xc4) {
    for (let p = 0, next; p + 17 <= data.length; p = next) {
      let codes = 0;
      for (let k = 1; k <= 16; k++) codes += data[p + k]!;
      next = p + 17 + codes;
      add(`huffman ${data[p]}`, p, next);
    }
  }
  return tables;
}

/** Where the entropy-coded data starting at `from` ends: at a marker other than a stuffed 0xFF00 or a restart marker. */
function scanEnd(src: Buffer, from: number): number {
  let j = from;
  while (j + 1 < src.length && !(src[j] === 0xff && src[j + 1] !== 0x00 && !(src[j + 1]! >= 0xd0 && src[j + 1]! <= 0xd7))) j++;
  if (j + 1 >= src.length) throw bad();
  return j;
}

/**
 * Whether a kept JPEG segment holds exactly what its marker says and nothing more: start of frame
 * (6 bytes plus 3 per component), start of scan (4 bytes plus 2 per component), quantization tables
 * (65 or 129 bytes each), Huffman tables (17 bytes plus one per code) and arithmetic conditioning
 * (2 bytes each). Other kept markers pass.
 */
function jpegSegmentFits(marker: number, data: Buffer): boolean {
  if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
    return data.length >= 6 && data[5]! >= 1 && data.length === 6 + 3 * data[5]!;
  }
  if (marker === 0xda) return data.length >= 1 && data[0]! >= 1 && data[0]! <= 4 && data.length === 4 + 2 * data[0]!;
  if (marker === 0xcc) return data.length > 0 && data.length % 2 === 0;
  if (marker === 0xdb || marker === 0xc4) {
    let p = 0;
    while (p < data.length) {
      if (marker === 0xdb) {
        const precision = data[p]! >> 4;
        if (precision > 1) return false;
        p += 1 + (precision ? 128 : 64);
      } else {
        if (p + 17 > data.length) return false;
        let codes = 0;
        for (let k = 1; k <= 16; k++) codes += data[p + k]!;
        if (codes > 256) return false;
        p += 17 + codes;
      }
    }
    return data.length > 0 && p === data.length;
  }
  return true;
}

/** An APP0 or APP14 segment reduced to what a viewer needs, and what was taken out of it. */
function keptAppSegment(marker: number, data: Buffer): { segment?: Buffer; removed?: string } {
  if (marker === 0xe0 && data.length >= 14 && data.toString("latin1", 0, 5) === "JFIF ") {
    // JFIF , version (2), units (1), densities (2 + 2), thumbnail width and height (1 + 1), thumbnail.
    const header = Buffer.from(data.subarray(0, 14));
    const hadThumbnail = header[12] !== 0 || header[13] !== 0 || data.length > 14;
    header[12] = 0;
    header[13] = 0;
    return { segment: Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 16]), header]), ...(hadThumbnail ? { removed: "thumbnail" } : {}) };
  }
  if (marker === 0xee && data.length === 12 && data.toString("latin1", 0, 5) === "Adobe") {
    return { segment: Buffer.concat([Buffer.from([0xff, 0xee, 0x00, 14]), data]) };
  }
  return { removed: marker === 0xe0 && data.toString("latin1", 0, 5) === "JFXX " ? "thumbnail" : "other metadata" };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Chunks needed to draw the image the way it was meant to look. Text, time, EXIF and profiles go. */
const PNG_KEEP = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "gAMA", "cHRM", "sRGB", "sBIT", "bKGD", "pHYs"]);
const PNG_NAMES: Record<string, string> = { tEXt: "text", zTXt: "text", iTXt: "text or XMP", eXIf: "EXIF or XMP", tIME: "time", iCCP: "colour profile" };
/**
 * The sizes a kept ancillary chunk may have for the image's colour type (IHDR byte 9: 0 grey, 2 colour,
 * 3 palette, 4 grey with alpha, 6 colour with alpha). tRNS, sBIT and bKGD hold exactly one value per
 * channel, and a palette image's tRNS at most one byte per palette entry; an image with an alpha channel
 * has no tRNS. A chunk of another size, or a second copy, is ignored by viewers but would still reach
 * buyers with whatever it carries, so it is cut.
 */
const PNG_SIZES: Record<string, (n: number, colour: number, paletteEntries: number) => boolean> = {
  gAMA: (n) => n === 4,
  cHRM: (n) => n === 32,
  sRGB: (n) => n === 1,
  pHYs: (n) => n === 9,
  sBIT: (n, c) => n === ({ 0: 1, 2: 3, 3: 3, 4: 2, 6: 4 } as Record<number, number>)[c],
  bKGD: (n, c) => n === ({ 0: 2, 2: 6, 3: 1, 4: 2, 6: 6 } as Record<number, number>)[c],
  tRNS: (n, c, entries) => (c === 0 ? n === 2 : c === 2 ? n === 6 : c === 3 && n >= 1 && n <= entries),
};
/** Colour types a PNG may have. */
const PNG_COLOUR_TYPES = new Set([0, 2, 3, 4, 6]);

function stripPng(src: Buffer): StrippedPhoto {
  const out: Buffer[] = [PNG_SIGNATURE];
  const removed = new Set<string>();
  let width = 0;
  let height = 0;
  let i = 8;
  let first = true;
  let colour = 0;
  let paletteEntries = 0;
  const seen = new Set<string>();
  for (;;) {
    if (i + 12 > src.length) throw bad();
    const length = src.readUInt32BE(i);
    const type = src.toString("latin1", i + 4, i + 8);
    const end = i + 12 + length;
    if (end > src.length || !/^[A-Za-z]{4}$/.test(type)) throw bad();
    if (first) {
      if (type !== "IHDR" || length !== 13) throw bad();
      width = src.readUInt32BE(i + 8);
      height = src.readUInt32BE(i + 12);
      colour = src[i + 17]!;
      if (!PNG_COLOUR_TYPES.has(colour)) throw bad();
      first = false;
    }
    const data = src.subarray(i + 8, i + 8 + length);
    if (type === "IHDR" && seen.has("IHDR")) throw bad();
    // The end marker holds nothing; bytes inside it would reach buyers unseen.
    if (type === "IEND" && length !== 0) throw bad();
    if (type === "PLTE" && (length === 0 || length > 768 || length % 3 !== 0 || seen.has("PLTE"))) throw bad();
    // A palette image cannot be drawn without its palette, which must come before the image data.
    if (type === "IDAT" && colour === 3 && !seen.has("PLTE")) throw bad();
    const fits = PNG_SIZES[type];
    // A palette after the image data, or in a grey image, is never used by a viewer.
    const unusedPalette = type === "PLTE" && (seen.has("IDAT") || colour === 0 || colour === 4);
    if (PNG_KEEP.has(type) && !unusedPalette && !(fits && (!fits(length, colour, paletteEntries) || seen.has(type) || seen.has("IDAT")))) {
      // The CRC is written afresh: the one in the file is 4 bytes per chunk that viewers may not check,
      // and a picture split into many IDAT chunks could carry hidden data in them.
      out.push(pngChunk(type, data));
      seen.add(type);
      if (type === "PLTE") paletteEntries = length / 3;
    } else removed.add(PNG_NAMES[type] ?? "other metadata");
    i = end;
    if (type === "IEND") {
      if (i < src.length) removed.add("trailing data");
      break;
    }
  }
  return finish("image/png", Buffer.concat(out), width, height, removed);
}

/** A PNG chunk: length, type, data and a CRC-32 computed over type and data. */
function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(data, crc32(head.subarray(4))) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

function finish(type: PhotoType, bytes: Buffer, width: number, height: number, removed: Set<string>): StrippedPhoto {
  if (!width || !height) throw bad();
  if (width > PHOTO_MAX_SIDE || height > PHOTO_MAX_SIDE) throw new HrvstError(`the photo is too big (at most ${PHOTO_MAX_SIDE} pixels a side)`);
  return { type, bytes, width, height, removed: [...removed].sort() };
}

/** base64 or a data: URL of a JPEG or PNG, decoded. */
export function decodePhoto(value: unknown): Buffer {
  if (typeof value !== "string" || !value) throw new HrvstError("send the photo as base64 in image");
  const m = /^data:(image\/(?:jpeg|png));base64,/.exec(value);
  const b64 = m ? value.slice(m[0].length) : value;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new HrvstError("the photo is not valid base64");
  return Buffer.from(b64, "base64");
}
