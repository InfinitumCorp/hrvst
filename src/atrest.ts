/**
 * Encryption at rest for the HRVST data file (inf512-v1, 512-bit key material).
 *
 * There is no "AES-512". inf512-v1 means 512-bit key material: a 64-byte master key,
 * AES-256-GCM subkeys through HKDF-SHA-512. Reference implementation and the frozen
 * envelope live in third_party/inf512-v1/ (vendored unmodified; see UPSTREAM.md).
 *
 * How it fits together:
 * - HRVST persists everything as ONE JSON document (HrvstBackend.save(), temp file +
 *   rename). Sensitive fields are sealed on the way out (toJSON) and opened on the way
 *   in (fromJSON). In memory the store is always plaintext, so the proof chain, market,
 *   export, erase and the privacy filter behave exactly as before.
 * - Sealed fields carry a marker prefix ("inf5:" + base64 envelope). Anything without
 *   the marker is treated as legacy plaintext on load and migrates to a sealed value on
 *   the next save — the migrate-on-read/write path the work definition asks for.
 * - AES-256-GCM is used because the store is a structured document of variable-length
 *   records, not a sector device: there are no volumes or fixed 16-byte sectors here, so
 *   XTS has nothing honest to attach to. Every byte of the sensitive fields is inside a
 *   GCM envelope (AAD binds header + info, which binds the record id).
 *
 * The master key comes from INF512_MASTER_KEY: 64 bytes as 128 hex characters or base64,
 * one per deployment. Generate with:
 *   node -e "console.log(require('node:crypto').randomBytes(64).toString('hex'))"
 * Never commit it. With the variable unset the store writes plaintext exactly as before
 * and logs one warning (this product starts fine without secrets). A value that does not
 * decode to 64 bytes refuses to start rather than silently dropping protection.
 */

import * as inf5 from "../third_party/inf512-v1/dist/src/index.js";

/** Disambiguates a sealed value from legacy plaintext stored before inf512-v1. */
export const SEALED_MARKER = "inf5:";
/**
 * Without a key, a plaintext value that itself starts with the marker (a note typed as "inf5: ...")
 * is written behind this prefix, so it is never mistaken for a sealed value when the file is read back.
 */
export const PLAIN_ESCAPE = "inf5~";
/** Product name bound into every info string: "inf512-v1|hrvst|<purpose>|<id>". */
const PRODUCT = "hrvst";
const ENV_VAR = "INF512_MASTER_KEY";

/**
 * Parse the master-key setting. Returns null when unset (plaintext fallback),
 * the 64 key bytes when set, and throws when set but malformed: an operator who
 * asked for encryption must not silently run without it.
 */
export function masterKeyFromEnv(env: NodeJS.ProcessEnv = process.env): Uint8Array | null {
  const raw = env[ENV_VAR];
  if (raw === undefined || raw.trim() === "") return null;
  const key = decodeKey(raw.trim());
  if (!key) {
    throw new Error(
      `${ENV_VAR} is set but is not a valid inf512-v1 master key: supply 64 bytes as 128 hex characters or as base64.`,
    );
  }
  return key;
}

function decodeKey(raw: string): Uint8Array | null {
  if (/^[0-9a-fA-F]{128}$/.test(raw)) return new Uint8Array(Buffer.from(raw, "hex"));
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0 && raw.length <= 96) {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 64 && decoded.toString("base64") === raw) {
      return new Uint8Array(decoded);
    }
  }
  return null;
}

// The environment is read once per distinct value (env rarely changes mid-process);
// this keeps validation off the hot save path while letting tests switch keys freely.
let cachedRaw: string | null | undefined;
let cachedKey: Uint8Array | null;
let warnedPlaintext = false;

