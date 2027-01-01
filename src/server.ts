import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";
import { coarseArea, ESCROW, getBackend, HrvstError, isGtin, MISSION_REF, numberFrom, textFrom, type MarketFilter, type MarketSort, type PlaceClass } from "./domain.ts";
import { CATEGORIES, type Board, type Category, type Details, type FollowUpStatus, type Mission } from "./types.ts";
import { firmSuite } from "./firm.ts";
import { clientAddress, formatGeoLog, geoRoutingNote, headerHost, openGeoHook, type GeoHook } from "./geo-hook.ts";
import { applyGeoRoutingFlag, formatGeoSwitch, loadSettings, saveSettings, settingsPath, type HrvstSettings } from "./settings.ts";
import { IMPORT_MAX_ROWS, parseCsv } from "./bulk.ts";
import { decodePhoto, PHOTO_MAX_BYTES, stripPhoto } from "./photo.ts";
import { CHECKLISTS, FACT_KEYS } from "./checklists.ts";
import { purchasesCsv, statementCsv, toCsv, usageEventsCsv } from "./export-csv.ts";

/** A photo comes as base64, a third larger than the file, plus a little JSON. */
const PHOTO_BODY_LIMIT = Math.ceil((PHOTO_MAX_BYTES * 4) / 3) + 10_000;
import { conjureRoutesFromEnv, toWebRequest, sendWebResponse } from "./conjure/conjure.mjs";
import { openClawRoutesFromEnv } from "./openclaw/openclaw.mjs";
import { searchRoutesFromEnv } from "./search/search.mjs";
import { conjureClient, noRedirectFetch, searchAnswerChat } from "./keyed-fetch.ts";
import { CidUnavailableError, adminAddresses, isAdmin, type Admins, checkSecureBase, createCidVerifier, signInProviders, type CidProfile, type CidVerifier } from "./cid.ts";
import { checkUsageEndpoint, createWebApp } from "./web-app.ts";
import { checkApp, checkBatch, COHORT_MIN_PEOPLE, USAGE_APP_DAILY_EVENTS, USAGE_BATCH, USAGE_EVENTS_PER_PERSON, USAGE_PERSON_EVENTS_PER_MINUTE, USAGE_RETENTION_DAYS } from "./usage.ts";
import { catalog, catalogEntry, RESERVED } from "./harvest-catalog.ts";
import { assignVariant, buildReport, describeSessions, exportReports, REPORT_MIN_PEOPLE, REPORTS } from "./harvest.ts";
import { dailyCsv, dashboardCsv } from "./harvest-daily.ts";
import { DAILY_KEEP_DAYS, DAILY_MIN_PEOPLE } from "./harvest-daily.ts";
import { billingEnabled, checkRevenueUrl, createRevenueClient, planCard, returnNotice, startBuyerAccess, BUYER_PLAN, type RevenueClient } from "./billing.ts";
import { BACKUP_MAX_DAYS, backupAtStart, backupDataFile } from "./backup.ts";
import { hrvstCommit, ontologyRoute } from "./ontology/api.ts";
import { AuditLog } from "./ontology/audit.ts";
import { dispatchMil } from "./mil/http.ts";
import { milAsset, MIL_PAGE_CSP } from "./mil/page.ts";
import { openMilStore } from "./mil/store.ts";

const PLACES = new Set<PlaceClass>([
  "street",
  "retail",
  "field",
  "public_building",
  "private_residence",
  "school",
  "hospital",
  "military",
  "home_interior",
  "digital",
]);

/** API replies hold personal data: never cached, never sniffed, never framed. */
const API_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, API_HEADERS);
  res.end(JSON.stringify(data));
}

/** A spreadsheet download. The byte-order mark makes spreadsheet programs read Cyrillic text as UTF-8. */
function csvFile(res: ServerResponse, name: string, csv: string) {
  res.writeHead(200, {
    ...API_HEADERS,
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${name}"`,
  });
  res.end(`\uFEFF${csv}`);
}

/** A `from` or `to` day (YYYY-MM-DD, UTC) as the first or last millisecond of it; undefined when not given. */
function dayBound(params: URLSearchParams, name: "from" | "to"): number | undefined {
  const raw = params.get(name);
  if (!raw) return undefined;
  const start = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? Date.parse(`${raw}T00:00:00.000Z`) : NaN;
  // Date.parse rolls 31 February over into March, so the day must read back as written.
  if (!Number.isFinite(start) || !new Date(start).toISOString().startsWith(raw)) throw new HrvstError(`${name} must be a date like 2026-01-31`);
  return name === "from" ? start : start + 86_400_000 - 1;
}

/** A stored photo, as an image. Same no-store rules as the API; never run as anything but an image. */
function image(res: ServerResponse, photo: { type: string; bytes: Buffer }) {
  res.writeHead(200, {
    ...API_HEADERS,
    "content-type": photo.type,
    "content-length": String(photo.bytes.length),
    "content-disposition": "inline",
    "content-security-policy": "default-src 'none'; sandbox",
  });
  res.end(photo.bytes);
}

/**
 * Per-person request budget per minute (services are not limited). Writes have a smaller budget than reads.
 * HRVST_RATE_READS / HRVST_RATE_WRITES override the defaults; 0 turns a limit off.
 */
export function createRateLimiter(reads = 300, writes = 60, now = () => Date.now()) {
  const windows = new Map<string, { start: number; reads: number; writes: number }>();
  // Past 50,000 people, expired windows are swept at most every 10 s, not on every new window.
  let lastSweep = -Infinity;
  return function allow(key: string, write: boolean): boolean {
    const t = now();
    let w = windows.get(key);
    if (!w || t - w.start >= 60_000) {
      w = { start: t, reads: 0, writes: 0 };
      windows.set(key, w);
      if (windows.size > 50_000 && t - lastSweep >= 10_000) {
        lastSweep = t;
        for (const [k, v] of windows) if (t - v.start >= 60_000) windows.delete(k);
      }
    }
    if (write) {
      if (writes > 0 && w.writes >= writes) return false;
      w.writes++;
    } else {
      if (reads > 0 && w.reads >= reads) return false;
      w.reads++;
    }
    return true;
  };
}

/** A rate from the environment: a whole number of 0 or more (0 = off); anything else keeps the default, never "off". */
export function rateFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`HRVST: ignoring rate limit "${raw}" (must be a whole number, 0 for off); using ${fallback}`);
    return fallback;
  }
  return value;
}

/**
 * A whole-number setting from the environment: blank means the default; anything else that is not a
 * whole number from `min` to `max` stops the server, so a typo never quietly turns a limit off.
 */
export function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0, max = 1_000_000): number {
  const raw = (env[name] ?? "").trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max} (got "${raw}")`);
  return value;
}

/**
 * The key one client's failed sign-ins are counted under. A single IPv6 subscriber usually holds a whole
 * /64 and can use a new address for every request, so IPv6 is counted per /64. IPv4 (also when written
 * as an IPv6-mapped address) and anything that is not an address is kept whole.
 */
export function authBucket(address: string): string {
  const bare = address.split("%")[0]!;
  if (!isIPv6(bare)) return address;
  // The URL parser gives one canonical spelling (lower case, "::" for the zeros, no dotted tail).
  const [head = "", tail] = new URL(`http://[${bare}]`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (groups.slice(0, 5).every((g) => g === "0") && groups[5] === "ffff") {
    return groups.slice(6).map((g) => parseInt(g, 16)).flatMap((n) => [n >> 8, n & 255]).join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * Failed sign-ins per client (see authBucket) per minute. Each unknown token is a question to the Cumulus
 * ID issuer, so a client that keeps sending bad tokens is told to wait instead of HRVST asking on its
 * behalf. HRVST_RATE_AUTH_FAILS overrides the default of 30; 0 turns it off.
 */
export function createAuthFailureGuard(limit = 30, now = () => Date.now()) {
  const windows = new Map<string, { start: number; fails: number }>();
  // As in the rate limiter: past 50,000 clients, expired windows are swept at most every 10 s.
  let lastSweep = -Infinity;
  return {
    // Only a failure opens a window: asking about a client that has not failed keeps nothing in memory.
    blocked(address: string): boolean {
      const w = windows.get(authBucket(address));
      return limit > 0 && w !== undefined && now() - w.start < 60_000 && w.fails >= limit;
    },
    fail(address: string): void {
      const key = authBucket(address);
      const t = now();
      let w = windows.get(key);
      if (!w || t - w.start >= 60_000) {
        w = { start: t, fails: 0 };
        windows.set(key, w);
        if (windows.size > 50_000 && t - lastSweep >= 10_000) {
          lastSweep = t;
          for (const [k, v] of windows) if (t - v.start >= 60_000) windows.delete(k);
        }
      }
      w.fails++;
    },
  };
}

/**
 * The address failed sign-ins are counted against. Behind a reverse proxy set HRVST_TRUST_PROXY=1: the
 * last X-Forwarded-For entry (the one the proxy itself added) is used. Otherwise the socket address.
 */
export function authClientKey(req: IncomingMessage, trustProxy = /^(1|true|on|yes)$/i.test(process.env.HRVST_TRUST_PROXY ?? "")): string {
  if (trustProxy) {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((a) => a.trim()).filter(Boolean);
    if (forwarded.length) return forwarded[forwarded.length - 1]!;
  }
  return clientAddress(req) ?? "unknown";
}

/** An organisation name for buyer access: optional, but text of at most 120 characters when given. */
export function orgNameOf(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120) throw new HrvstError("orgName must be text of at most 120 characters");
  return value.trim();
}

