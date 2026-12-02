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
  let i = 2;
  for (;;) {
    if (i + 1 >= src.length || src[i] !== 0xff) throw bad();
    while (src[i + 1] === 0xff) i++; // fill bytes
    const marker = src[i + 1]!;
    if (marker === 0xd9) {
      out.push(src.subarray(i, i + 2));
      if (i + 2 < src.length) removed.add("trailing data");
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) throw bad();
    if (i + 3 >= src.length) throw bad();
    const length = src.readUInt16BE(i + 2);
    const end = i + 2 + length;
    if (length < 2 || end > src.length) throw bad();
    const isApp = marker >= 0xe0 && marker <= 0xef;
    if ((isApp && !JPEG_KEEP_APP.has(marker)) || marker === 0xfe) {
      removed.add(marker === 0xfe ? "comment" : (JPEG_APP_NAMES[marker] ?? "other metadata"));
      i = end;
      continue;
    }
    // APP0 and APP14 are kept only as their bare standard fields, rebuilt here: a JFIF thumbnail (a small
    // copy of the uncropped picture), a JFXX extension or any extra bytes hidden in them do not survive.
    if (marker === 0xe0 || marker === 0xee) {
      const kept = marker === 0xe0 ? bareJfif(src.subarray(i + 4, end)) : bareAdobe(src.subarray(i + 4, end));
      if (!kept) removed.add(marker === 0xe0 ? "thumbnail" : "other metadata");
      else {
        if (kept.trimmed) removed.add(marker === 0xe0 ? "thumbnail" : "other metadata");
        out.push(kept.segment);
      }
      i = end;
      continue;
    }
    // Start of frame (baseline, progressive, ...): the picture's size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) throw bad();
      height = src.readUInt16BE(i + 5);
      width = src.readUInt16BE(i + 7);
    }
    out.push(src.subarray(i, end));
    i = end;
    if (marker === 0xda) {
      // Entropy-coded data runs until a marker other than a stuffed 0xFF00 or a restart marker.
      let j = i;
      while (j + 1 < src.length && !(src[j] === 0xff && src[j + 1] !== 0x00 && !(src[j + 1]! >= 0xd0 && src[j + 1]! <= 0xd7))) j++;
      if (j + 1 >= src.length) throw bad();
      out.push(src.subarray(i, j));
      i = j;
    }
  }
  return finish("image/jpeg", Buffer.concat(out), width, height, removed);
}

function segment(marker: number, payload: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/** JFIF: identifier, version, density units and X/Y density; thumbnail size forced to 0x0 with no pixels. */
function bareJfif(body: Buffer): { segment: Buffer; trimmed: boolean } | null {
  if (body.length < 14 || body.subarray(0, 5).toString("latin1") !== "JFIF\0") return null;
  const payload = Buffer.from(body.subarray(0, 14));
  payload[12] = 0;
  payload[13] = 0;
  return { segment: segment(0xe0, payload), trimmed: body.length > 14 || body[12] !== 0 || body[13] !== 0 };
}

/** Adobe: identifier, version, two flag words and the colour transform, nothing else. */
function bareAdobe(body: Buffer): { segment: Buffer; trimmed: boolean } | null {
  if (body.length < 12 || body.subarray(0, 5).toString("latin1") !== "Adobe") return null;
  return { segment: segment(0xee, Buffer.from(body.subarray(0, 12))), trimmed: body.length > 12 };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Chunks needed to draw the image the way it was meant to look. Text, time, EXIF and profiles go. */
const PNG_KEEP = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "gAMA", "cHRM", "sRGB", "sBIT", "bKGD", "pHYs"]);
const PNG_NAMES: Record<string, string> = { tEXt: "text", zTXt: "text", iTXt: "text or XMP", eXIf: "EXIF or XMP", tIME: "time", iCCP: "colour profile" };

function stripPng(src: Buffer): StrippedPhoto {
  const out: Buffer[] = [PNG_SIGNATURE];
  const removed = new Set<string>();
  let width = 0;
  let height = 0;
  let i = 8;
  let first = true;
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
      first = false;
    }
    if (PNG_KEEP.has(type)) out.push(src.subarray(i, end));
    else removed.add(PNG_NAMES[type] ?? "other metadata");
    i = end;
    if (type === "IEND") {
      if (i < src.length) removed.add("trailing data");
      break;
    }
  }
  return finish("image/png", Buffer.concat(out), width, height, removed);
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
