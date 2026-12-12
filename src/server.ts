import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { coarseArea, ESCROW, getBackend, HrvstError, isGtin, MISSION_REF, numberFrom, type MarketFilter, type MarketSort, type PlaceClass } from "./domain.ts";
import { CATEGORIES, type Category, type Details, type FollowUpStatus, type Mission } from "./types.ts";
import { firmSuite } from "./firm.ts";
import { clientAddress, formatGeoLog, geoRoutingNote, headerHost, openGeoHook, type GeoHook } from "./geo-hook.ts";
import { applyGeoRoutingFlag, formatGeoSwitch, loadSettings, saveSettings, settingsPath, type HrvstSettings } from "./settings.ts";
import { IMPORT_MAX_ROWS, parseCsv } from "./bulk.ts";
import { decodePhoto, PHOTO_MAX_BYTES, stripPhoto } from "./photo.ts";
import { CHECKLISTS, FACT_KEYS } from "./checklists.ts";
import { purchasesCsv } from "./export-csv.ts";

/**
 * A photo comes as base64, a third larger than the file, plus a little JSON. Base64 wrapped every 64
 * characters (the shortest common width) adds an escaped line break ("\\r\\n" in JSON, 4 bytes) per line.
 */
const PHOTO_BASE64_LENGTH = Math.ceil((PHOTO_MAX_BYTES * 4) / 3);
const PHOTO_BODY_LIMIT = PHOTO_BASE64_LENGTH + Math.ceil(PHOTO_BASE64_LENGTH / 64) * 4 + 10_000;
import { conjureRoutesFromEnv, toWebRequest, sendWebResponse } from "./conjure/conjure.mjs";
import { openClawRoutesFromEnv } from "./openclaw/openclaw.mjs";
import { searchRoutesFromEnv, chatFromEnv } from "./search/search.mjs";
import { aiChain } from "./ai/providers.mjs";
import { CidUnavailableError, createCidVerifier, type CidProfile } from "./cid.ts";
import { createWebApp } from "./web-app.ts";
import { checkApp, USAGE_RETENTION_DAYS } from "./usage.ts";
import { billingEnabled, createRevenueClient, planCard, returnNotice, startBuyerAccess, BUYER_PLAN, type RevenueClient } from "./billing.ts";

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
/**
 * The listening port from PORT: unset or blank is 7340, otherwise a whole number from 0 to 65535, else
 * null (startup stops with a message). Trimmed first: Number(" ") is 0, so a PORT of only a space or a
 * line end from a .env file listened on a random port instead of the default.
 */
export function portFromEnv(raw: string | undefined): number | null {
  const value = raw?.trim();
  if (!value) return 7340;
  const port = Number(value);
  return /^\d+$/.test(value) && Number.isInteger(port) && port <= 65535 ? port : null;
}

export function rateFromEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`HRVST: ignoring rate limit "${raw}" (must be a whole number, 0 for off); using ${fallback}`);
    return fallback;
  }
  return value;
}

async function readBody(req: IncomingMessage, limit = 200_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HrvstError("body too large", 413);
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  let parsed: unknown;
  try {
    // A byte order mark is dropped first: a JSON file saved by Notepad or PowerShell 5 (Out-File -Encoding
    // utf8) and sent as it is (curl --data @file.json) starts with one, which JSON.parse refuses.
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new HrvstError("body is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HrvstError("body must be an object");
  return parsed as Record<string, unknown>;
}

/** The request as a web Request for the shared @conjure / @scalvs / @search routes; an oversized body is a 413, not a 500. */
async function webRequest(req: IncomingMessage): Promise<Request> {
  try {
    return await toWebRequest(req);
  } catch (error) {
    if (error instanceof Error && error.message === "body too large") throw new HrvstError("body too large", 413);
    throw error;
  }
}

/**
 * Where checkout or the billing portal sends the person back: the one asked for, else HRVST_RETURN_URL.
 * It must be an http(s) URL, and once HRVST_RETURN_URL is set, on that same origin, so a checkout link
 * cannot be made to land somewhere else after payment. The parsed, canonical form is passed on (at most
 * 2048 characters), never the raw text: a backslash, tab or newline that this check reads one way could be
 * read another way by Stripe or the revenue Worker.
 */
export function billingReturnUrl(asked: unknown, configured: string | undefined): string {
  configured = configured?.trim() || undefined;
  // A configured address that is not an http(s) URL must not quietly lift the same-origin rule.
  let home: string | undefined;
  if (configured) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(configured);
    } catch {
      parsed = undefined;
    }
    if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
      throw new HrvstError("the billing return page is not set up correctly", 503);
    }
    home = parsed.origin;
  }
  const raw = asked === undefined || asked === null || asked === "" ? (configured ?? "") : String(asked);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HrvstError("returnUrl is required");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new HrvstError("returnUrl is required");
  if (home && url.origin !== home) throw new HrvstError(`returnUrl must be on ${home}`);
  if (url.href.length > 2048) throw new HrvstError("returnUrl must be at most 2048 characters");
  return url.href;
}