/**
 * The sites a person may be sent back to: the origins in HRVST_RETURN_ORIGINS (comma separated) and the
 * one HRVST_RETURN_URL is on. An entry that is not an http(s) address throws, so a typo (a missing
 * "https://") stops the server instead of leaving the list empty, which would allow every site.
 */
export function returnOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const entries: Array<[name: string, value: string]> = (env.HRVST_RETURN_ORIGINS ?? "").split(",").map((v) => ["HRVST_RETURN_ORIGINS", v.trim()]);
  entries.push(["HRVST_RETURN_URL", (env.HRVST_RETURN_URL ?? "").trim()]);
  const out = new Set<string>();
  for (const [name, raw] of entries) {
    if (!raw) continue;
    let url: URL | undefined;
    try {
      url = new URL(raw);
    } catch {
      url = undefined;
    }
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
      throw new Error(`${name}: "${raw.slice(0, 80)}" is not a web address such as https://hrvst.example`);
    }
    out.add(url.origin);
  }
  return out;
}

/**
 * Where Stripe may send a person back after Checkout or the billing portal. Once any return site is
 * configured (returnOrigins), only those are accepted, so HRVST cannot be used to bounce someone to
 * another site. With none set, any http(s) address is accepted (development).
 */
export function checkReturnUrl(value: string, env: NodeJS.ProcessEnv = process.env): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HrvstError("returnUrl is required");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new HrvstError("returnUrl is required");
  const allowed = returnOrigins(env);
  if (allowed.size && !allowed.has(url.origin)) throw new HrvstError("returnUrl must be on one of HRVST's own sites", 400);
  return value;
}

/**
 * The chunks of a request body, for a reader that may stop early. By default leaving the loop destroys the
 * request, which leaves the rest unread on a paused socket: the connection never finishes and server.close()
 * never returns. A reader that gives up calls req.resume() afterwards, so the rest is read and thrown away.
 */
function bodyChunks(req: IncomingMessage) {
  return req.iterator({ destroyOnReturn: false });
}

/** A request for the @conjure, @scalvs and @search bridges; an oversized body is a 413, not a 500. */
async function webRequest(req: IncomingMessage): Promise<Request> {
  try {
    return await toWebRequest({ method: req.method, url: req.url, headers: req.headers, [Symbol.asyncIterator]: () => bodyChunks(req) });
  } catch (error) {
    req.resume();
    if (error instanceof Error && error.message === "body too large") throw new HrvstError("body too large", 413);
    throw error;
  }
}

/** A bridge reply carries the same no-store, no-sniff, no-frame headers as every other API reply. */
async function sendBridgeResponse(res: ServerResponse, response: Response) {
  for (const [name, value] of Object.entries(API_HEADERS)) if (name !== "content-type" || !response.headers.has(name)) res.setHeader(name, value);
  await sendWebResponse(res, response);
}

/** The request target as a URL, or null when it cannot be parsed (it then gets a 400). */
export function requestUrl(target: string | undefined): URL | null {
  try {
    return new URL(target || "/", "http://localhost");
  } catch {
    return null;
  }
}

/** The web app takes an import of up to 190,000 characters; in UTF-8 one can be three bytes. */
const IMPORT_BODY_LIMIT = 600_000;

async function readBody(req: IncomingMessage, limit = 200_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of bodyChunks(req)) {
      size += (chunk as Buffer).length;
      if (size > limit) throw new HrvstError("body too large", 413);
      chunks.push(chunk as Buffer);
    }
  } catch (error) {
    req.resume();
    throw error;
  }
  if (!chunks.length) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HrvstError("body is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HrvstError("body must be an object");
  return parsed as Record<string, unknown>;
}

/**
 * A harvest report as CSV: the first list of rows found in it (top level or one level down), flattened.
 * Nested objects become JSON text in their cell.
 */
export function reportCsv(report: unknown): string {
  const sections: Array<[string, unknown[]]> = [];
  if (Array.isArray(report)) sections.push(["", report]);
  else if (report && typeof report === "object") for (const [k, v] of Object.entries(report)) if (Array.isArray(v)) sections.push([k, v]);
  const rows: unknown[][] = [];
  const keys = new Set<string>();
  for (const [, list] of sections) for (const r of list) if (r && typeof r === "object") for (const k of Object.keys(r)) keys.add(k);
  const header = [...(sections.length > 1 ? ["section"] : []), ...keys];
  for (const [section, list] of sections) {
    for (const r of list) {
      const o = (r && typeof r === "object" ? r : { value: r }) as Record<string, unknown>;
      const cells = [...keys].map((k) => (o[k] !== null && typeof o[k] === "object" ? JSON.stringify(o[k]) : o[k]));
      rows.push(sections.length > 1 ? [section, ...cells] : cells);
    }
  }
  return toCsv(header, rows);
}

/**
 * Services send HRVST_API_TOKEN; people send their Cumulus ID token and act only as themselves. An
 * admin is a person whose issuer-verified email is in the env allow-list (cid.ts adminAddresses): they
 * may name another owner and call service-only routes.
 */
/** How long a harvest report is answered from cache. */
const REPORT_CACHE_MS = 30_000;

type Caller = { kind: "service" } | { kind: "person"; profile: CidProfile; admin: boolean };

/**
 * Where checkout or the billing portal sends the person back: the one asked for, else HRVST_RETURN_URL.
 * It must be an http(s) URL, and once HRVST_RETURN_URL is set, on that same origin or one of `also`
 * (HRVST_RETURN_ORIGINS), so a checkout link cannot be made to land somewhere else after payment. The parsed, canonical form is passed on (at most
 * 2048 characters), never the raw text: a backslash, tab or newline that this check reads one way could be
 * read another way by Stripe or the revenue Worker.
 */
export function billingReturnUrl(asked: unknown, configured: string | undefined, also: ReadonlySet<string> = new Set()): string {
  const raw = asked === undefined || asked === null || asked === "" ? (configured ?? "") : textFrom(asked, "returnUrl");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HrvstError("returnUrl is required");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new HrvstError("returnUrl is required");
  if (configured) {
    let home: string | undefined;
    try {
      home = new URL(configured).origin;
    } catch {
      home = undefined;
    }
    if (home && url.origin !== home && !also.has(url.origin)) throw new HrvstError(`returnUrl must be on ${home}`);
  }
  if (url.href.length > 2048) throw new HrvstError("returnUrl must be at most 2048 characters");
  return url.href;
}

async function caller(
  req: IncomingMessage,
  token: string | undefined,
  verifyCid: (t: string) => Promise<CidProfile | null>,
  admins: Admins = { emails: new Set(), cids: new Set() },
): Promise<Caller | null> {
  const header = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
  if (header) {
    // Whatever was presented decides the kind of caller — never less checking because
    // no service token happens to be configured.
    if (token) {
      const a = Buffer.from(header);
      const b = Buffer.from(token);
      if (a.length === b.length && timingSafeEqual(a, b)) return { kind: "service" };
    }
    const profile = await verifyCid(header);
    return profile ? { kind: "person", profile, admin: isAdmin(profile, admins) } : null;
  }
  // Nothing presented: refused once a service token exists; without one (a plain
  // local deployment) calls act as a service, as before.
  return token ? null : { kind: "service" };
}

/** The owner a call acts for: a person is always their own CID; a service names one; an admin may name one. */
function ownerFor(who: Caller, asked: unknown): string {
  if (who.kind === "service" || who.admin) {
    // A service names the owner it acts for, and an admin may name one: either way it must be text.
    if (who.kind === "service" || (asked !== undefined && asked !== null && asked !== "")) {
      if (asked !== undefined && asked !== null && typeof asked !== "string") throw new HrvstError("owner must be a Cumulus ID");
      const named = (asked ?? "").trim();
      // HRVST's own books are not people: acting as one would spend the rewards held for every other buyer.
      if (named === ESCROW || named === "platform") throw new HrvstError("that account is HRVST's own and cannot act", 403);
      return named;
    }
    return who.profile.cid;
  }
  if (asked !== undefined && asked !== null && asked !== "" && asked !== who.profile.cid) throw new HrvstError("you can only act as your own Cumulus ID", 403);
  return who.profile.cid;
}

/** Some routes are for HRVST's own services (the Conductor bridge, settlement) and admins, never for other people. */
function serviceOnly(who: Caller) {
  if (who.kind !== "service" && !who.admin) throw new HrvstError("this route is for services", 403);
}

/** The CID a person acts as; undefined for a service, which may act for anyone. */
function actorOf(who: Caller): string | undefined {
  return who.kind === "person" ? who.profile.cid : undefined;
}

/** ?q=&minQuality=&maxPrice=&use=&sort= — blank values are ignored; bad ones are a 400. */
function marketFilter(params: URLSearchParams): MarketFilter {
  const num = (name: string, min: number, max: number) => {
    const raw = params.get(name);
    if (raw === null || raw.trim() === "") return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) throw new HrvstError(`${name} must be between ${min} and ${max}`);
    return value;
  };
  const sort = params.get("sort") || undefined;
  if (sort && !["newest", "cheapest", "quality", "urgent"].includes(sort)) throw new HrvstError("sort must be newest, cheapest, quality or urgent");
  const category = params.get("category") || undefined;
  if (category && !CATEGORIES.includes(category as Category)) throw new HrvstError(`category must be one of ${CATEGORIES.join(", ")}`);
  const tag = params.get("tag")?.trim().toLowerCase() || undefined;
  if (tag && tag.length > 24) throw new HrvstError("tag is too long");
  const q = params.get("q") || undefined;
  if (q && q.length > 120) throw new HrvstError("q is too long");
  return {
    q,
    minQuality: num("minQuality", 0, 1),
    maxPrice: num("maxPrice", 1, 1_000_000),
    use: params.get("use") || undefined,
    category: category as Category | undefined,
    tag,
    minSeverity: num("minSeverity", 1, 5),
    ...nearFilter(params, num),
    ...(params.get("withPhoto") === "1" || params.get("withPhoto") === "true" ? { withPhoto: true } : {}),
    ...threadFilter(params.get("thread")),
    ...factFilter(params.get("fact")),
    ...barcodeFilter(params.get("barcode")),
    sort: sort as MarketSort | undefined,
  };
}

