import { privacyFilter } from "./domain.ts";

/**
 * The HRVST event catalog: typed, versioned schemas for the standard harvest events every Infinitum
 * product sends through the official collector (src/collector/hrvst-usage.js).
 *
 * A catalogued event name may carry a version suffix (`search.submit:v2`); a bare name is version 1.
 * Names in a reserved namespace (app., screen., search., feature., exp., error., perf., campaign.) must
 * match a catalog entry and its schema, or the event is dropped with a reason. Other names (a product's
 * own actions such as `sheet.edit`) keep the generic path: an event name and a few small, filtered props.
 *
 * Nothing here carries identity or location: no key names a person, a device model, an address or a
 * position; free text (search queries, campaign tags) goes through the privacy filter and is dropped
 * when anything personal is found in it. No keystrokes, clipboard, passwords or credentials.
 */

export type PropSpec =
  | { type: "string"; enum?: readonly string[]; pattern?: RegExp; max?: number; text?: boolean }
  | { type: "number"; min: number; max: number; int?: boolean }
  | { type: "boolean" };

export interface CatalogEntry {
  /** Base name without version, e.g. "search.submit". */
  name: string;
  version: number;
  description: string;
  props: Record<string, PropSpec>;
  required?: readonly string[];
}

const SLUG = /^[a-z0-9][a-z0-9_.:-]{0,39}$/;
const ROUTE = /^\/?[a-z0-9_.:-]+(\/[a-z0-9_.:-]+)*\/?$|^\/$/;
const VERSION = /^\d{1,4}(\.\d{1,4}){0,3}(-[a-z0-9.]{1,16})?$/;
const BUILD = /^[A-Za-z0-9._-]{1,24}$/;
const HOST = /^(?=.{1,80}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/;
/** Primary language subtag only (en, ru): never a region, so it says nothing about where a person is. */
const LANG = /^[a-z]{2,3}$/;
const TAG = /^[A-Za-z0-9 _.+-]{1,60}$/;

const PLATFORMS = ["web", "android", "ios", "desktop"] as const;
const OSES = ["windows", "macos", "linux", "android", "ios", "chromeos", "other"] as const;
const INSTALL = ["store", "web", "sideload", "testflight", "enterprise", "unknown"] as const;

const route = { type: "string", pattern: ROUTE, max: 64 } as const;
const slug = { type: "string", pattern: SLUG } as const;
const appVersion = { type: "string", pattern: VERSION } as const;

const ENTRIES: CatalogEntry[] = [
  {
    name: "app.open", version: 1, description: "The app started or came to the front. Device and app-version telemetry.",
    props: {
      platform: { type: "string", enum: PLATFORMS }, os: { type: "string", enum: OSES }, app_version: appVersion,
      build: { type: "string", pattern: BUILD }, install_source: { type: "string", enum: INSTALL },
      cold: { type: "boolean" }, language: { type: "string", pattern: LANG },
    },
    required: ["platform"],
  },
  {
    name: "screen.view", version: 1, description: "A screen, tab or route was shown. Routes carry no ids or queries.",
    props: { route, from: route, platform: { type: "string", enum: PLATFORMS } },
    required: ["route"],
  },
  {
    name: "search.submit", version: 1, description: "A search was submitted (never keystrokes): query text after the privacy filter, and the result count.",
    props: {
      scope: slug, query: { type: "string", max: 80, text: true }, query_len: { type: "number", min: 0, max: 500, int: true },
      results: { type: "number", min: 0, max: 1_000_000, int: true }, page: { type: "number", min: 0, max: 1000, int: true },
    },
    required: ["results"],
  },
  {
    name: "search.click", version: 1, description: "A search result was opened.",
    props: { scope: slug, position: { type: "number", min: 0, max: 1000, int: true } },
    required: ["position"],
  },
  {
    name: "feature.use", version: 1, description: "A named feature was used.",
    props: { feature: slug, first: { type: "boolean" } },
    required: ["feature"],
  },
  {
    name: "exp.exposure", version: 1, description: "The person was shown a variant of an experiment.",
    props: { experiment: slug, variant: slug },
    required: ["experiment", "variant"],
  },
  {
    name: "exp.convert", version: 1, description: "An experiment's goal was reached.",
    props: { experiment: slug, goal: slug },
    required: ["experiment"],
  },
  {
    name: "error.app", version: 1, description: "An app error, unhandled rejection, crash or ANR. The message is a hash, never its text.",
    props: {
      kind: { type: "string", enum: ["error", "rejection", "crash", "anr", "network", "api"] },
      code: { type: "string", pattern: /^[A-Za-z0-9_.:-]{1,40}$/ }, msg_hash: { type: "string", pattern: /^[0-9a-f]{8}$/ },
      source: { type: "string", pattern: /^[A-Za-z0-9_.-]{1,40}$/ }, line: { type: "number", min: 0, max: 1_000_000, int: true },
      route, app_version: appVersion, fatal: { type: "boolean" },
    },
    required: ["kind"],
  },
  {
    name: "perf.timing", version: 1, description: "A timing or web vital in milliseconds (CLS is unitless).",
    props: {
      metric: { type: "string", enum: ["lcp", "fcp", "cls", "inp", "ttfb", "load", "dcl", "api", "startup", "frame"] },
      value: { type: "number", min: 0, max: 600_000 }, route, rating: { type: "string", enum: ["good", "needs-improvement", "poor"] },
    },
    required: ["metric", "value"],
  },
  {
    name: "campaign.touch", version: 1, description: "Where the person came from: UTM tags, referrer host, install source.",
    props: {
      utm_source: { type: "string", pattern: TAG, text: true }, utm_medium: { type: "string", pattern: TAG, text: true },
      utm_campaign: { type: "string", pattern: TAG, text: true }, utm_content: { type: "string", pattern: TAG, text: true },
      utm_term: { type: "string", pattern: TAG, text: true }, referrer_host: { type: "string", pattern: HOST },
      install_source: { type: "string", enum: INSTALL }, touch: { type: "string", enum: ["first", "last"] },
    },
  },
];

/** Namespaces only the catalog may use. */
export const RESERVED = ["app.", "screen.", "search.", "feature.", "exp.", "error.", "perf.", "campaign."];

const BY_KEY = new Map(ENTRIES.map((e) => [`${e.name}:v${e.version}`, e]));

export function catalog(): Array<Omit<CatalogEntry, "props"> & { props: Record<string, Record<string, unknown>> }> {
  return ENTRIES.map((e) => ({
    ...e,
    props: Object.fromEntries(Object.entries(e.props).map(([k, s]) => [k, { ...s, ...("pattern" in s && s.pattern ? { pattern: s.pattern.source } : {}) }])),
  }));
}

/** One catalog entry by name (`search.submit` or `search.submit:v1`), in the same shape as `catalog()`; null when unknown. */
export function catalogEntry(name: string): ReturnType<typeof catalog>[number] | null {
  const { base, version } = parseName(name);
  const entry = BY_KEY.get(`${base}:v${version}`);
  if (!entry) return null;
  return catalog().find((c) => c.name === entry.name && c.version === entry.version) ?? null;
}

/** Split `search.submit:v2` into its base and version; a bare name is version 1. */
export function parseName(name: string): { base: string; version: number } {
  const m = /^(.*):v(\d{1,3})$/.exec(name);
  return m ? { base: m[1]!, version: Number(m[2]) } : { base: name, version: 1 };
}

export function isReserved(name: string): boolean {
  return RESERVED.some((ns) => name.startsWith(ns)) || name === "app" ;
}

export type Validation = { ok: true; props?: Record<string, string | number | boolean> } | { ok: false; reason: string };

/**
 * Check a catalogued event. Unknown props are stripped; a wrong type, a value outside the schema or a
 * missing required prop rejects the whole event. Names outside the reserved namespaces return null
 * (the caller uses the generic filter).
 */
export function validateEvent(name: string, raw: unknown): Validation | null {
  const { base, version } = parseName(name);
  if (!isReserved(base)) return null;
  const entry = BY_KEY.get(`${base}:v${version}`);
  if (!entry) return { ok: false, reason: BY_KEY.has(`${base}:v1`) ? "unknown_version" : "unknown_event" };
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: Record<string, string | number | boolean> = {};
  for (const [key, spec] of Object.entries(entry.props)) {
    const v = input[key];
    if (v === undefined || v === null || v === "") continue;
    if (spec.type === "boolean") {
      if (typeof v !== "boolean") return { ok: false, reason: `bad_${key}` };
      out[key] = v;
    } else if (spec.type === "number") {
      if (typeof v !== "number" || !Number.isFinite(v) || v < spec.min || v > spec.max || (spec.int && !Number.isInteger(v))) return { ok: false, reason: `bad_${key}` };
      out[key] = Math.round(v * 1000) / 1000;
    } else {
      if (typeof v !== "string" || v.length > (spec.max ?? 80)) return { ok: false, reason: `bad_${key}` };
      if (spec.enum && !spec.enum.includes(v)) return { ok: false, reason: `bad_${key}` };
      if (spec.pattern && !spec.pattern.test(v)) return { ok: false, reason: `bad_${key}` };
      if (spec.text) {
        // Free text: anything personal (an email, a phone, a card, a long number) drops the value, not the event.
        if (/\d{5,}/.test(v)) continue;
        const { text, redactions } = privacyFilter(v);
        if (redactions.length || !text.trim()) continue;
        out[key] = text.trim().toLowerCase();
        continue;
      }
      out[key] = v;
    }
  }
  for (const key of entry.required ?? []) if (!(key in out)) return { ok: false, reason: `missing_${key}` };
  return { ok: true, ...(Object.keys(out).length ? { props: out } : {}) };
}