/** Services send HRVST_API_TOKEN; people send their Cumulus ID token and act only as themselves. */
type Caller = { kind: "service" } | { kind: "person"; profile: CidProfile };

async function caller(req: IncomingMessage, token: string | undefined, verifyCid: (t: string) => Promise<CidProfile | null>): Promise<Caller | null> {
  // HTTP drops spaces at either end of a header value, so a token configured with a line end (a .env file)
  // could never match. Trimmed; one that is only spaces stays as it is and so still refuses everyone, never "no token".
  if (token) token = token.trim() || token;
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
    return profile ? { kind: "person", profile } : null;
  }
  // Nothing presented: refused once a service token exists; without one (a plain
  // local deployment) calls act as a service, as before.
  return token ? null : { kind: "service" };
}

/** The owner a call acts for: a person is always their own CID; a service names one. */
function ownerFor(who: Caller, asked: unknown): string {
  if (who.kind === "service") {
    if (asked !== undefined && asked !== null && typeof asked !== "string") throw new HrvstError("owner must be a Cumulus ID");
    const named = (asked ?? "").trim();
    // HRVST's own books are not people: acting as one would spend the rewards held for every other buyer.
    if (named === ESCROW || named === "platform") throw new HrvstError("that account is HRVST's own and cannot act", 403);
    return named;
  }
  if (asked !== undefined && asked !== null && asked !== "" && asked !== who.profile.cid) throw new HrvstError("you can only act as your own Cumulus ID", 403);
  return who.profile.cid;
}

/** Some routes are for HRVST's own services (the Architect bridge, settlement), never for people. */
function serviceOnly(who: Caller) {
  if (who.kind !== "service") throw new HrvstError("this route is for services", 403);
}

/** The CID a person acts as; undefined for a service, which may act for anyone. */
function actorOf(who: Caller): string | undefined {
  return who.kind === "person" ? who.profile.cid : undefined;
}