/**
 * Group commit: every call made before the pending save runs shares that one save, so many writes at
 * once cost one rewrite of the data file instead of one each. The promise settles once the save is done;
 * a failed save rejects every call that was waiting on it. With nothing to save it resolves at once.
 */
export function createCommitter(save: () => void, enabled: () => boolean = () => true): () => Promise<void> {
  let pending: Promise<void> | null = null;
  return () => {
    if (!enabled()) return Promise.resolve();
    pending ??= new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        pending = null;
        try {
          save();
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    return pending;
  };
}

/** How many full data downloads (`GET /v1/me/export`) one person may make a minute. */
export const EXPORTS_PER_MINUTE = 3;

/**
 * limit (1 to 500) and offset for a long list. Without either, the whole list goes out; with either,
 * x-total-count says how many there are in all. (MARKET_PAGE is kept as the size a client usually asks for.)
 */
export const MARKET_PAGE = 200;
export const MARKET_PAGE_MAX = 500;
function pageOf(params: URLSearchParams): { offset?: number; limit?: number } {
  const whole = (name: string, min: number, max: number) => {
    const raw = params.get(name);
    if (raw === null || raw.trim() === "") return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) throw new HrvstError(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  return { limit: whole("limit", 1, MARKET_PAGE_MAX), offset: whole("offset", 0, 10_000_000) };
}

/** A text field from a request body: text or a number as given, missing or null as "", anything else a 400. */
function text(body: Record<string, unknown>, key: string): string {
  return textFrom(body[key], key);
}

/** category, tags (an array or a comma list) and severity from a request body; the store checks them. */
function captureDetails(body: Record<string, unknown>): Details {
  const out: Details = {};
  if (body.category !== undefined && body.category !== null && body.category !== "") out.category = text(body, "category") as Category;
  if (body.severity !== undefined && body.severity !== null && body.severity !== "") out.severity = typeof body.severity === "number" || typeof body.severity === "string" ? Number(body.severity) : NaN;
  if (body.tags !== undefined && body.tags !== null && body.tags !== "") {
    // In a comma list, a trailing or doubled comma leaves a blank piece; that is not a tag and does not count.
    out.tags = Array.isArray(body.tags) ? body.tags.map((t) => textFrom(t, "a tag")) : text(body, "tags").split(",").filter((t) => t.trim() !== "");
    if (out.tags.length > 5) throw new HrvstError("at most 5 tags");
  }
  if (body.facts !== undefined && body.facts !== null) out.facts = body.facts as Details["facts"];
  return out;
}

/** fact=<field>: only packets with that checklist field filled in. */
/** barcode=<GTIN>: only packets about that product (spaces and hyphens are ignored). */
function barcodeFilter(value: string | null): Pick<MarketFilter, "barcode"> {
  if (!value) return {};
  const digits = value.replace(/[\s-]/g, "");
  if (!isGtin(digits)) throw new HrvstError("barcode must be 8, 12, 13 or 14 digits with a valid check digit");
  return { barcode: digits };
}

function factFilter(value: string | null): Pick<MarketFilter, "fact"> {
  if (!value) return {};
  if (!FACT_KEYS.has(value)) throw new HrvstError(`fact must be a checklist field: ${[...FACT_KEYS].join(", ")}`);
  return { fact: value };
}

/** near=lat,lon and within=km (1 to 100, default 5). The point is snapped to the area grid like any area. */
function nearFilter(params: URLSearchParams, num: (name: string, min: number, max: number) => number | undefined): Pick<MarketFilter, "near" | "withinKm"> {
  const near = params.get("near");
  if (!near) return {};
  const [lat, lon, extra] = near.split(",");
  if (extra !== undefined || lon === undefined) throw new HrvstError("near must be lat,lon");
  return { near: coarseArea(lat, lon), withinKm: num("within", 1, 100) ?? 5 };
}

/**
 * Infinitum apps on other origins may send usage events from the browser. Only origins listed in
 * HRVST_USAGE_ORIGINS (comma separated, exact) get CORS headers, and only on /v1/usage/ paths.
 */
export function usageOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>();
  for (const raw of (env.HRVST_USAGE_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean)) {
    // Compared as the browser sends Origin: lower-case host, default port dropped, IDN as punycode.
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new Error(`HRVST_USAGE_ORIGINS: "${raw.slice(0, 80)}" is not an origin such as https://veil.example`);
    }
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new Error(`HRVST_USAGE_ORIGINS: ${u.origin} must use https`);
    if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) {
      throw new Error(`HRVST_USAGE_ORIGINS: "${raw.slice(0, 80)}" must be an origin only, with no path, query or user name`);
    }
    out.add(u.origin);
  }
  return out;
}

/** thread=<packet id>: every listed packet in that line of observations. */
function threadFilter(value: string | null): Pick<MarketFilter, "thread"> {
  if (!value) return {};
  if (!/^pkt_[0-9a-f-]{1,60}$/.test(value)) throw new HrvstError("thread must be a packet id");
  return { thread: value };
}

/**
 * A placeClass or category as typed into a spreadsheet: "Public Building" means public_building.
 * Anything that is not text is left alone, to be refused as before.
 */
function importToken(value: unknown): unknown {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/[\s-]+/g, "_") : value;
}

function place(value: unknown): PlaceClass {
  if (typeof value !== "string" || !PLACES.has(value as PlaceClass)) throw new HrvstError("invalid placeClass");
  return value as PlaceClass;
}

export interface HrvstServerOptions {
  /** When set, used instead of the process switch and the saved preference. */
  geo?: GeoHook | null;
  /** Environment for the geo switch when `geo` is omitted. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Receives one geo log line per request while the hook is open. */
  geoLog?: (line: string) => void;
  /**
   * Receives one JSON line per finished request: time, method, path (never the query, which can hold
   * search text or a position), status, milliseconds and the kind of caller (never who). Off when omitted.
   */
  accessLog?: ((line: string) => void) | null;
}

/** Counters behind GET /v1/stats. */
export type ServerStats = {
  startedAt: number;
  requests: number;
  byStatus: Record<"2xx" | "3xx" | "4xx" | "5xx", number>;
  rateLimited: number;
  saves: number;
  lastSaveMs: number;
  maxSaveMs: number;
};

/** The access log is on by default for the server command; HRVST_ACCESS_LOG=off turns it off. */
export function accessLogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|off|false|no)$/i.test(env.HRVST_ACCESS_LOG?.trim() ?? "");
}