/** The configured master key, or null when HRVST runs without one. */
export function getMasterKey(): Uint8Array | null {
  const raw = process.env[ENV_VAR];
  const present = !(raw === undefined || raw.trim() === "");
  if (cachedRaw === undefined || cachedRaw !== (present ? raw : null)) {
    cachedRaw = present ? raw : null;
    cachedKey = masterKeyFromEnv();
    if (!cachedKey && !warnedPlaintext) {
      warnedPlaintext = true;
      console.warn(`HRVST stores its data file in plain text: set ${ENV_VAR} (64 bytes, hex or base64) to enable inf512-v1 encryption at rest`);
    }
  }
  return cachedKey;
}

/** Forget the cached key (used by tests). */
export function resetMasterKeyCache(): void {
  cachedRaw = undefined;
}

/**
 * Record ids join the info string, which must not contain '|'. Values come from Cumulus
 * IDs and generated ids; percent-encoding keeps the mapping injective either way.
 */
function info(purpose: string, id: string): string {
  return inf5.infoString(PRODUCT, purpose, encodeURIComponent(id));
}

/** Plaintext to the wire form: marker + base64 of the frozen GCM envelope. Null key passes text through. */
export function sealValue(key: Uint8Array | null, purpose: string, id: string, plaintext: string): string {
  if (!key) return plaintext.startsWith(SEALED_MARKER) || plaintext.startsWith(PLAIN_ESCAPE) ? PLAIN_ESCAPE + plaintext : plaintext;
  const env = inf5.sealGcm(key, info(purpose, id), Buffer.from(plaintext, "utf8"));
  return SEALED_MARKER + Buffer.from(env).toString("base64");
}

/** Wire form back to plaintext. Legacy values without the marker pass through unchanged (migrated on next save). */
export function openValue(key: Uint8Array | null, purpose: string, id: string, stored: string): string {
  if (stored.startsWith(PLAIN_ESCAPE)) return stored.slice(PLAIN_ESCAPE.length);
  if (!stored.startsWith(SEALED_MARKER)) return stored;
  if (!key) {
    throw new Error(
      `${ENV_VAR} is not set but the data file holds inf512-v1 sealed values; set the same master key used when they were written`,
    );
  }
  return Buffer.from(inf5.openGcm(key, info(purpose, id), Buffer.from(stored.slice(SEALED_MARKER.length), "base64"))).toString("utf8");
}

/**
 * The stored form of each value, kept between saves so only what changed is sealed again. Sealing costs a
 * key derivation per value: without this, one write to a store of 20,000 captures blocked the server for
 * seconds. An unchanged value keeps its envelope byte for byte (nothing is encrypted twice under one
 * nonce). A save keeps only the values it wrote, so erased text does not linger here.
 */
export class SealCache {
  private key: Uint8Array | null = null;
  private kept = new Map<string, { from: string | Uint8Array; stored: string }>();
  private next = new Map<string, { from: string | Uint8Array; stored: string }>();

  /** Start a save under this key. A different key (or none) seals everything afresh. */
  begin(key: Uint8Array | null): void {
    if (key !== this.key) this.kept = new Map();
    this.key = key;
    this.next = new Map();
  }

  /**
   * `from` is what the value is made of: the text itself, or bytes (compared by identity, so they must be
   * replaced rather than changed in place) with `text` to turn them into the text that is sealed.
   */
  seal(purpose: string, id: string, from: string | Uint8Array, text: () => string = () => String(from)): string {
    const slot = `${purpose}|${id}`;
    const hit = this.kept.get(slot);
    const entry = hit && hit.from === from ? hit : { from, stored: sealValue(this.key, purpose, id, text()) };
    this.next.set(slot, entry);
    return entry.stored;
  }

  /** The save is complete: what it did not write is forgotten. */
  end(): void {
    this.kept = this.next;
    this.next = new Map();
  }

  /** A sealed value just read from the file, so the first save after a start does not seal it all again. */
  remember(key: Uint8Array | null, purpose: string, id: string, from: string | Uint8Array, stored: string): void {
    if (!key || !stored.startsWith(SEALED_MARKER)) return;
    if (key !== this.key) this.kept = new Map();
    this.key = key;
    this.kept.set(`${purpose}|${id}`, { from, stored });
  }
}