/** ?days= for usage reports: missing or blank means the default of 14 days, like other blank query values. */
/** A days field left out, null or blank in a body means the default 14, as a blank ?days= does. */
function blankDays(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

function daysParam(params: URLSearchParams): number {
  const raw = params.get("days");
  return raw === null || raw.trim() === "" ? 14 : Number(raw);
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

/** A text field from a request body: text or a number as given, missing or null as "", anything else a 400. */
function text(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  throw new HrvstError(`${key} must be text`);
}

/** category, tags (an array or a comma list) and severity from a request body; the store checks them. */
function captureDetails(body: Record<string, unknown>): Details {
  const out: Details = {};
  if (body.category !== undefined && body.category !== null && body.category !== "") out.category = String(body.category) as Category;
  if (body.severity !== undefined && body.severity !== null && body.severity !== "") out.severity = typeof body.severity === "number" || typeof body.severity === "string" ? Number(body.severity) : NaN;
  if (body.tags !== undefined && body.tags !== null && body.tags !== "") {
    out.tags = Array.isArray(body.tags) ? body.tags.map(String) : String(body.tags).split(",");
    // The store counts tags after blanks and repeats are dropped; this only bounds the raw list.
    if (out.tags.length > 50) throw new HrvstError("at most 5 tags");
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
  if (!near) {
    // within alone would be ignored, giving a buyer results from everywhere while they asked for a radius.
    if (params.get("within")?.trim()) throw new HrvstError("within needs near=lat,lon");
    return {};
  }
  const [lat, lon, extra] = near.split(",");
  if (extra !== undefined || lon === undefined) throw new HrvstError("near must be lat,lon");
  return { near: coarseArea(lat, lon), withinKm: num("within", 1, 100) ?? 5 };
}

/**
 * Infinitum apps on other origins may send usage events from the browser. Only origins listed in
 * HRVST_USAGE_ORIGINS (comma separated, exact) get CORS headers, and only on /v1/usage/ paths.
 */
export function usageOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  // Each entry is compared in the form a browser sends it (lower-case host, no default port, no path),
  // so "https://Notes.example:443/" still matches the Origin "https://notes.example".
  const origins = new Set<string>();
  for (const raw of (env.HRVST_USAGE_ORIGINS ?? "").split(",")) {
    const entry = raw.trim().replace(/\/+$/, "");
    if (!entry) continue;
    let origin: string;
    try {
      const url = new URL(entry);
      origin = url.protocol === "https:" || url.protocol === "http:" ? url.origin : "null";
    } catch {
      origin = "null";
    }
    if (origin === "null") {
      console.error(`HRVST: ignoring usage origin "${entry}" (must be an http(s) origin such as https://app.example)`);
      continue;
    }
    origins.add(origin);
  }
  return origins;
}

/** thread=<packet id>: every listed packet in that line of observations. */
function threadFilter(value: string | null): Pick<MarketFilter, "thread"> {
  if (!value) return {};
  if (!/^pkt_[0-9a-f-]{1,60}$/.test(value)) throw new HrvstError("thread must be a packet id");
  return { thread: value };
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
}

export function createHrvstServer(
  token = process.env.HRVST_API_TOKEN,
  verifyCid: (t: string) => Promise<CidProfile | null> = createCidVerifier(),
  revenue: RevenueClient | null = billingEnabled() ? createRevenueClient() : null,
  options?: HrvstServerOptions,
): ReturnType<typeof createServer> {
  const store = getBackend();
  const geo = options?.geo !== undefined ? options.geo : openGeoHook(options?.env ?? process.env);
  const geoLog = options?.geoLog ?? ((line: string) => console.log(line));
  // @conjure: POST /v1/conjure { text, context?, source? } and GET /v1/conjure/<ticket>, as ?owner=<CID>.
  const conjure = conjureRoutesFromEnv(process.env, { prefix: "/v1/conjure", source: "hrvst" });
  // @scalvs / @scalus: POST /v1/openclaw { text, context? } asks the SCALVS agent (OpenClaw), as ?owner=<CID>.
  // Off until OPENCLAW_GATEWAY_URL and OPENCLAW_GATEWAY_TOKEN are set.
  const openclaw = openClawRoutesFromEnv(process.env, { prefix: "/v1/openclaw", product: "hrvst" });
  // @search: POST /v1/search { query } or { text: "@search ..." } — Infinitum Search, a web answer with
  // numbered sources, as ?owner=<CID>. Only the typed question goes out. Off until a search engine is set.
  // Answers go to Google's free Gemini tier first when GEMINI_API_KEY is set, then the existing AI_BASE_URL / OmniRoute.
  const search = searchRoutesFromEnv(process.env, { prefix: "/v1/search", chat: aiChain(process.env, [chatFromEnv(process.env)]) });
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
  // Once an hour: forget usage events past their retention period.
  const pruner = setInterval(() => {
    try {
      if (store.usage.prune() + store.pruneCohortSales()) store.save();
    } catch (error) {
      console.error("HRVST usage prune failed:", error);
    }
  }, 60 * 60_000);
  pruner.unref();
  const allow = createRateLimiter(rateFromEnv(process.env.HRVST_RATE_READS, 300), rateFromEnv(process.env.HRVST_RATE_WRITES, 60));
  const server = createServer(async (req, res) => {
    // A path such as "//" is not a valid URL; parsing it outside the try would reject the
    // handler and take the whole process down.
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return json(res, 400, { error: "bad request path" });
    }
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      let routingNote: string | undefined;
      if (geo) {
        try {
          const annotation = geo.annotate(clientAddress(req), headerHost(req));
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
            "access-control-allow-headers": "authorization, content-type",
            "access-control-max-age": "600",
          });
          return void res.end();
        }
      }
      if (url.pathname === "/healthz") return json(res, 200, { ok: true, product: "hrvst", storage: store.file ? "file" : "memory" });
      if (web(req.method ?? "GET", url.pathname, res)) return;
      if (parts[0] !== "v1") throw new HrvstError("not found", 404);
      let who: Caller | null;
      try {
        who = await caller(req, token, verifyCid);
      } catch (error) {
        if (!(error instanceof CidUnavailableError)) throw error;
        // Not a 401: the app signs the person out on a 401, and the token may well be fine.
        res.setHeader("retry-after", "30");
        throw new HrvstError("Cumulus ID could not be reached; try again shortly", 503);
      }
      if (!who) throw new HrvstError("sign in with Cumulus ID, or send the service token", 401);
      const [, resource, id, action] = parts;
      const actor = actorOf(who);
      if (actor && !allow(actor, req.method !== "GET" && req.method !== "HEAD")) {
        res.setHeader("retry-after", "60");
        throw new HrvstError("too many requests; try again in a minute", 429);
      }
      // Every successful change is written to HRVST_DATA_FILE (when set) before the reply goes out.
      const saved = (status: number, data: unknown) => {
        store.save();
        json(res, status, data);
      };

      if (resource === "conjure") {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? "");
        const handled = await conjure(await webRequest(req), { user: owner || null });
        if (handled) return void (await sendWebResponse(res, handled));
      }

      if (resource === "openclaw" && !id) {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? "");
        const handled = await openclaw(await webRequest(req), { user: owner || null });
        if (handled) return void (await sendWebResponse(res, handled));
      }

      if (resource === "search" && !id) {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? "");
        const handled = await search(await webRequest(req), { user: owner || null });
        if (handled) return void (await sendWebResponse(res, handled));
      }

      // Plans and billing for the signed-in person, through the Infinitum revenue Worker (Stripe).
      // HRVST forwards the person's Cumulus ID token; it never holds a Stripe key.
      if (resource === "account" && id === "plan") {
        if (!revenue) throw new HrvstError("not found", 404);
        if (who.kind !== "person") throw new HrvstError("sign in with Cumulus ID to see plans and billing", 403);
        const cidToken = req.headers.authorization!.replace(/^Bearer\s+/i, "");
        if (!action && req.method === "GET") {
          const [catalog, current] = await Promise.all([revenue.catalog(), revenue.entitlement(cidToken)]);
          return json(res, 200, planCard(catalog, current, returnNotice(url.searchParams.get("billing"))));
        }
        if (req.method === "POST" && action) {
          const body = await readBody(req);
          const returnUrl = billingReturnUrl(body.returnUrl, process.env.HRVST_RETURN_URL);
          if (action === "checkout") {
            const planId = text(body, "planId");
            if (planId === BUYER_PLAN) {
              // Passed on to the revenue Worker, so only a short name goes, never whatever JSON was sent.
              const orgName = body.orgName === undefined || body.orgName === null ? "" : body.orgName;
              if (typeof orgName !== "string" || orgName.trim().length > 120) throw new HrvstError("orgName must be text of at most 120 characters");
              return json(res, 200, await startBuyerAccess(revenue, cidToken, returnUrl, orgName.trim() || undefined));
            }
            return json(res, 200, { status: "checkout", url: (await revenue.checkout(cidToken, planId, returnUrl)).url });
          }
          if (action === "portal") return json(res, 200, await revenue.portal(cidToken, returnUrl));
        }
        throw new HrvstError("not found", 404);
      }

      // Your data: download everything HRVST holds about you, or erase it.
      if (resource === "me" && id === "export" && !action && req.method === "GET") {
        const owner = ownerFor(who, url.searchParams.get("owner") ?? undefined);
        if (!owner) throw new HrvstError("owner is required");
        res.setHeader("content-disposition", 'attachment; filename="hrvst-export.json"');
        return json(res, 200, store.exportFor(owner));
      }
      if (resource === "me" && id === "erase" && !action && req.method === "POST") {
        const body = await readBody(req);
        if (body.confirm !== "erase") throw new HrvstError('send { "confirm": "erase" } to erase your data');
        const owner = ownerFor(who, body.owner);
        if (!owner) throw new HrvstError("owner is required");
        return saved(200, store.eraseAccount(owner));
      }

      // A service sees the whole board; a person sees their own silo, credits and grants, and open missions.
      if (resource === "board" && req.method === "GET") return json(res, 200, actor ? store.snapshotFor(actor) : store.snapshot());

      // The market: listed packets without owner or observation. Licensees collect at /v1/grants/:id.
      if (resource === "market" && req.method === "GET" && !id) return json(res, 200, store.market(marketFilter(url.searchParams)));
      // Checklist summaries over a market search (same query parameters; category required).
      if (resource === "summaries" && !id && req.method === "GET") return json(res, 200, store.summaryOffer(marketFilter(url.searchParams), actor));
      if (resource === "summaries" && id === "buy" && req.method === "POST") {
        const body = await readBody(req);
        return saved(201, store.buySummary(marketFilter(url.searchParams), ownerFor(who, body.buyer)));
      }
      // The checklist fields per category, for clients that build their own forms.
      if (resource === "checklists" && req.method === "GET" && !id) return json(res, 200, CHECKLISTS);
      if (resource === "proof" && !id && req.method === "GET") return json(res, 200, store.verifyChain());
      // Everything this person licensed, as a spreadsheet. A service names the licensee with ?licensee=.
      if (resource === "grants" && id === "export.csv" && !action && req.method === "GET") {
        const licensee = ownerFor(who, url.searchParams.get("licensee") ?? undefined);
        if (!licensee) throw new HrvstError("licensee is required");
        const csv = purchasesCsv(store.purchasesFor(licensee));
        res.writeHead(200, {
          ...API_HEADERS,
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="hrvst-purchases.csv"',
        });
        // A byte-order mark so spreadsheet programs read Cyrillic text as UTF-8.
        return res.end(`﻿${csv}`);
      }
      if (resource === "grants" && id && !action && req.method === "GET") return json(res, 200, store.delivery(id, actor));
      if (resource === "grants" && id && action === "photo" && req.method === "GET") return image(res, store.photoOfGrant(id, actor));
      if (resource === "grants" && id && action === "ask-follow-up" && req.method === "POST") return saved(200, store.askFollowUp(id, actor));
      if (resource === "packets" && id && action === "remind" && req.method === "POST") {
        const body = await readBody(req);
        const days = body.days === null || body.days === undefined || body.days === "" || body.days === 0 ? null : numberFrom(body.days);
        return saved(200, store.remindMe(id, days, actor));
      }

      // A photo on a capture not yet refined. HRVST rewrites the file without its metadata (EXIF, GPS,
      // XMP, comments, trailing bytes) before keeping it; the reply says what was taken out.
      if (resource === "captures" && id && action === "photo") {
        if (req.method === "GET") return image(res, store.photoOfCapture(id, actor));
        if (req.method === "DELETE") return saved(200, store.removePhoto(id, actor));
        if (req.method === "POST") {
          const body = await readBody(req, PHOTO_BODY_LIMIT);
          const photo = stripPhoto(decodePhoto(body.image));
          return saved(201, store.addPhoto(id, photo, body.confirmClear === true, actor));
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
        const body = await readBody(req);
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
            // Left out, null or blank are the same, as in a CSV cell or a single capture; only a real area is refused.
            if (r.area !== undefined && r.area !== null && r.area !== "") throw new HrvstError("an import cannot carry an area");
            const tags = typeof r.tags === "string" ? r.tags.replace(/;/g, ",") : r.tags;
            return {
              // Text or a number as given; an object or list is that row's error, not "[object Object]".
              note: text(r, "note"),
              placeLabel: text(r, "placeLabel"),
              placeClass: place(r.placeClass === undefined || r.placeClass === null || r.placeClass === "" ? "street" : r.placeClass),
              mediaKind: "note" as const,
              ...captureDetails({ ...r, tags }),
            };
          } catch (error) {
            if (error instanceof HrvstError) return { error: error.message };
            throw error;
          }
        });
        return saved(201, store.importCaptures(owner, prepared, body.refine === true));
      }

      // Built-in usage collection for Infinitum user files (usage.ts). A signed-in person's product
      // creates the collection record by sending events. A service token cannot collect for them.
      // Group reports on pooled usage: anyone signed in sees which exist; a buyer (or a service for one) buys.
      if (resource === "usage" && id === "cohorts") {
        const days = daysParam(url.searchParams);
        if (!action && req.method === "GET") return json(res, 200, store.usage.cohortsAvailable(Number.isInteger(days) && days >= 1 && days <= USAGE_RETENTION_DAYS ? days : 14));
        if (action && parts[4] === "buy" && req.method === "POST") {
          const body = await readBody(req);
          const buyDays = blankDays(body.days) ? 14 : numberFrom(body.days);
          return saved(201, store.buyCohort(checkApp(action), ownerFor(who, body.buyer), buyDays));
        }
        throw new HrvstError("not found", 404);
      }
      if (resource === "usage") {
        if (!actor) throw new HrvstError("usage is collected for the person signed in with Cumulus ID", 403);
        const sub = id;
        if (!sub && req.method === "GET") return json(res, 200, store.usage.overview(actor));
        if (sub === "consents" && req.method === "POST" && !action) {
          const body = await readBody(req);
          return saved(201, store.usage.grant(actor, checkApp(body.app)));
        }
        if (sub === "consents" && action && parts[4] === "pool" && req.method === "POST") {
          const body = await readBody(req);
          return saved(200, store.usage.setPooled(actor, checkApp(action), body.pooled === true));
        }
        if (sub === "consents" && action && parts[4] === "revoke" && req.method === "POST") {
          return saved(200, store.usage.revoke(actor, checkApp(action)));
        }
        if (sub === "events" && req.method === "POST") {
          const body = await readBody(req);
          return saved(202, store.usage.record(actor, checkApp(body.app), body.events));
        }
        if (sub === "summary" && req.method === "GET") {
          const days = daysParam(url.searchParams);
          return json(res, 200, store.usage.summarise(actor, checkApp(url.searchParams.get("app")), days));
        }
        if (sub === "package" && req.method === "POST") {
          const body = await readBody(req);
          const days = blankDays(body.days) ? 14 : numberFrom(body.days);
          if (!Number.isInteger(days) || days < 1 || days > USAGE_RETENTION_DAYS) throw new HrvstError(`days must be 1 to ${USAGE_RETENTION_DAYS}`);
          return saved(201, store.packageUsage(actor, checkApp(body.app), days));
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
          // null means not given, like area: a client that sends every field with null for "none" is not refused.
          ...(body.clientRef !== undefined && body.clientRef !== null ? { clientRef: body.clientRef as string } : {}),
          ...(body.observedAt !== undefined && body.observedAt !== null ? { observedAt: body.observedAt as string } : {}),
        });
        // A resend of a capture HRVST already has answers 200 with the first one.
        return saved(created ? 201 : 200, capture);
      }

      if (resource === "captures" && id && action === "refine" && req.method === "POST") {
        const body = await readBody(req);
        return saved(200, store.refine(id, body.optedIn === true, actor));
      }

      // A later look at one of the person's own packets: what changed, and what they see now.
      if (resource === "packets" && id && action === "follow-up" && req.method === "POST") {
        const body = await readBody(req);
        const capture = store.followUp(id, { note: text(body, "note"), status: body.status as FollowUpStatus, ...captureDetails(body) }, actor);
        return saved(201, capture);
      }

      if (resource === "packets" && id && action === "decide" && req.method === "POST") {
        const body = await readBody(req);
        const decision = body.action;
        if (decision !== "keep" && decision !== "list" && decision !== "delete") {
          throw new HrvstError("action must be keep, list, or delete");
        }
        const price = body.priceCredits === undefined ? undefined : numberFrom(body.priceCredits);
        return saved(200, store.decide(id, decision, price, actor));
      }

      if (resource === "packets" && id && action === "license" && req.method === "POST") {
        const body = await readBody(req);
        return saved(201, store.license(id, ownerFor(who, body.licensee)));
      }

      if (resource === "packets" && id && action === "signal" && req.method === "POST") {
        return saved(202, store.signalArchitect(id, actor, routingNote));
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
          // Anything but left out, null or blank is checked as { lat, lon }: an area sent as "55.75,37.62" is refused,
          // not dropped, which would post a mission open to anywhere.
          ...(body.area !== undefined && body.area !== null && body.area !== "" ? { area: body.area as { lat: unknown; lon: unknown } } : {}),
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
        if (earlier) return reply(200, earlier);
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
        return reply(201, first);
      }

      if (resource === "recurrences" && id && action === "stop" && req.method === "POST") return saved(200, store.stopRecurring(id, actor));

      if (resource === "missions" && id && action === "submission" && req.method === "GET") return json(res, 200, store.submissionPreview(id, actor));

      if (resource === "missions" && id && req.method === "POST") {
        const body = await readBody(req);
        if (action === "claim") return saved(200, store.missionFor(store.claimMission(id, ownerFor(who, body.owner)), actor));
        if (action === "submit") return saved(200, store.missionFor(store.submitMission(id, text(body, "packetId"), actor, body.answers), actor));
        if (action === "accept") return saved(200, store.missionFor(store.acceptMission(id, actor), actor));
        if (action === "cancel") return saved(200, store.missionFor(store.cancelMission(id, actor), actor));
        if (action === "release") return saved(200, store.missionFor(store.releaseMission(id, actor), actor));
        if (action === "reject") return saved(200, store.missionFor(store.rejectMission(id, actor), actor));
      }

      // The Architect bridge marks a fault as handed over, with Architect's run or score id.
      if (resource === "signals" && id && action === "delivered" && req.method === "POST") {
        serviceOnly(who);
        const body = await readBody(req);
        const scoreId = body.architectScoreId === undefined ? undefined : text(body, "architectScoreId");
        return saved(200, store.markDelivered(id, scoreId));
      }

      // Settlement issues Harvest Credits once a buyer has paid outside HRVST.
      if (resource === "credits" && !id && req.method === "POST") {
        serviceOnly(who);
        const body = await readBody(req);
        const ref = body.ref === undefined || body.ref === null || body.ref === "" ? undefined : text(body, "ref");
        const duplicate = ref !== undefined && store.topUpSeen(text(body, "account"), ref);
        const balance = store.topUp(text(body, "account"), numberFrom(body.credits), text(body, "reason"), ref);
        return saved(200, { account: text(body, "account").trim(), balance, ...(duplicate ? { duplicate: true } : {}) });
      }

      throw new HrvstError("not found", 404);
    } catch (error) {
      // A reply already under way (a streamed answer that failed part way) cannot get a new status.
      if (res.headersSent) {
        console.error(`HRVST ${req.method} ${url.pathname} failed after the reply started:`, error);
        return void res.destroy();
      }
      if (error instanceof HrvstError) return json(res, error.status, { error: error.message });
      // Never send internal details (paths, stack traces) to the caller.
      console.error(`HRVST ${req.method} ${url.pathname} failed:`, error);
      json(res, 500, { error: "internal error" });
    }
  });
  // A closed server stops its background work, so a host (or a test) that closes it leaves nothing running.
  server.on("close", () => {
    clearInterval(sweeper);
    clearInterval(pruner);
  });
  return server;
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
  const port = portFromEnv(process.env.PORT);
  if (port === null) {
    console.error(`HRVST: PORT must be a whole number from 0 to 65535, not "${process.env.PORT}"`);
    process.exit(1);
  }
  if (!process.env.HRVST_API_TOKEN) {
    // Without a service token, a call with no Authorization header acts as a service (see caller()).
    console.error(
      "HRVST warning: HRVST_API_TOKEN is not set, so anyone who can reach this port acts as a service " +
        "(top-ups, any owner). Set it before the server is reachable by anyone else.",
    );
  }
  // Geo routing switched on with its data missing or unreadable stops here with the message
  // (for example "run npm run geo:fetch"), not a stack trace.
  let server: ReturnType<typeof createHrvstServer>;
  try {
    server = createHrvstServer();
  } catch (error) {
    console.error(`HRVST: ${error instanceof Error ? error.message : "could not start"}`);
    process.exit(1);
  }
  server.listen(port, "0.0.0.0", () => {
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