export function createHrvstServer(
  token = process.env.HRVST_API_TOKEN,
  verifyCid: CidVerifier = createCidVerifier(),
  revenue: RevenueClient | null = billingEnabled() ? createRevenueClient() : null,
  options?: HrvstServerOptions,
): ReturnType<typeof createServer> {
  const store = getBackend();
  const env = options?.env ?? process.env;
  // MIL field observations are a separate store. Unset edition: no store, and /v1/mil is not found.
  const mil = openMilStore(env);
  // The MIL edition has no plan card, even if a revenue client was passed in.
  const plans = mil ? null : revenue;
  const milCommit = mil ? createCommitter(() => mil.save(), () => Boolean(mil.file)) : null;
  const geo = options?.geo !== undefined ? options.geo : openGeoHook(env);
  const geoLog = options?.geoLog ?? ((line: string) => console.log(line));
  const reportCache = new Map<string, { at: number; report: unknown }>();
  // Forever admins, from env only (INFINITUM_ADMIN_EMAILS, HRVST_ADMINS); none when unset.
  const admins = adminAddresses(env);
  // @conjure: POST /v1/conjure { text, context?, source? } and GET /v1/conjure/<ticket>, as ?owner=<CID>.
  // `conjure` replaces the client the helper would build (its synced types don't list it): ours refuses redirects.
  const conjureOptions = { prefix: "/v1/conjure", source: "hrvst", conjure: conjureClient(process.env) };
  const conjure = conjureRoutesFromEnv(process.env, conjureOptions);
  // @scalvs / @scalus: POST /v1/openclaw { text, context? } asks the SCALVS agent (OpenClaw), as ?owner=<CID>.
  // Off until OPENCLAW_GATEWAY_URL and OPENCLAW_GATEWAY_TOKEN are set.
  const openclaw = openClawRoutesFromEnv(process.env, { prefix: "/v1/openclaw", product: "hrvst", fetch: noRedirectFetch });
  // @search: POST /v1/search { query } or { text: "@search ..." } — Infinitum Search, a web answer with
  // numbered sources, as ?owner=<CID>. Only the typed question goes out. Off until a search engine is set.
  // Answers go to Google's free Gemini tier first when GEMINI_API_KEY is set, then the existing AI_BASE_URL / OmniRoute.
  const search = searchRoutesFromEnv(process.env, { prefix: "/v1/search", chat: searchAnswerChat(process.env) });
  const stats: ServerStats = { startedAt: Date.now(), requests: 0, byStatus: { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 }, rateLimited: 0, saves: 0, lastSaveMs: 0, maxSaveMs: 0 };
  // Ontology action audit log: append-only and hash-chained. Kept in memory unless
  // HRVST_ONTOLOGY_AUDIT_FILE names a JSON Lines file (re-verified when the server starts).
  const ontologyAudit = new AuditLog({ file: env.HRVST_ONTOLOGY_AUDIT_FILE?.trim() || undefined });
  const accessLog = options?.accessLog ?? null;
  // Each reply waits until its change is on disk; changes made meanwhile share one save.
  const commit = createCommitter(() => {
    const t0 = performance.now();
    store.save();
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    stats.saves++;
    stats.lastSaveMs = ms;
    stats.maxSaveMs = Math.max(stats.maxSaveMs, ms);
  }, () => Boolean(store.file));
  // The web app: GET / and /app/*, signed in with Cumulus ID in the browser.
  const web = createWebApp();
  // Once a minute: retire expired packets, lapse overdue missions and post repeating missions that fell
  // due; save only when something changed.
  const sweeper = setInterval(() => {
    try {
      const done = store.sweep();
      if (done.packetsRetired || done.missionsLapsed || done.reminders || done.missionsPosted) store.save();
    } catch (error) {
      console.error("HRVST sweep failed:", error);
    }
  }, 60_000);
  sweeper.unref();
  const corsOrigins = usageOrigins();
  // At start and once an hour: forget usage events past their retention period.
  const prune = () => {
    try {
      // Roll up first, so the days about to leave raw retention are counted before their events go.
      if (store.usage.rollup() + store.usage.prune() + store.pruneCohortSales()) store.save();
    } catch (error) {
      console.error("HRVST usage prune failed:", error);
    }
  };
  // The first one waits for the caller's start-up work (the backup of the data file as it was), and does not
  // depend on the process staying up for an hour.
  const firstPrune = setImmediate(prune);
  const pruner = setInterval(prune, 60 * 60_000);
  pruner.unref();
  // Backups of the data file every HRVST_BACKUP_HOURS into HRVST_BACKUP_DIR, when both a data file and a
  // backup folder are set.
  const backups = backupSchedule(process.env);
  let backupTimer: ReturnType<typeof setInterval> | undefined;
  if (backups && store.file) {
    const file = store.file;
    const timer = backupTimer = setInterval(() => {
      try {
        backupDataFile(file, backups.dir, backups.keep);
      } catch (error) {
        console.error("HRVST backup failed:", error);
      }
    }, backups.hours * 60 * 60_000);
    timer.unref();
  }
  const authGuard = createAuthFailureGuard(rateFromEnv(process.env.HRVST_RATE_AUTH_FAILS, 30));
  const allow = createRateLimiter(rateFromEnv(process.env.HRVST_RATE_READS, 300), rateFromEnv(process.env.HRVST_RATE_WRITES, 60));
  const allowExport = createRateLimiter(EXPORTS_PER_MINUTE, 0);
  const server = createServer((req, res) => {
    // Nothing may escape the handler: an unhandled rejection stops the whole process for everyone.
    handle(req, res).catch((error: unknown) => {
      console.error(`HRVST ${req.method} request failed outside the router:`, error);
      if (res.headersSent) return void res.destroy();
      try {
        json(res, 500, { error: "internal error" });
      } catch {
        res.destroy();
      }
    });
  });
  async function handle(req: IncomingMessage, res: ServerResponse) {
    // A request target such as "//[" is not a URL: a 400, never a crash.
    const url = requestUrl(req.url);
    if (!url) return json(res, 400, { error: "bad request target" });
    const parts = url.pathname.split("/").filter(Boolean);
    const t0 = performance.now();
    const method = req.method;
    // HEAD on the API answers like GET without a body (Node drops the body: the reply was made for HEAD).
    if (method === "HEAD" && parts[0] === "v1") req.method = "GET";
    let callerKind = "none";
    res.once("close", () => {
      const status = res.headersSent ? res.statusCode : 0;
      stats.requests++;
      const cls = `${Math.floor(status / 100)}xx`;
      if (cls in stats.byStatus) stats.byStatus[cls as keyof ServerStats["byStatus"]]++;
      if (status === 429) stats.rateLimited++;
      if (!accessLog) return;
      try {
        accessLog(JSON.stringify({
          t: new Date().toISOString(),
          method,
          path: url.pathname.length > 200 ? `${url.pathname.slice(0, 200)}…` : url.pathname,
          status,
          ms: Math.round(performance.now() - t0),
          caller: callerKind,
          ...(res.writableFinished ? {} : { aborted: true }),
        }));
      } catch {
        // A log that cannot be written must not take the server down.
      }
    });
    try {
      let routingNote: string | undefined;
      if (geo) {
        try {
          const annotation = geo.annotate(authClientKey(req), headerHost(req));
          geoLog(formatGeoLog(req.method ?? "GET", url.pathname, annotation));
          const note = geoRoutingNote(annotation);
          if (note) {
            routingNote = note;
            res.setHeader("x-hrvst-geo", note);
          }
        } catch (error) {
          console.error(`geo lookup failed: ${error instanceof Error ? error.message : "failed"}`);
        }
      }
      const origin = String(req.headers.origin ?? "");
      if (url.pathname.startsWith("/v1/usage/") && corsOrigins.has(origin)) {
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("vary", "origin");
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "access-control-allow-methods": "GET, POST",
            "access-control-allow-headers": "authorization, content-type, idempotency-key",
            "access-control-max-age": "600",
          });
          return void res.end();
        }
      }
      if (url.pathname === "/healthz") {
        const health: Record<string, unknown> = { ok: true, product: "hrvst", storage: store.file ? "file" : "memory" };
        if (mil) {
          health.edition = "mil";
          health.billing = false;
          health.milStorage = mil.file ? "file" : "memory";
        }
        return json(res, 200, health);
      }
      // Public and token-free: which social providers the sign-in screen may name (issuer-filtered, see cid.ts).
      if (url.pathname === "/v1/sign-in/providers" && req.method === "GET") return json(res, 200, { providers: await signInProviders() });
      if (mil && (req.method === "GET" || req.method === "HEAD")) {
        const asset = milAsset(url.pathname);
        if (asset) {
          const headers: Record<string, string | string[]> = {
            "content-type": asset.type,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
            "x-frame-options": "DENY",
          };
          if (asset.type.startsWith("text/html")) headers["content-security-policy"] = MIL_PAGE_CSP;
          res.writeHead(200, headers);
          res.end(req.method === "HEAD" ? undefined : asset.body);
          return;
        }
      }
      if (web(req.method ?? "GET", url.pathname, res)) return;
      if (parts[0] !== "v1") throw new HrvstError("not found", 404);
      // The service token never counts; only Cumulus ID tokens are checked against the failure budget.
      const clientKey = authClientKey(req);
      const who = await caller(req, token, (cidToken) => {
        // A token already known good asks the issuer nothing, so it is not held back by others' failures.
        if (authGuard.blocked(clientKey) && !verifyCid.known?.(cidToken)) {
          res.setHeader("retry-after", "60");
          throw new HrvstError("too many failed sign-ins; try again in a minute", 429);
        }
        return verifyCid(cidToken).catch((error: unknown) => {
          // The issuer is down: "try again", never "sign in again", and not a failed sign-in.
          if (!(error instanceof CidUnavailableError)) throw error;
          console.error(`HRVST: ${error.message}`);
          // Still counted per client, so a flood of tokens the issuer chokes on is held back too.
          authGuard.fail(clientKey);
          res.setHeader("retry-after", "30");
          throw new HrvstError("Cumulus ID cannot be reached right now; try again shortly", 503);
        });
      }, admins);
      if (who) callerKind = who.kind;
      if (!who) {
        // A request with no token at all asked the issuer nothing, so it does not count.
        if (req.headers.authorization) authGuard.fail(clientKey);
        throw new HrvstError("sign in with Cumulus ID, or send the service token", 401);
      }
      const [, resource, id, action] = parts;
      const actor = actorOf(who);
      if (actor && !allow(actor, req.method !== "GET" && req.method !== "HEAD")) {
        res.setHeader("retry-after", "60");
        throw new HrvstError("too many requests; try again in a minute", 429);
      }
      // Every successful change is written to HRVST_DATA_FILE (when set) before the reply goes out. The
      // reply is fixed now, so a later change by another request cannot alter what this one says.
      const saved = async (status: number, data: unknown) => {
        const body = JSON.stringify(data);
        await commit();
        res.writeHead(status, API_HEADERS);
        res.end(body);
      };

      if (resource === "conjure") {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? "");
        const handled = await conjure(await webRequest(req), { user: owner || null });
        if (handled) return void (await sendBridgeResponse(res, handled));
      }

      if (resource === "openclaw" && !id) {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? "");
        const handled = await openclaw(await webRequest(req), { user: owner || null });
        if (handled) return void (await sendBridgeResponse(res, handled));
      }

      if (resource === "search" && !id) {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? "");
        const handled = await search(await webRequest(req), { user: owner || null });
        if (handled) return void (await sendBridgeResponse(res, handled));
      }

      // Plans and billing for the signed-in person, through the Infinitum revenue Worker (Stripe).
      // HRVST forwards the person's Cumulus ID token; it never holds a Stripe key.
      if (resource === "account" && id === "plan") {
        if (!plans) throw new HrvstError("not found", 404);
        if (who.kind !== "person") throw new HrvstError("sign in with Cumulus ID to see plans and billing", 403);
        const cidToken = req.headers.authorization!.replace(/^Bearer\s+/i, "");
        if (!action && req.method === "GET") {
          const [catalog, current] = await Promise.all([plans.catalog(), plans.entitlement(cidToken)]);
          return json(res, 200, planCard(catalog, current, returnNotice(url.searchParams.get("billing"))));
        }
        if (req.method === "POST" && action) {
          const body = await readBody(req);
          const returnUrl = checkReturnUrl(billingReturnUrl(body.returnUrl, process.env.HRVST_RETURN_URL, returnOrigins()));
          if (action === "checkout") {
            const planId = text(body, "planId");
            if (planId === BUYER_PLAN) return json(res, 200, await startBuyerAccess(plans, cidToken, returnUrl, orgNameOf(body.orgName)));
            return json(res, 200, { status: "checkout", url: (await plans.checkout(cidToken, planId, returnUrl)).url });
          }
          if (action === "portal") return json(res, 200, await plans.portal(cidToken, returnUrl));
        }
        throw new HrvstError("not found", 404);
      }

      // Your data: download everything HRVST holds about you, or erase it.
      if (resource === "me" && id === "export" && !action && req.method === "GET") {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? undefined);
        if (!owner) throw new HrvstError("owner is required");
        // Building an export with every photo inside blocks the server for a while: a person gets a few a minute.
        if (actor && !allowExport(actor, false)) {
          res.setHeader("retry-after", "60");
          throw new HrvstError(`at most ${EXPORTS_PER_MINUTE} downloads a minute; try again shortly`, 429);
        }
        res.setHeader("content-disposition", 'attachment; filename="hrvst-export.json"');
        return json(res, 200, store.exportFor(owner));
      }
      // Your credit statement as a spreadsheet: every earning, purchase, hold and refund, with the balance.
      if (resource === "me" && id === "statement.csv" && !action && req.method === "GET") {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? undefined);
        if (!owner) throw new HrvstError("owner is required");
        const range = { from: dayBound(url.searchParams, "from"), to: dayBound(url.searchParams, "to") };
        return csvFile(res, "hrvst-statement.csv", statementCsv(store.ledgerFor(owner), range));
      }
      if (resource === "me" && id === "erase" && !action && req.method === "POST") {
        const body = await readBody(req);
        if (body.confirm !== "erase") throw new HrvstError('send { "confirm": "erase" } to erase your data');
        const owner = ownerFor(who, body.owner);
        if (!owner) throw new HrvstError("owner is required");
        reportCache.clear(); // an erased person leaves no trace in a cached report either
        return await saved(200, store.eraseAccount(owner));
      }

      // A service sees the whole board; a person sees their own silo, credits and grants, and open missions.
      if (resource === "board" && req.method === "GET") return json(res, 200, actor ? store.snapshotFor(actor) : store.snapshot());

      // The market: listed packets without owner or observation. Licensees collect at /v1/grants/:id.
      if (resource === "market" && req.method === "GET" && !id) {
        const { offset, limit } = pageOf(url.searchParams);
        // No limit or offset: the whole list, as before. With either, one page and the total in x-total-count.
        if (offset === undefined && limit === undefined) return json(res, 200, store.market(marketFilter(url.searchParams)));
        const found = store.marketPage(marketFilter(url.searchParams), offset ?? 0, limit);
        res.setHeader("x-total-count", String(found.total));
        return json(res, 200, found.listings);
      }
      // Checklist summaries over a market search (same query parameters; category required).
      if (resource === "summaries" && !id && req.method === "GET") return json(res, 200, store.summaryOffer(marketFilter(url.searchParams), actor));
      if (resource === "summaries" && id === "buy" && req.method === "POST") {
        const body = await readBody(req);
        return await saved(201, store.buySummary(marketFilter(url.searchParams), ownerFor(who, body.buyer)));
      }
      // The checklist fields per category, for clients that build their own forms.
      if (resource === "checklists" && req.method === "GET" && !id) return json(res, 200, CHECKLISTS);
      // A person gets the last walk (redone whenever a packet is made or erased); a service walks afresh.
      if (resource === "proof" && !id && req.method === "GET") return json(res, 200, who.kind === "service" ? store.verifyChain() : store.chainReport());
      if (resource === "books" && !id && req.method === "GET") {
        serviceOnly(who);
        return json(res, 200, store.checkBooks());
      }
      // Everything this person licensed, as a spreadsheet. A service names the licensee with ?licensee=.
      if (resource === "grants" && id === "export.csv" && !action && req.method === "GET") {
        const licensee = ownerFor(who, url.searchParams.get("licensee") ?? undefined);
        if (!licensee) throw new HrvstError("licensee is required");
        return csvFile(res, "hrvst-purchases.csv", purchasesCsv(store.purchasesFor(licensee)));
      }
      if (resource === "grants" && id && !action && req.method === "GET") return json(res, 200, store.delivery(id, actor));
      if (resource === "grants" && id && action === "photo" && req.method === "GET") return image(res, store.photoOfGrant(id, actor));
      if (resource === "grants" && id && action === "ask-follow-up" && req.method === "POST") return await saved(200, store.askFollowUp(id, actor));
      if (resource === "packets" && id && action === "remind" && req.method === "POST") {
        const body = await readBody(req);
        const days = body.days === null || body.days === undefined || body.days === "" || body.days === 0 ? null : numberFrom(body.days);
        return await saved(200, store.remindMe(id, days, actor));
      }

      // A photo on a capture not yet refined. HRVST rewrites the file without its metadata (EXIF, GPS,
      // XMP, comments, trailing bytes) before keeping it; the reply says what was taken out.
      if (resource === "captures" && id && action === "photo") {
        if (req.method === "GET") return image(res, store.photoOfCapture(id, actor));
        if (req.method === "DELETE") return await saved(200, store.removePhoto(id, actor));
        if (req.method === "POST") {
          const body = await readBody(req, PHOTO_BODY_LIMIT);
          const photo = stripPhoto(decodePhoto(body.image));
          return await saved(201, store.addPhoto(id, photo, body.confirmClear === true, actor));
        }
      }

      // FIRM Suite: FIRM, FIRM Wallet, Firmament Network and $HRVST; with ?owner=, that CID's credits.
      if (resource === "firm" && req.method === "GET" && !id) {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? undefined) || undefined;
        return json(res, 200, firmSuite(owner, owner ? store.balance(owner) : undefined));
      }

      // Many captures at once: { csv } (a header line, then one capture per line) or { rows: [...] }.
      // No areas here; an import is notes typed or exported elsewhere, not a position.
      if (resource === "captures" && id === "import" && !action && req.method === "POST") {
        const body = await readBody(req, IMPORT_BODY_LIMIT);
        const owner = ownerFor(who, body.owner);
        if (!owner) throw new HrvstError("owner is required");
        let rows: unknown[];
        if (typeof body.csv === "string") rows = parseCsv(body.csv);
        else if (Array.isArray(body.rows)) rows = body.rows;
        else throw new HrvstError("send csv text or a rows array");
        if (rows.length > IMPORT_MAX_ROWS) throw new HrvstError(`at most ${IMPORT_MAX_ROWS} rows in one import`);
        const prepared = rows.map((row) => {
          try {
            if (!row || typeof row !== "object" || Array.isArray(row)) throw new HrvstError("a row must be an object");
            const r = row as Record<string, unknown>;
            if (r.area !== undefined) throw new HrvstError("an import cannot carry an area");
            const tags = typeof r.tags === "string" ? r.tags.replace(/;/g, ",") : r.tags;
            return {
              note: text(r, "note"),
              placeLabel: text(r, "placeLabel"),
              placeClass: place(importToken(r.placeClass) || "street"),
              mediaKind: "note" as const,
              ...captureDetails({ ...r, category: importToken(r.category), tags }),
            };
          } catch (error) {
            if (error instanceof HrvstError) return { error: error.message };
            throw error;
          }
        });
        return await saved(201, store.importCaptures(owner, prepared, body.refine === true));
      }

      // Built-in usage collection for Infinitum user files (usage.ts). A signed-in person's product
      // creates the collection record by sending events. A service token cannot collect for them.
      // Group reports on pooled usage: anyone signed in sees which exist; a buyer (or a service for one) buys.
      // The event catalog: the typed, versioned schemas products send. Anyone signed in (or a service) may read it.
      if (resource === "usage" && id === "catalog" && !action && req.method === "GET") {
        // `?event=search.submit` (or `:v1`) returns that one schema, so a product can check its own event without the whole catalog.
        const event = url.searchParams.get("event");
        if (event === null) return json(res, 200, { reserved: RESERVED, events: catalog() });
        const one = catalogEntry(event);
        if (!one) throw new HrvstError("unknown event", 404);
        return json(res, 200, { reserved: RESERVED, event: one });
      }

      // Harvest analytics for Infinitum's own services: aggregate reports over people's usage, never a list of
      // people. Every row covers at least REPORT_MIN_PEOPLE people; smaller rows are left out.
      if (resource === "harvest") {
        serviceOnly(who);
        if (req.method !== "GET") throw new HrvstError("not found", 404);
        if (!id) return json(res, 200, { reports: REPORTS, minPeople: REPORT_MIN_PEOPLE, apps: store.usage.apps() });
        if (id === "ingest" && !action) return json(res, 200, store.usage.ingest());
        // The retention and privacy thresholds this server enforces, as numbers, for the store disclosures and the privacy review.
        if (id === "policy" && !action) {
          return json(res, 200, {
            rawEventKeepDays: USAGE_RETENTION_DAYS,
            dailyRollupKeepDays: DAILY_KEEP_DAYS,
            eventsPerPersonCap: USAGE_EVENTS_PER_PERSON,
            appDailyEventLimit: USAGE_APP_DAILY_EVENTS,
            personEventsPerMinute: USAGE_PERSON_EVENTS_PER_MINUTE,
            batchMax: USAGE_BATCH,
            minPeopleInReports: REPORT_MIN_PEOPLE,
            minPeopleInDaily: DAILY_MIN_PEOPLE,
            minPeopleInCohorts: COHORT_MIN_PEOPLE,
          });
        }
        // Today's use of each app's daily quota (counts only; a product team reads this before a limit bites).
        if (id === "quota" && !action) return json(res, 200, { day: new Date().toISOString().slice(0, 10), apps: store.usage.quotaStatus() });
        // Usage dashboard: every app side by side, this window against the one before (rollups only, no person named).
        if ((id === "dashboard" || id === "dashboard.csv") && !action) {
          const days = Number(url.searchParams.get("days") ?? 30);
          if (!Number.isInteger(days) || days < 1 || days > 180) throw new HrvstError("days must be 1 to 180");
          if (id === "dashboard.csv") {
            return csvFile(res, `hrvst-dashboard-${days}d.csv`, dashboardCsv(store.usage.dashboard(days)));
          }
          return json(res, 200, { days, minPeople: DAILY_MIN_PEOPLE, apps: store.usage.dashboard(days) });
        }
        // Anomalies: days that break the recent baseline for an app (rollups only, no person named).
        if (id === "anomalies" && !action) {
          const app = checkApp(url.searchParams.get("app"));
          const days = Number(url.searchParams.get("days") ?? 30);
          if (!Number.isInteger(days) || days < 1 || days > DAILY_KEEP_DAYS) throw new HrvstError(`days must be 1 to ${DAILY_KEEP_DAYS}`);
          return json(res, 200, { app, days, flags: store.usage.anomalies(app, days) });
        }
        // Daily trends from the rollups, which outlive the raw events (up to DAILY_KEEP_DAYS).
        // `daily.csv` is the same rows as a spreadsheet: one line per day, counts only.
        if ((id === "daily" || id === "daily.csv") && !action) {
          const app = checkApp(url.searchParams.get("app"));
          const days = Number(url.searchParams.get("days") ?? 90);
          if (!Number.isInteger(days) || days < 1 || days > DAILY_KEEP_DAYS) throw new HrvstError(`days must be 1 to ${DAILY_KEEP_DAYS}`);
          store.usage.rollup();
          const daily = store.usage.dailyReport(app, days);
          if (id === "daily.csv") {
            return csvFile(res, `hrvst-${app}-daily.csv`, dailyCsv(daily.series));
          }
          return json(res, 200, { app, days, minPeople: DAILY_MIN_PEOPLE, ...daily });
        }
        const csv = id.endsWith(".csv");
        const name = csv ? id.slice(0, -4) : id;
        const app = checkApp(url.searchParams.get("app"));
        const days = Number(url.searchParams.get("days") ?? 14);
        if (!Number.isInteger(days) || days < 1 || days > USAGE_RETENTION_DAYS) throw new HrvstError(`days must be 1 to ${USAGE_RETENTION_DAYS}`);
        const within = url.searchParams.get("within");
        const params = {
          steps: url.searchParams.get("steps"),
          ...(within !== null ? { withinMinutes: Number(within) } : {}),
          start: url.searchParams.get("start"),
          by: url.searchParams.get("by"),
        };
        // A report reads every person's events for the app (hundreds of ms at scale, on the one thread), so
        // the same report is answered from a 30-second cache; `live` is always fresh.
        if (name === "export") {
          if (csv) throw new HrvstError("the export is JSON; ask for one report as CSV", 400);
          const now = Date.now();
          const data = exportReports(store.usage.peopleEvents(app, days, now), days, now, params, REPORT_MIN_PEOPLE, days * 2 <= USAGE_RETENTION_DAYS ? store.usage.peopleEvents(app, days * 2, now) : undefined);
          res.writeHead(200, { ...API_HEADERS, "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="hrvst-${app}-export.json"` });
          return res.end(JSON.stringify({ app, days, generatedAt: new Date(now).toISOString(), minPeople: REPORT_MIN_PEOPLE, reports: data }));
        }
        // The trend compares this window with the one before it, so it reads twice the days.
        if (name === "trend" && days * 2 > USAGE_RETENTION_DAYS) throw new HrvstError(`days must be 1 to ${Math.floor(USAGE_RETENTION_DAYS / 2)} for the trend`);
        const cacheKey = JSON.stringify([name, app, days, params]);
        const hit = name === "live" ? undefined : reportCache.get(cacheKey);
        const now = hit && hit.at > Date.now() - REPORT_CACHE_MS ? hit.at : Date.now();
        const report = hit && hit.at === now ? hit.report : buildReport(name, store.usage.peopleEvents(app, name === "trend" ? days * 2 : days, now), days, now, params);
        if (name !== "live" && !(hit && hit.at === now)) {
          reportCache.delete(cacheKey);
          reportCache.set(cacheKey, { at: now, report });
          if (reportCache.size > 200) reportCache.delete(reportCache.keys().next().value!);
        }
        if (csv) {
          return csvFile(res, `hrvst-${app}-${name}.csv`, reportCsv(report));
        }
        return json(res, 200, { app, days, report: name, generatedAt: new Date(now).toISOString(), data: report });
      }

      if (resource === "usage" && id === "cohorts") {
        const days = Number(url.searchParams.get("days") ?? 14);
        if (!action && req.method === "GET") return json(res, 200, store.usage.cohortsAvailable(Number.isInteger(days) && days >= 1 && days <= USAGE_RETENTION_DAYS ? days : 14));
        if (action && parts[4] === "buy" && req.method === "POST") {
          const body = await readBody(req);
          const buyDays = body.days === undefined ? 14 : numberFrom(body.days);
          return await saved(201, store.buyCohort(checkApp(action), ownerFor(who, body.buyer), buyDays));
        }
        throw new HrvstError("not found", 404);
      }
      if (resource === "usage") {
        const sub = id;
        // A checkpoint (SHA-256 over one app's events) so a product can confirm a retry landed once.
        // A person reads their own; a service or an admin names ?owner=.
        if (sub === "checkpoint" && !action && req.method === "GET") {
          const owner = ownerFor(who, url.searchParams.get("owner") ?? undefined);
          if (!owner) throw new HrvstError("owner is required", 400);
          return json(res, 200, store.usage.checkpoint(owner, checkApp(url.searchParams.get("app"))));
        }
        // Collection is always the signed-in person's own: a service (or an admin) cannot write into another file.
        if (!actor) throw new HrvstError("usage is collected for the person signed in with Cumulus ID", 403);
        if (!sub && req.method === "GET") return json(res, 200, store.usage.overview(actor));
        if (sub === "consents" && req.method === "POST" && !action) {
          const body = await readBody(req);
          return await saved(201, store.usage.grant(actor, checkApp(body.app)));
        }
        if (sub === "consents" && action && parts[4] === "pool" && req.method === "POST") {
          const body = await readBody(req);
          return await saved(200, store.usage.setPooled(actor, checkApp(action), body.pooled === true));
        }
        if (sub === "consents" && action && parts[4] === "revoke" && req.method === "POST") {
          reportCache.clear();
          return await saved(200, store.usage.revoke(actor, checkApp(action)));
        }
        if (sub === "events" && req.method === "POST") {
          const body = await readBody(req);
          // A retry-safe batch: the Idempotency-Key header (or body.batchKey) stores a resent batch once.
          const header = req.headers["idempotency-key"];
          const batchKey = body.batchKey ?? (typeof header === "string" && header ? header : undefined);
          return await saved(202, store.usage.record(actor, checkApp(body.app), body.events, Date.now(), batchKey));
        }
        // A dry run: says what a batch would keep and why, without storing anything or using a quota.
        if (sub === "validate" && req.method === "POST" && !action) {
          const body = await readBody(req);
          return json(res, 200, checkBatch(body.app, body.events));
        }
        // A person's own journeys: their sessions for one app, step by step.
        // Experiment assignment: a stable variant for this person, recorded as exp.exposure in their user file.
        if (sub === "assign" && req.method === "POST" && !action) {
          const body = await readBody(req);
          const app = checkApp(body.app);
          const assigned = assignVariant(actor, app, body.experiment, body.variants, body.weights);
          store.usage.record(actor, app, [{ name: "exp.exposure", props: assigned }]);
          return await saved(200, assigned);
        }
        if (sub === "journeys" && req.method === "GET") {
          const days = Number(url.searchParams.get("days") ?? 14);
          if (!Number.isInteger(days) || days < 1 || days > USAGE_RETENTION_DAYS) throw new HrvstError(`days must be 1 to ${USAGE_RETENTION_DAYS}`);
          const app = checkApp(url.searchParams.get("app"));
          const from = Date.now() - days * 24 * 60 * 60 * 1000;
          const sessions = describeSessions(store.usage.events(actor, app).filter((e) => Date.parse(e.at) >= from));
          return json(res, 200, { app, days, sessions: sessions.slice(-100) });
        }
        if (sub === "summary" && req.method === "GET") {
          const days = Number(url.searchParams.get("days") ?? 14);
          return json(res, 200, store.usage.summarise(actor, checkApp(url.searchParams.get("app")), days));
        }
        // A person downloads one app's usage on its own (consent and kept events), as a file.
        if (sub === "export" && req.method === "GET" && !action) {
          res.setHeader("content-disposition", `attachment; filename="hrvst-usage-${checkApp(url.searchParams.get("app"))}.json"`);
          return json(res, 200, store.usage.exportApp(actor, checkApp(url.searchParams.get("app"))));
        }
        // The same export as a spreadsheet: one row per kept event of that app, props as JSON in one cell.
        if (sub === "export.csv" && req.method === "GET" && !action) {
          const app = checkApp(url.searchParams.get("app"));
          const out = store.usage.exportApp(actor, app);
          return csvFile(res, `hrvst-usage-${app}.csv`, usageEventsCsv(out.events));
        }
        if (sub === "package" && req.method === "POST") {
          const body = await readBody(req);
          const days = body.days === undefined ? 14 : numberFrom(body.days);
          if (!Number.isInteger(days) || days < 1 || days > USAGE_RETENTION_DAYS) throw new HrvstError(`days must be 1 to ${USAGE_RETENTION_DAYS}`);
          return await saved(201, store.packageUsage(actor, checkApp(body.app), days));
        }
        throw new HrvstError("not found", 404);
      }

      if (resource === "captures" && req.method === "POST" && !id) {
        const body = await readBody(req);
        const { capture, created } = store.submitCapture({
          owner: ownerFor(who, body.owner),
          note: text(body, "note"),
          placeLabel: text(body, "placeLabel"),
          placeClass: place(body.placeClass),
          mediaKind: body.mediaKind === "note" ? "note" : "glasses",
          ...captureDetails(body),
          ...(body.area !== undefined && body.area !== null ? { area: body.area as { lat: unknown; lon: unknown } } : {}),
          ...(body.clientRef !== undefined ? { clientRef: body.clientRef as string } : {}),
          ...(body.observedAt !== undefined ? { observedAt: body.observedAt as string } : {}),
        });
        // A resend of a capture HRVST already has answers 200 with the first one.
        return await saved(created ? 201 : 200, capture);
      }

      if (resource === "captures" && id && action === "refine" && req.method === "POST") {
        const body = await readBody(req);
        return await saved(200, store.refine(id, body.optedIn === true, actor));
      }

      // A later look at one of the person's own packets: what changed, and what they see now.
      if (resource === "packets" && id && action === "follow-up" && req.method === "POST") {
        const body = await readBody(req);
        const before = store.captures.size;
        const capture = store.followUp(id, {
          note: text(body, "note"),
          status: body.status as FollowUpStatus,
          ...captureDetails(body),
          ...(body.clientRef !== undefined ? { clientRef: body.clientRef as string } : {}),
        }, actor);
        // A resend of a follow-up HRVST already has answers 200 with the first one.
        return await saved(store.captures.size > before ? 201 : 200, capture);
      }

      if (resource === "packets" && id && action === "decide" && req.method === "POST") {
        const body = await readBody(req);
        const decision = body.action;
        if (decision !== "keep" && decision !== "list" && decision !== "delete") {
          throw new HrvstError("action must be keep, list, or delete");
        }
        const price = body.priceCredits === undefined ? undefined : numberFrom(body.priceCredits);
        return await saved(200, store.decide(id, decision, price, actor));
      }

      if (resource === "packets" && id && action === "license" && req.method === "POST") {
        const body = await readBody(req);
        return await saved(201, store.license(id, ownerFor(who, body.licensee)));
      }

      if (resource === "packets" && id && action === "signal" && req.method === "POST") {
        return await saved(202, store.signalConductor(id, actor, routingNote));
      }

      if (resource === "missions" && req.method === "POST" && !id) {
        const body = await readBody(req);
        const copies = body.copies === undefined || body.copies === null || body.copies === "" ? 1 : numberFrom(body.copies);
        const input = {
          buyer: ownerFor(who, body.buyer),
          title: text(body, "title"),
          brief: text(body, "brief"),
          rewardCredits: numberFrom(body.rewardCredits),
          placeClass: place(body.placeClass),
          deadlineDays: body.deadlineDays === undefined || body.deadlineDays === null || body.deadlineDays === "" ? undefined : numberFrom(body.deadlineDays),
          questions: body.questions,
          ...(body.area && typeof body.area === "object" ? { area: body.area as { lat: unknown; lon: unknown } } : {}),
          ...(body.withinKm === undefined || body.withinKm === null || body.withinKm === "" ? {} : { withinKm: numberFrom(body.withinKm) }),
        };
        const blank = (v: unknown) => v === undefined || v === null || v === "";
        // With clientRef, the same request sent again (a reply lost on the way back) gets what was posted
        // the first time, with 200, and nothing is escrowed twice.
        const clientRef = blank(body.clientRef) ? undefined : text(body, "clientRef");
        if (clientRef !== undefined && !MISSION_REF.test(clientRef)) throw new HrvstError("clientRef must be 8 to 64 letters, digits, - or _");
        const reply = (status: number, first: Mission) => {
          if (first.series) {
            return saved(status, { recurrence: store.recurrences.get(first.series.id), mission: store.missionFor(first, actor) });
          }
          if (first.batch) {
            const missions = [...store.missions.values()].filter((m) => m.batch?.id === first.batch!.id).sort((a, b) => a.batch!.index - b.batch!.index);
            return saved(status, { batch: first.batch.id, missions: missions.map((m) => store.missionFor(m, actor)) });
          }
          return saved(status, store.missionFor(first, actor));
        };
        const earlier = clientRef === undefined ? undefined : store.missionPostedWith(input.buyer.trim(), clientRef);
        if (earlier) return await reply(200, earlier);
        let first: Mission;
        // A repeating mission comes back as { recurrence, mission }: the first occurrence is posted now.
        if (!blank(body.everyDays) || !blank(body.times)) {
          if (copies !== 1) throw new HrvstError("a mission can repeat or have several copies, not both");
          first = store.postRecurring(input, numberFrom(body.everyDays), numberFrom(body.times)).mission;
        } else if (copies === 1) {
          first = store.postMission(input);
        } else {
          // Several copies come back as { batch, missions }; one stays the mission itself, as before.
          first = store.postMissionBatch(input, copies)[0]!;
        }
        if (clientRef !== undefined) store.tagMissionRef(first, clientRef);
        return await reply(201, first);
      }

      if (resource === "recurrences" && id && action === "stop" && req.method === "POST") return await saved(200, store.stopRecurring(id, actor));

      if (resource === "missions" && id && action === "submission" && req.method === "GET") return json(res, 200, store.submissionPreview(id, actor));

      if (resource === "missions" && id && req.method === "POST") {
        const body = await readBody(req);
        if (action === "claim") return await saved(200, store.missionFor(store.claimMission(id, ownerFor(who, body.owner)), actor));
        if (action === "submit") return await saved(200, store.missionFor(store.submitMission(id, text(body, "packetId"), actor, body.answers), actor));
        if (action === "accept") return await saved(200, store.missionFor(store.acceptMission(id, actor), actor));
        if (action === "cancel") return await saved(200, store.missionFor(store.cancelMission(id, actor), actor));
        if (action === "release") return await saved(200, store.missionFor(store.releaseMission(id, actor), actor));
        if (action === "reject") return await saved(200, store.missionFor(store.rejectMission(id, actor), actor));
      }

      // The Conductor bridge reads the faults (?pending=1: only those not yet handed over) without the whole board.
      if (resource === "signals" && !id && req.method === "GET") {
        serviceOnly(who);
        const pending = /^(1|true)$/.test(url.searchParams.get("pending") ?? "");
        return json(res, 200, store.signals.filter((s) => !pending || !s.delivered));
      }

      // The Conductor bridge marks a fault as handed over, with Conductor's run or score id.
      if (resource === "signals" && id && action === "delivered" && req.method === "POST") {
        serviceOnly(who);
        const body = await readBody(req);
        // `architectScoreId` is the stored field name; `conductorScoreId` is accepted as its alias.
        const scoreField = body.architectScoreId !== undefined ? "architectScoreId" : "conductorScoreId";
        const scoreId = body[scoreField] === undefined ? undefined : text(body, scoreField);
        return await saved(200, store.markDelivered(id, scoreId));
      }

      // The ontology: governed query, traversal, metrics, lineage and actions for AI agents.
      // Service token: the whole board, metadata and numbers only (never private words).
      // A signed-in person: /v1/ontology/me/... over their own slice (snapshotFor), never anyone else's.
      if (resource === "ontology") {
        const personal = parts[2] === "me";
        let actor: { id: string; roles: string[] };
        let board: Board;
        if (personal) {
          if (who.kind !== "person") throw new HrvstError("the personal ontology is for a signed-in person", 403);
          actor = { id: who.profile.cid, roles: ["person"] };
          board = store.snapshotFor(who.profile.cid);
        } else {
          serviceOnly(who);
          actor = { id: "service", roles: ["service"] };
          board = store.snapshot();
        }
        const body = req.method === "POST" ? await readBody(req) : {};
        const result = ontologyRoute({
          method: req.method ?? "GET",
          path: parts.slice(2),
          body,
          query: url.searchParams,
          actor,
          board,
          audit: ontologyAudit,
          commit: (plan) => hrvstCommit(store, plan),
        });
        // Only an applied action changed the board: save it before replying, as for any write.
        const applied = typeof result.body === "object" && result.body !== null && (result.body as { status?: unknown }).status === "applied";
        return applied ? await saved(result.status, result.body) : json(res, result.status, result.body);
      }

      // Operations: counts and timings for monitoring. No personal data.
      if (resource === "stats" && !id && req.method === "GET") {
        serviceOnly(who);
        const money = store.verifyLedger();
        return json(res, 200, {
          uptimeSeconds: Math.round((Date.now() - stats.startedAt) / 1000),
          storage: store.file ? "file" : "memory",
          requests: stats.requests,
          byStatus: stats.byStatus,
          rateLimited: stats.rateLimited,
          saves: stats.saves,
          lastSaveMs: stats.lastSaveMs,
          maxSaveMs: stats.maxSaveMs,
          captures: store.captures.size,
          packets: store.packets.size,
          listed: [...store.packets.values()].filter((p) => p.status === "listed").length,
          missions: store.missions.size,
          grants: store.grants.length,
          photos: store.photos.size,
          signalsPending: store.signals.filter((s) => !s.delivered).length,
          creditsIssued: money.issued,
          ledgerOk: money.ok,
        });
      }

      // Settlement issues Harvest Credits once a buyer has paid outside HRVST.
      if (resource === "credits" && !id && req.method === "POST") {
        serviceOnly(who);
        const body = await readBody(req);
        const ref = body.ref === undefined || body.ref === null || body.ref === "" ? undefined : text(body, "ref");
        const duplicate = ref !== undefined && store.topUpSeen(text(body, "account"), ref);
        const balance = store.topUp(text(body, "account"), numberFrom(body.credits), text(body, "reason"), ref);
        return await saved(200, { account: text(body, "account").trim(), balance, ...(duplicate ? { duplicate: true } : {}) });
      }

      if (resource === "mil") {
        if (!mil || !milCommit) throw new HrvstError("not found", 404);
        const body = req.method === "GET" || req.method === "HEAD" ? {} : await readBody(req);
        const result = dispatchMil(mil, {
          method: req.method ?? "GET",
          tail: parts.slice(2),
          query: url.searchParams,
          body,
          caller: who.kind === "service" ? { kind: "service" } : { kind: "person", cid: who.profile.cid, admin: who.admin },
        });
        if (result.kind === "file") {
          res.writeHead(200, {
            ...API_HEADERS,
            "content-type": result.contentType,
            ...(result.filename ? { "content-disposition": `attachment; filename="${result.filename}"` } : {}),
          });
          return void res.end(result.body);
        }
        if (result.write) {
          const payload = JSON.stringify(result.body);
          await milCommit();
          res.writeHead(result.status, API_HEADERS);
          return void res.end(payload);
        }
        return json(res, result.status, result.body);
      }

      throw new HrvstError("not found", 404);
    } catch (error) {
      if (!(error instanceof HrvstError)) console.error(`HRVST ${req.method} ${url.pathname} failed:`, error);
      // Part of a reply already went out (a bridge answer that broke off): nothing more can be said on
      // this connection, and writing again would throw outside this handler and stop the server.
      if (res.headersSent) return void res.destroy();
      if (error instanceof HrvstError) return json(res, error.status, { error: error.message });
      // Never send internal details (paths, stack traces) to the caller.
      json(res, 500, { error: "internal error" });
    }
  }
  // A closed server stops its background work, so a host (or a test) that closes it leaves nothing running.
  server.on("close", () => {
    clearInterval(sweeper);
    clearImmediate(firstPrune);
    clearInterval(pruner);
    if (backupTimer) clearInterval(backupTimer);
  });
  // A client that is slow to send its headers or body does not hold a connection for minutes.
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  return server;
}

