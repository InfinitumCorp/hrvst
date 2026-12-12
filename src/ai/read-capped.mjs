// Bounded reads of fetch Response bodies, so a misbehaving or hostile AI host can't make the server buffer
// an unbounded reply. Shared by the Google provider and the custom provider adapters. Zero dependencies.

/** Largest provider reply read (chat or model list); past this the reply is dropped, not buffered. */
export const MAX_REPLY_BYTES = 2_000_000;
/** Largest error body read; only used to spot geo-block / zero-quota wording. */
export const MAX_ERROR_BYTES = 16_384;

/**
 * The body's bytes, or null when it is larger than `max` (declared or actual) or breaks off.
 * The stream is cancelled as soon as the cap is crossed.
 */
export async function readBytesCapped(res, max = MAX_REPLY_BYTES) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel?.().catch(() => {}); return null; }
  if (!res.body?.getReader) {
    try {
      const buf = new Uint8Array(await res.arrayBuffer());
      return buf.length > max ? null : buf;
    } catch {
      return null;
    }
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return all;
}

/** The body parsed as JSON, or null when it is not JSON, larger than `max` bytes, or breaks off. */
export async function readJsonCapped(res, max = MAX_REPLY_BYTES) {
  if (!res.body?.getReader && typeof res.arrayBuffer !== "function") return typeof res.json === "function" ? res.json().catch(() => null) : null; // minimal test doubles
  const bytes = await readBytesCapped(res, max);
  if (!bytes) return null;
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
}

/** The body as text, or "" when it is larger than `max` bytes or breaks off. */
export async function readTextCapped(res, max = MAX_ERROR_BYTES) {
  const bytes = await readBytesCapped(res, max);
  return bytes ? new TextDecoder().decode(bytes) : "";
}