/**
 * Guard the public listener. Without HRVST_API_TOKEN set, `caller` treats every
 * anonymous request as a full-privilege service, which would expose the whole
 * board — every contributor's observations, identities and the ledger — to anyone
 * who can reach the process. Refuse to start open to the network unless the
 * operator opts in for local development with HRVST_ALLOW_OPEN.
 */
export type StartupCheck = { ok: true; warn?: string } | { ok: false; error: string };

/**
 * Backups: HRVST_BACKUP_DIR turns them on (with a data file), every HRVST_BACKUP_HOURS (1 to 168,
 * default 6), keeping the newest HRVST_BACKUP_KEEP (default 28). Off without a folder. Erased data stays
 * in backups until they age out, so hours × keep may cover at most BACKUP_MAX_DAYS.
 */
export { BACKUP_MAX_DAYS };
export function backupSchedule(env: NodeJS.ProcessEnv = process.env): { dir: string; hours: number; keep: number } | null {
  const dir = env.HRVST_BACKUP_DIR?.trim();
  if (!dir) return null;
  const hours = envInt(env, "HRVST_BACKUP_HOURS", 6, 1, 168);
  const keep = envInt(env, "HRVST_BACKUP_KEEP", 28, 1, 1000);
  if (hours * keep > BACKUP_MAX_DAYS * 24) {
    throw new Error(`HRVST_BACKUP_HOURS × HRVST_BACKUP_KEEP covers ${hours * keep} hours; at most ${BACKUP_MAX_DAYS * 24}, since erased data stays in backups that long`);
  }
  return { dir, hours, keep };
}

/** Without HRVST_DATA_FILE everything lives in memory (with demo data) and is gone on restart. */

export function startupStorageWarning(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if ((env.HRVST_DATA_FILE ?? "").trim()) return undefined;
  return "HRVST_DATA_FILE is not set: the board is kept in memory with demo data and is lost on restart. " +
    "Set HRVST_DATA_FILE to a file on persistent storage for any real deployment.";
}

export function startupTokenCheck(env: NodeJS.ProcessEnv = process.env): StartupCheck {
  const token = (env.HRVST_API_TOKEN ?? "").trim();
  if (token) return { ok: true };
  const allowOpen = /^(1|true|on|yes)$/i.test((env.HRVST_ALLOW_OPEN ?? "").trim());
  if (allowOpen) {
    return {
      ok: true,
      warn:
        "HRVST_API_TOKEN is not set and HRVST_ALLOW_OPEN is on: every request acts as a " +
        "full-privilege service and can read the whole board. For local development only — never in production.",
    };
  }
  return {
    ok: false,
    error:
      "HRVST_API_TOKEN is not set. Without it, every request is treated as a full-privilege " +
      "service and the whole board is exposed. Set HRVST_API_TOKEN, or set HRVST_ALLOW_OPEN=1 " +
      "for local development only.",
  };
}

const self = process.argv[1] ?? "";
if (self.endsWith("server.ts") || self.endsWith("server.js")) {
  // A broken settings.json, a bad flag or an unwritable settings path prints its message, not a stack trace.
  const file = settingsPath();
  let settings: HrvstSettings;
  let saved = false;
  try {
    settings = loadSettings(file);
    saved = applyGeoRoutingFlag(process.argv.slice(2), settings);
    if (saved) saveSettings(settings, file);
  } catch (error) {
    console.error(`HRVST: ${error instanceof Error ? error.message : "could not read the settings"}`);
    process.exit(1);
  }
  console.log(formatGeoSwitch(settings, process.env, saved));
  const startup = startupTokenCheck(process.env);
  let port = 7340;
  try {
    port = envInt(process.env, "PORT", 7340, 0, 65_535);
    for (const name of ["HRVST_RATE_READS", "HRVST_RATE_WRITES", "HRVST_RATE_AUTH_FAILS"]) envInt(process.env, name, 0);
    const backups = backupSchedule(process.env);
    if (backups && !process.env.HRVST_DATA_FILE) throw new Error("HRVST_BACKUP_DIR needs HRVST_DATA_FILE");
    if (billingEnabled() && process.env.REVENUE_URL) checkRevenueUrl(process.env.REVENUE_URL);
    if (billingEnabled()) returnOrigins(process.env);
    if (process.env.CID_ISSUER) checkSecureBase(process.env.CID_ISSUER, "CID_ISSUER");
    checkUsageEndpoint(process.env.HRVST_USAGE_ENDPOINT);
    usageOrigins(process.env);
  } catch (error) {
    console.error(`HRVST refused to start: ${error instanceof Error ? error.message : "bad setting"}`);
    process.exit(1);
  }
  if (!startup.ok) {
    console.error(`HRVST refused to start: ${startup.error}`);
    process.exit(1);
  }
  if (startup.warn) console.warn(`HRVST warning: ${startup.warn}`);
  const storage = startupStorageWarning(process.env);
  if (storage) console.warn(`HRVST warning: ${storage}`);
  // Geo routing switched on with its data missing or unreadable stops here with the message
  // (for example "run npm run geo:fetch"), not a stack trace.
  let server: ReturnType<typeof createHrvstServer>;
  try {
    server = createHrvstServer(undefined, undefined, undefined, { accessLog: accessLogEnabled() ? (line) => console.log(line) : null });
  } catch (error) {
    console.error(`HRVST: ${error instanceof Error ? error.message : "could not start"}`);
    process.exit(1);
  }
  // A port that is taken (a second copy, another program) ends with a message, not a stack trace.
  server.once("error", (error) => {
    console.error(`HRVST could not listen on port ${port}: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, "0.0.0.0", () => {
    // One backup at start, before anything changes the data file (no request and no prune has run yet).
    // Only once the port is ours: a start that fails over and over would otherwise add a backup each time,
    // until the newest HRVST_BACKUP_KEEP held none of the older ones. For the same reason none is added
    // while a recent backup already holds this data (a server that crashes after it has started).
    const backups = backupSchedule(process.env);
    const dataFile = getBackend().file;
    if (backups && dataFile) {
      try {
        const done = backupAtStart(dataFile, backups.dir, backups.keep, backups.hours);
        if (done) console.log(`HRVST backup ${done}`);
      } catch (error) {
        console.error("HRVST backup failed:", error);
      }
    }
    console.log(`HRVST listening on ${port}`);
  });
  // Stop taking requests, write the store one last time, then exit.
  const stop = (signal: string) => {
    console.log(`HRVST stopping (${signal})`);
    const finalSave = () => {
      try {
        getBackend().save();
      } catch (error) {
        console.error("HRVST final save failed:", error);
        process.exitCode = 1;
      }
    };
    // Save now, and once more after requests already under way have finished, so a change
    // that lands during shutdown is not lost.
    finalSave();
    server.close(() => {
      finalSave();
      process.exit();
    });
    server.closeIdleConnections();
    setTimeout(() => process.exit(), 2_000).unref();
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
}
