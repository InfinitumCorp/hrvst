import { createHash, randomUUID } from "node:crypto";
import {
  COHORT_PRICE_PER_PERSON,
  describeUsage,
  UsageLedger,
  USAGE_MIN_EVENTS,
  type CohortReport,
  type UsageEvent,
  type UsageState,
  type UsageSummary,
} from "./usage.ts";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { StrippedPhoto } from "./photo.ts";
import {
  CONTRIBUTOR_SHARE_BPS,
  PLATFORM_FEE_BPS,
  type Activity,
  type ActivityKind,
  CATEGORIES,
  type Area,
  type Answer,
  type ArchitectSignal,
  type Question,
  type QuestionKind,
  type Category,
  type Details,
  type Board,
  type ChainReport,
  type Capture,
  FOLLOW_UP_STATUSES,
  type FollowUpStatus,
  type PhotoRef,
  type CreditEntry,
  type Delivery,
  type Grant,
  type Listing,
  type Mission,
  type Recurrence,
  type Packet,
  type PlaceClass,
  type ProofCheck,
  type SubmissionPreview,
  type FactValue,
} from "./types.ts";
import { CHECKLISTS } from "./checklists.ts";
import {
  SUMMARY_MAX_PACKETS,
  SUMMARY_MIN_PACKETS,
  SUMMARY_MIN_PEOPLE,
  SUMMARY_PRICE_PER_PACKET,
  summarise,
  type FactSummary,
} from "./summary.ts";

/** What a summary would cover, shown free before buying: sizes and which fields were answered, no figures. */
export interface SummaryOffer {
  category: Category;
  packets: number;
  contributors: number;
  fields: Array<{ key: string; answered: number }>;
  priceCredits: number;
  /** False, with the reason, while it covers too few packets or people. */
  available: boolean;
  reason?: string;
}

export { CONTRIBUTOR_SHARE_BPS, PLATFORM_FEE_BPS };
export type { ArchitectSignal, Board, Capture, Delivery, Grant, Listing, Mission, Packet, PlaceClass };

export type MarketSort = "newest" | "cheapest" | "quality" | "urgent";

/** What one capture needs; see HrvstBackend.capture. */
export type CaptureInput = Parameters<HrvstBackend["capture"]>[0];

/** The outcome of a bulk import. Row numbers count from 1, the first data row. */
export interface ImportResult {
  imported: number;
  /** New captures turned into packets (with refine). */
  refined: number;
  /** New captures at restricted places, kept on the device (with refine). */
  excluded: number;
  duplicates: number[];
  errors: Array<{ row: number; error: string }>;
  captureIds: string[];
}

/**
 * Narrow the market: place text, minimum quality (0 to 1), maximum price, a permitted use, a category,
 * a tag and a minimum severity; and an order ("urgent" puts the most severe first).
 */
export interface MarketFilter {
  q?: string;
  minQuality?: number;
  maxPrice?: number;
  use?: string;
  category?: Category;
  tag?: string;
  minSeverity?: number;
  /** With `withinKm`: only packets whose area lies that close to this point (snapped to the grid). */
  near?: Area;
  withinKm?: number;
  /** Only packets that come with a photo. */
  withPhoto?: boolean;
  /** Only packets with this checklist field filled in (see checklists.ts). */
  fact?: string;
  /** Only packets about the product with this barcode. */
  barcode?: string;
  /** Only packets in this line of observations (a packet id: the first one, or any one in it). */
  thread?: string;
  sort?: MarketSort;
}

/** Stands in for another person's Cumulus ID in what one person sees. */
export const ANONYMOUS = "anonymous";
/** How many activity lines the store keeps in all (and per person, below); a person's board shows their latest 50. */
export const ACTIVITY_CAP = 20_000;
/** And per person, so one very busy account cannot push everyone else's lines out. */
export const ACTIVITY_PER_ACCOUNT = 100;
/** Holds mission rewards between posting and acceptance. */
export const ESCROW = "escrow";

/** After this long with a submission not yet accepted or rejected, the buyer is reminded once. */
export const SUBMISSION_NUDGE_MS = 1000 * 60 * 60 * 24 * 3;

/** After this long without a submission, the buyer may cancel a claimed mission. */
export const CLAIM_TIMEOUT_MS = 1000 * 60 * 60 * 24 * 7;

const RESTRICTED = new Set<PlaceClass>(["private_residence", "school", "hospital", "military", "home_interior"]);

/** A restricted observation may stay in the silo. It is never listed, licensed, or paid through a mission. */
function restrictedSalePlace(packet: { permittedUses: string[] }): string | null {
  const mark = packet.permittedUses.find((use) => use.startsWith("restricted:"));
  return mark ? mark.slice("restricted:".length) : null;
}

export class HrvstError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "HrvstError";
    this.status = status;
  }
}

/**
 * Split `total` credits over `n` shares as evenly as whole credits allow: the first `total % n` shares
 * get one more. Nothing is lost to rounding, so the platform keeps exactly its fee.
 */
export function splitEvenly(total: number, n: number): number[] {
  const base = Math.floor(total / n);
  const extra = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}

/** The price of a group report: per person, counted the way the report shows them (down to a multiple of 5). */
export function cohortPrice(people: number): number {
  return Math.floor(people / 5) * 5 * COHORT_PRICE_PER_PERSON;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Bytes(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * How many missions one person may hold claimed and not yet submitted. Without a cap one account could
 * claim every open mission and keep buyers waiting the 7 days before they may cancel.
 */
export const MAX_OPEN_CLAIMS = 10;

/** The most copies one mission can be posted in. */
export const MISSION_MAX_COPIES = 20;
/** The longest a look-again reminder can be set ahead. */
export const REMIND_MAX_DAYS = 90;
/** A licensee can ask for a follow-up on the same licence once in this time. */
export const FOLLOW_UP_ASK_GAP_MS = 7 * 24 * 60 * 60 * 1000;
/** How far from a mission's area a submission may be when the buyer does not say. */
export const MISSION_DEFAULT_KM = 5;
/** A repeating mission comes back every 1 to this many days. */
export const RECUR_MAX_EVERY_DAYS = 30;
/** ...and at most this many times, the first included. */
export const RECUR_MAX_TIMES = 12;
const DAY_MS = 24 * 60 * 60 * 1000;

/** How far back a capture sent late may say it was seen. */
export const OBSERVED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How many captures one person may keep (deleted ones do not count). It keeps one account from filling
 * the store, which is written whole on every change.
 */
export const CAPTURE_LIMIT = 5000;

/** How many photos one person can keep on captures at a time. */
export const PHOTO_LIMIT = 50;

function nid(prefix: string): string {
  return `${prefix}_${randomUUID().slice(0, 10)}`;
}

function iso(ms = Date.now()): string {
  return new Date(ms).toISOString();
}

export function privacyFilter(raw: string): { text: string; redactions: string[] } {
  const redactions: string[] = [];
  let text = raw;
  // [pattern, token, label, check]: check, when given, must accept a match before it is replaced.
  const rules: Array<[RegExp, string, string, ((match: string) => boolean)?]> = [
    // Email, including addresses in Cyrillic or other scripts (иван@почта.рф). Matched only from the start
    // of a run of address characters: the same matches, but linear instead of quadratic on long words.
    [/(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu, "[email]", "email"],
    // Bank accounts: an IBAN (two letters, two check digits, up to 30 more), spaced in fours or not,
    // that passes the mod-97 check. Before cards and plates, which would take pieces of it.
    [/(?<![\p{L}\d])[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?![\p{L}\d])/gu, "[iban]", "bank-account", ibanValid],
    // Payment cards: 13 to 19 digits, spaced or not, that pass the Luhn check. Before phones, which
    // would otherwise take a piece of the number.
    [/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, "[card]", "card", luhn],
    // Russian SNILS (pension number), written 123-456-789 01.
    [/(?<!\d)\d{3}-\d{3}-\d{3}[ -]\d{2}(?!\d)/g, "[id]", "national-id"],
    // Russian INN (taxpayer number): 10 or 12 digits whose check digits hold. Before phones.
    [/(?<!\d)(?:\d{12}|\d{10})(?!\d)/g, "[id]", "national-id", innValid],
    // Russian passport: series and number, 45 12 345678 or 4512 345678.
    [/(?<![\d+])(?:\d{2} \d{2}|\d{4}) \d{6}(?!\d)/g, "[id]", "national-id"],
    // Russian numbers: +7 or 8, then 10 digits grouped 3-3-2-2 or 3-3-4, with spaces, hyphens or brackets.
    [/(?:\+7|(?<!\d)8)[\s-]*\(?\d{3}\)?[\s-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/g, "[phone]", "phone"],
    // Any other number written with a + country code (+44 20 7946 0958, +380 44 123 4567): 8 to 15 digits.
    [/(?<![\w+])\+\d{1,3}(?:[\s.-]?\(?\d{1,5}\)?){1,6}(?!\d)/g, "[phone]", "phone", (m) => {
      const n = m.replace(/\D/g, "").length;
      return n >= 8 && n <= 15;
    }],
    [/(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]*)\d{3}[\s.-]*\d{4}\b/g, "[phone]", "phone"],
    [/\b\d{3}-\d{2}-\d{4}\b/g, "[id]", "national-id"],
    // Social and messenger handles (@ivan_petrov on Telegram, X, Instagram). Infinitum's own @mentions
    // (@conjure, @search, @scalvs...) name a product, not a person, and stay.
    [/(?<![\p{L}\p{N}_.@])@[A-Za-z][A-Za-z0-9_]{3,31}(?![A-Za-z0-9_@])/gu, "[handle]", "handle", (m) => !PRODUCT_MENTIONS.has(m.slice(1).toLowerCase())],
    // Russian plates: letter, 3 digits, 2 letters, 2 or 3 digit region (A123BC 77). Only the 12 letters
    // that look alike in both alphabets are used on plates; either alphabet is accepted.
    [/(?<![\p{L}\d])[АВЕКМНОРСТУХABEKMHOPCTYX]\s?\d{3}\s?[АВЕКМНОРСТУХABEKMHOPCTYX]{2}(?:\s?\d{2,3})?(?![\p{L}\d])/giu, "[plate]", "plate-like"],
    [/\b[A-Z]{1,3}[\s-]?\d{1,4}[\s-]?[A-Z]{0,3}\b/g, "[plate]", "plate-like"],
  ];
  for (const [pattern, token, label, check] of rules) {
    let hit = false;
    text = text.replace(pattern, (match) => {
      if (check && !check(match)) return match;
      hit = true;
      return token;
    });
    if (hit && !redactions.includes(label)) redactions.push(label);
  }
  return { text: text.replace(/\s+/g, " ").trim(), redactions };
}

/** A product barcode: EAN-8, UPC-A (12), EAN-13 or GTIN-14, with the GS1 check digit (weights 3,1 from the right). */
export function isGtin(digits: string): boolean {
  if (!/^\d+$/.test(digits) || ![8, 12, 13, 14].includes(digits.length)) return false;
  let sum = 0;
  for (let i = digits.length - 2, w = 3; i >= 0; i--, w = 4 - w) sum += Number(digits[i]) * w;
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
}

/** @mentions that call an Infinitum product rather than name a person; the privacy filter leaves them. */
const PRODUCT_MENTIONS = new Set(["conjure", "search", "scalvs", "scalus", "architect", "hrvst", "harvest", "openclaw"]);

/** The IBAN check: move the first four characters to the end, letters become 10 to 35, and mod 97 is 1. */
function ibanValid(match: string): boolean {
  const iban = match.replace(/ /g, "");
  if (iban.length < 15 || iban.length > 34) return false;
  let rest = 0;
  for (const ch of iban.slice(4) + iban.slice(0, 4)) {
    const digits = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  }
  return rest === 1;
}

/** The check digits of a Russian INN: one for an organisation's 10 digits, two for a person's 12. */
function innValid(match: string): boolean {
  const d = match.split("").map(Number);
  const check = (weights: number[]) => (weights.reduce((sum, w, i) => sum + w * d[i]!, 0) % 11) % 10;
  if (d.length === 10) return check([2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[9];
  return check([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[10] && check([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[11];
}

/** The Luhn checksum that payment card numbers carry; random digit runs fail it nine times in ten. */
function luhn(match: string): boolean {
  const digits = match.replace(/\D/g, "");
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Upper bounds that keep one request from bloating the store. */
export const LIMITS = { id: 200, label: 120, title: 120, brief: 2000, credits: 1_000_000 } as const;

function bounded(value: string, max: number, what: string): string {
  const text = value.trim();
  if (text.length > max) throw new HrvstError(`${what} is too long (at most ${max} characters)`);
  return text;
}

function creditsIn(value: number, what: string): number {
  if (!Number.isFinite(value) || value < 1) throw new HrvstError(`${what} must be at least 1 credit`);
  if (value > LIMITS.credits) throw new HrvstError(`${what} cannot exceed ${LIMITS.credits} credits`);
  return Math.round(value);
}

/** Accounts the ledger keeps for itself. Nobody may own, buy, post or claim as one of them. */
const RESERVED_ACCOUNTS = new Set<string>(["platform", "escrow"]);

/** A person's or buyer's account id: trimmed, bounded, required, and never a reserved ledger account. */
function account(value: string, what: string): string {
  const who = value.trim();
  if (!who) throw new HrvstError(`${what} is required`);
  bounded(who, LIMITS.id, what);
  if (RESERVED_ACCOUNTS.has(who.toLowerCase())) throw new HrvstError(`${who} is a reserved account`, 403);
  return who;
}

/** A person (actor) may only act on what they own. Services pass no actor. */
function mustBe(actor: string | undefined, owner: string | undefined, what: string) {
  if (actor !== undefined && actor !== owner) throw new HrvstError(`only the ${what} can do that`, 403);
}

/** Refuse work on a mission whose deadline has passed (the sweep will cancel and refund it). */
function lapsed(mission: Mission) {
  if (mission.deadline && new Date(mission.deadline).getTime() < Date.now()) {
    throw new HrvstError("the mission's deadline has passed", 409);
  }
}

const TAG = /^[\p{Ll}\p{N}][\p{Ll}\p{N}-]{0,23}$/u;

/**
 * Check the optional structure on a capture. Tags are short lower-case labels; one with five or more
 * digits in a row is refused, since that is how a phone or ID number would slip past the note filter.
 */
/** The area grid: 0.01 degrees, about 1.1 km north to south. */
export const AREA_GRID = 0.01;

/** Snap a point to the area grid. Anything finer than the grid never reaches the store. */
export function coarseArea(lat: unknown, lon: unknown): Area {
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) {
    throw new HrvstError("area needs a latitude from -90 to 90 and a longitude from -180 to 180");
  }
  const snap = (v: number) => Math.round(Math.round(v / AREA_GRID) * AREA_GRID * 100) / 100;
  return { lat: snap(la), lon: snap(lo) };
}

/** Great-circle distance in kilometres between two areas. */
export function distanceKm(a: Area, b: Area): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const QUESTION_KINDS: QuestionKind[] = ["yesno", "number", "choice", "text"];

/** Check a buyer's questions: at most 10, each up to 200 characters; a choice has 2 to 8 options. */
export function questionsFrom(input: unknown): Question[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new HrvstError("questions must be a list");
  if (input.length > 10) throw new HrvstError("at most 10 questions");
  return input.map((raw, i) => {
    const q = (raw ?? {}) as Record<string, unknown>;
    const text = bounded(String(q.text ?? ""), LIMITS.title + 80, "question").trim();
    if (!text) throw new HrvstError(`question ${i + 1} has no text`);
    const kind = String(q.kind ?? "text") as QuestionKind;
    if (!QUESTION_KINDS.includes(kind)) throw new HrvstError(`question ${i + 1}: kind must be yesno, number, choice or text`);
    const question: Question = { id: `q${i + 1}`, text, kind, required: q.required !== false };
    if (kind === "choice") {
      const options = Array.isArray(q.options) ? [...new Set(q.options.map((o) => String(o).trim()).filter(Boolean))] : [];
      if (options.length < 2 || options.length > 8) throw new HrvstError(`question ${i + 1}: a choice needs 2 to 8 options`);
      for (const o of options) bounded(o, 60, "option");
      question.options = options;
    }
    return question;
  });
}

/**
 * Check a contributor's answers against the questions. Every required question needs an answer, nothing
 * else may be answered, and a text answer goes through the same privacy filter as a capture's note.
 */
export function answersFor(questions: Question[], input: unknown): Record<string, Answer> {
  const given = (input ?? {}) as Record<string, unknown>;
  if (typeof given !== "object" || Array.isArray(given)) throw new HrvstError("answers must be an object keyed by question id");
  const out: Record<string, Answer> = {};
  for (const key of Object.keys(given)) {
    if (!questions.some((q) => q.id === key)) throw new HrvstError(`there is no question ${key}`);
  }
  for (const q of questions) {
    const value = given[q.id];
    if (value === undefined || value === null || value === "") {
      if (q.required) throw new HrvstError(`please answer: ${q.text}`);
      continue;
    }
    if (q.kind === "yesno") {
      if (typeof value !== "boolean") throw new HrvstError(`${q.id}: answer yes or no`);
      out[q.id] = value;
    } else if (q.kind === "number") {
      // A number, or text that is one ("12"); never true, [] or {} turned into a number.
      const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
      if (!Number.isFinite(n) || Math.abs(n) > 1_000_000_000) throw new HrvstError(`${q.id}: answer with a number`);
      out[q.id] = n;
    } else if (q.kind === "choice") {
      if (!q.options!.includes(String(value))) throw new HrvstError(`${q.id}: pick one of the options`);
      out[q.id] = String(value);
    } else {
      const text = bounded(String(value), 300, "answer");
      out[q.id] = privacyFilter(text).text;
    }
  }
  return out;
}

export function details(input: Details): Details {
  const out: Details = {};
  if (input.category !== undefined) {
    if (!CATEGORIES.includes(input.category)) throw new HrvstError(`category must be one of ${CATEGORIES.join(", ")}`);
    out.category = input.category;
  }
  if (input.severity !== undefined) {
    if (!Number.isInteger(input.severity) || input.severity < 1 || input.severity > 5) throw new HrvstError("severity must be a whole number from 1 to 5");
    out.severity = input.severity;
  }
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > 5) throw new HrvstError("at most 5 tags");
    const tags = [...new Set(input.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
    for (const tag of tags) {
      if (!TAG.test(tag)) throw new HrvstError("a tag is up to 24 letters, digits or hyphens");
      if (/\d{5,}/.test(tag)) throw new HrvstError("a tag cannot hold a long number");
    }
    if (tags.length) out.tags = tags;
  }
  if (input.facts !== undefined) {
    const facts = checklistFacts(out.category ?? "other", input.facts);
    if (Object.keys(facts).length) out.facts = facts;
  }
  return out;
}

/**
 * Check checklist answers against the category's fields: known keys only, each value of the field's
 * kind and within its bounds. Text is trimmed and goes through the privacy filter like a note.
 */
export function checklistFacts(category: Category, input: unknown): Record<string, FactValue> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new HrvstError("facts must be an object of field: value");
  const entries = Object.entries(input as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (!entries.length) return {};
  const fields = CHECKLISTS[category];
  if (!fields) throw new HrvstError(`category ${category} has no checklist; pick a category to add facts`);
  const out: Record<string, FactValue> = {};
  for (const [key, value] of entries) {
    const field = fields.find((f) => f.key === key);
    if (!field) throw new HrvstError(`${key} is not on the ${category} checklist (${fields.map((f) => f.key).join(", ")})`);
    if (field.kind === "yesno") {
      if (typeof value !== "boolean") throw new HrvstError(`${key} must be true or false`);
      out[key] = value;
    } else if (field.kind === "number") {
      const n = typeof value === "number" ? value : NaN;
      if (!Number.isFinite(n) || n < (field.min ?? 0) || n > (field.max ?? 1e9)) throw new HrvstError(`${key} must be a number from ${field.min ?? 0} to ${field.max ?? 1e9}`);
      if (field.whole && !Number.isInteger(n)) throw new HrvstError(`${key} must be a whole number`);
      out[key] = Math.round(n * 100) / 100;
    } else if (field.kind === "choice") {
      if (typeof value !== "string" || !field.options!.includes(value)) throw new HrvstError(`${key} must be one of ${field.options!.join(", ")}`);
      out[key] = value;
    } else if (field.kind === "gtin") {
      const digits = typeof value === "string" || typeof value === "number" ? String(value).replace(/[\s-]/g, "") : "";
      if (!isGtin(digits)) throw new HrvstError(`${key} must be a product barcode of 8, 12, 13 or 14 digits with a valid check digit`);
      out[key] = digits;
    } else {
      if (typeof value !== "string") throw new HrvstError(`${key} must be text`);
      const text = value.trim();
      if (text.length > (field.maxLength ?? 60)) throw new HrvstError(`${key} is longer than ${field.maxLength ?? 60} characters`);
      if (text) out[key] = privacyFilter(text).text;
    }
  }
  return out;
}

/** Longer, public and structured observations are worth more to a buyer. Capped at 0.99. */
function qualityOf(text: string, placeClass: PlaceClass, extra: Details = {}): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  let score = Math.min(0.95, 0.35 + words * 0.04);
  if (placeClass === "street" || placeClass === "retail" || placeClass === "field") score += 0.05;
  if (extra.category && extra.category !== "other") score += 0.03;
  if (extra.severity) score += 0.01;
  // A filled checklist is easier to compare and count: up to 0.03 more.
  score += Math.min(3, Object.keys(extra.facts ?? {}).length) * 0.01;
  score = Math.min(0.99, score);
  return Math.round(score * 100) / 100;
}

export class HrvstBackend {
  captures = new Map<string, Capture>();
  packets = new Map<string, Packet>();
  missions = new Map<string, Mission>();
  recurrences = new Map<string, Recurrence>();
  grants: Grant[] = [];
  ledger: CreditEntry[] = [];
  signals: ArchitectSignal[] = [];
  activity: Activity[] = [];
  /** Built-in usage collection for Infinitum user files; see usage.ts. */
  usage = new UsageLedger();
  /** Group report sales, so one buyer cannot compare two reports on the same app within a window. */
  cohortSales: Array<{ buyer: string; app: string; at: string }> = [];
  /** Recent summary sales, by the packets each covered, so overlapping summaries cannot be subtracted. */
  summarySales: Array<{ buyer: string; category: Category; at: string; packets: string[] }> = [];
  /** Photo files by capture id, metadata already stripped. Kept apart from the board, which only shows PhotoRef. */
  photos = new Map<string, { type: PhotoRef["type"]; bytes: Buffer }>();
  balances = new Map<string, number>();
  private chainTip: string | null = null;
  /** Captures each person keeps that are not deleted, for CAPTURE_LIMIT. */
  private liveCaptures = new Map<string, number>();

  constructor() {
    this.credit("platform", 0, "open");
  }

  /** Captures sent with a device id, by `owner|clientRef`, so a resend is found without a scan. Built on first use. */
  private clientRefs?: Map<string, Capture>;
  private byClientRef(): Map<string, Capture> {
    if (!this.clientRefs) {
      this.clientRefs = new Map();
      for (const c of this.captures.values()) if (c.clientRef) this.clientRefs.set(`${c.owner}|${c.clientRef}`, c);
    }
    return this.clientRefs;
  }

  /** Add a line to one person's activity feed. The oldest lines go once the feed store passes its cap. */
  private notify(account: string, kind: ActivityKind, title: string, extra: Pick<Activity, "packetId" | "missionId" | "credits"> = {}) {
    this.activity.push({ id: nid("act"), account, kind, at: iso(), title, ...extra });
    let mine = 0;
    for (const a of this.activity) if (a.account === account) mine++;
    if (mine > ACTIVITY_PER_ACCOUNT) this.activity.splice(this.activity.findIndex((a) => a.account === account), 1);
    if (this.activity.length > ACTIVITY_CAP) this.activity.splice(0, this.activity.length - ACTIVITY_CAP);
  }

  credit(account: string, delta: number, reason: string) {
    const next = (this.balances.get(account) ?? 0) + delta;
    if (next < 0) throw new HrvstError(`${account} does not have enough Harvest Credits`);
    this.balances.set(account, next);
    this.ledger.push({ id: nid("led"), account, delta, reason, at: iso() });
  }

  balance(account: string): number {
    return this.balances.get(account) ?? 0;
  }

  capture(input: {
    owner: string;
    note: string;
    placeLabel: string;
    placeClass: PlaceClass;
    mediaKind?: "note" | "glasses";
    /** Opt-in only. Snapped to the area grid here; refused for a restricted place. */
    area?: { lat: unknown; lon: unknown };
  } & Details): Capture {
    const note = input.note.trim();
    if (!input.owner.trim() || !note) throw new HrvstError("owner and note are required");
    const owner = account(input.owner, "owner");
    if (note.length > 2000) throw new HrvstError("note is too long");
    const live = this.liveCaptures.get(owner) ?? 0;
    if (live >= CAPTURE_LIMIT) throw new HrvstError(`at most ${CAPTURE_LIMIT} captures per person; delete some first`, 409);
    const capture: Capture = {
      id: nid("cap"),
      owner,
      note,
      placeLabel: bounded(input.placeLabel, LIMITS.label, "placeLabel") || "unspecified",
      placeClass: input.placeClass,
      mediaKind: input.mediaKind ?? "glasses",
      capturedAt: iso(),
      rawDigest: sha256(`${owner}|${note}|${input.placeLabel}`),
      status: "captured",
      redactions: [],
      ...details(input),
    };
    if (input.area) {
      if (RESTRICTED.has(input.placeClass)) throw new HrvstError("a restricted place cannot carry an area", 400);
      capture.area = coarseArea(input.area.lat, input.area.lon);
    }
    this.captures.set(capture.id, capture);
    this.liveCaptures.set(owner, live + 1);
    return capture;
  }

  /**
   * A capture sent from a device that may have been offline. With clientRef (the device's own id for
   * it), sending the same capture again returns the first one instead of making a second: a reply lost
   * on a bad connection is safe to retry. observedAt is when the person saw it, at most 7 days back and
   * not in the future; it is kept to the minute, and only when it is more than 2 minutes before HRVST
   * got the capture (otherwise capturedAt already says it).
   */
  submitCapture(input: CaptureInput & { clientRef?: string; observedAt?: string }, now = Date.now()): { capture: Capture; created: boolean } {
    const ref = input.clientRef;
    if (ref !== undefined) {
      if (typeof ref !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(ref)) throw new HrvstError("clientRef must be 8 to 64 letters, digits, - or _");
      const owner = input.owner.trim();
      const known = this.byClientRef().get(`${owner}|${ref}`);
      if (known) return { capture: known, created: false };
    }
    let observedAt: string | undefined;
    if (input.observedAt !== undefined) {
      const at = typeof input.observedAt === "string" ? Date.parse(input.observedAt) : NaN;
      if (!Number.isFinite(at)) throw new HrvstError("observedAt must be a date and time");
      if (at > now + 5 * 60_000) throw new HrvstError("observedAt is in the future");
      if (at < now - OBSERVED_MAX_AGE_MS) throw new HrvstError("observedAt is more than 7 days ago");
      if (at < now - 2 * 60_000) observedAt = new Date(Math.floor(at / 60_000) * 60_000).toISOString();
    }
    const { clientRef: _r, observedAt: _o, ...rest } = input;
    const capture = this.capture(rest);
    if (ref) {
      capture.clientRef = ref;
      this.byClientRef().set(`${capture.owner}|${ref}`, capture);
    }
    if (observedAt) capture.observedAt = observedAt;
    return { capture, created: true };
  }

  /**
   * A later look at something the person reported before, from one of their own packets. The new
   * capture takes the place, its kind, category, tags and area from the earlier one; the person says
   * what changed and writes what they see now. It is refined like any capture. Only the owner of the
   * earlier packet can follow it up, and not once it was deleted.
   */
  followUp(packetId: string, input: { note: string; status: FollowUpStatus } & Details, actor?: string): Capture {
    const earlier = this.requirePacket(packetId);
    mustBe(actor, earlier.owner, "owner");
    if (!FOLLOW_UP_STATUSES.includes(input.status)) throw new HrvstError(`status must be one of ${FOLLOW_UP_STATUSES.join(", ")}`);
    const before = this.captures.get(earlier.captureId);
    if (!before || before.status === "deleted") throw new HrvstError("the earlier observation was deleted", 409);
    const capture = this.capture({
      owner: earlier.owner,
      note: input.note,
      placeLabel: earlier.placeLabel,
      placeClass: before.placeClass,
      mediaKind: "note",
      category: input.category ?? earlier.category,
      tags: input.tags ?? earlier.tags,
      ...(input.severity !== undefined ? { severity: input.severity } : {}),
      // The checklist is what is true now, so it is not copied from the earlier observation.
      ...(input.facts !== undefined ? { facts: input.facts } : {}),
      ...(before.area ? { area: before.area } : {}),
    });
    capture.followsUp = { packetId: earlier.id, status: input.status, thread: earlier.followsUp?.thread ?? earlier.id };
    return capture;
  }

  /** The thread a packet belongs to: the first packet of its line. */
  private threadOf(p: Packet): string {
    return p.followsUp?.thread ?? p.id;
  }

  /**
   * Attach a photo to a capture that is not yet refined. The file must already be stripped of metadata
   * (see photo.ts). The owner confirms that no face, number plate or readable screen is in it: HRVST
   * cannot see that for them. Restricted places take no photo at all. A new photo replaces the old one.
   */
  addPhoto(captureId: string, photo: StrippedPhoto, confirmedClear: boolean, actor?: string): Capture {
    const capture = this.requireCapture(captureId);
    mustBe(actor, capture.owner, "owner");
    if (capture.status !== "captured") throw new HrvstError("a photo can only be added before the capture is refined", 409);
    if (RESTRICTED.has(capture.placeClass)) throw new HrvstError("a restricted place cannot carry a photo", 400);
    if (!confirmedClear) throw new HrvstError("confirm that no face, number plate or readable screen is in the photo");
    const owned = [...this.captures.values()].filter((c) => c.owner === capture.owner && c.photo && c.id !== capture.id).length;
    if (owned >= PHOTO_LIMIT) throw new HrvstError(`at most ${PHOTO_LIMIT} photos per person; delete some captures first`, 409);
    this.photos.set(capture.id, { type: photo.type, bytes: photo.bytes });
    capture.photo = {
      type: photo.type,
      bytes: photo.bytes.length,
      width: photo.width,
      height: photo.height,
      digest: sha256Bytes(photo.bytes),
      removed: photo.removed,
      addedAt: iso(),
    };
    return capture;
  }

  /** Take the photo off a capture that is not yet refined. */
  removePhoto(captureId: string, actor?: string): Capture {
    const capture = this.requireCapture(captureId);
    mustBe(actor, capture.owner, "owner");
    if (capture.status !== "captured") throw new HrvstError("the photo is part of the packet now; delete the packet instead", 409);
    delete capture.photo;
    this.photos.delete(capture.id);
    return capture;
  }

  /** The owner's own photo, as stored. */
  photoOfCapture(captureId: string, actor?: string): { type: PhotoRef["type"]; bytes: Buffer } {
    const capture = this.requireCapture(captureId);
    mustBe(actor, capture.owner, "owner");
    const photo = capture.photo && this.photos.get(capture.id);
    if (!photo) throw new HrvstError("no photo", 404);
    return photo;
  }

  /** The photo that came with a licence, for the licensee only. */
  photoOfGrant(grantId: string, actor?: string): { type: PhotoRef["type"]; bytes: Buffer } {
    const grant = this.grants.find((g) => g.id === grantId);
    if (!grant) throw new HrvstError("grant not found", 404);
    mustBe(actor, grant.licensee, "licensee");
    const packet = this.requirePacket(grant.packetId);
    const photo = packet.photo && this.photos.get(packet.captureId);
    if (!photo) throw new HrvstError("no photo", 404);
    return photo;
  }

  /**
   * Many captures at once, for one owner. Each row stands alone: a bad row is reported by its number and
   * the rest go in. A row whose note and place match a capture the owner already has is skipped, so
   * importing the same file twice adds nothing. With refine, each new capture goes through the privacy
   * filter into a packet straight away; restricted places still stay on the device (no opt-in here).
   */
  importCaptures(owner: string, rows: Array<Omit<CaptureInput, "owner"> | { error: string }>, refine = false): ImportResult {
    if (!rows.length) throw new HrvstError("nothing to import");
    if (rows.length > 100) throw new HrvstError("at most 100 rows in one import");
    const who = owner.trim();
    const seen = new Set<string>();
    for (const c of this.captures.values()) if (c.owner === who && c.status !== "deleted") seen.add(c.rawDigest);
    const result: ImportResult = { imported: 0, refined: 0, excluded: 0, duplicates: [], errors: [], captureIds: [] };
    rows.forEach((row, n) => {
      const line = n + 1;
      if ("error" in row) return void result.errors.push({ row: line, error: row.error });
      const digest = sha256(`${who}|${String(row.note ?? "").trim()}|${row.placeLabel}`);
      if (seen.has(digest)) return void result.duplicates.push(line);
      try {
        const capture = this.capture({ ...row, owner: who });
        seen.add(capture.rawDigest);
        result.imported++;
        result.captureIds.push(capture.id);
        if (refine) {
          const done = this.refine(capture.id, false, who);
          if (done.packet) result.refined++;
          else result.excluded++;
        }
      } catch (error) {
        if (!(error instanceof HrvstError)) throw error;
        result.errors.push({ row: line, error: error.message });
      }
    });
    return result;
  }

  refine(captureId: string, optedIn = false, actor?: string): { capture: Capture; packet?: Packet } {
    const capture = this.requireCapture(captureId);
    mustBe(actor, capture.owner, "owner");
    if (capture.status === "deleted") throw new HrvstError("capture was deleted", 409);
    // One capture makes one packet: refining again would put the same observation on sale twice.
    if (capture.status === "refined") throw new HrvstError("capture is already refined", 409);
    if (RESTRICTED.has(capture.placeClass) && !optedIn) {
      capture.status = "excluded";
      capture.excludedReason = `${capture.placeClass} stays on the device until the owner opts in`;
      return { capture };
    }
    const filtered = privacyFilter(capture.note);
    // The place label is shown in the market to anyone, so it is filtered like the note.
    const label = privacyFilter(capture.placeLabel);
    capture.note = filtered.text;
    capture.placeLabel = label.text.trim() || "unspecified";
    capture.redactions = [...new Set([...filtered.redactions, ...label.redactions])];
    capture.status = "refined";
    const packet = this.packagePacket(capture);
    if (RESTRICTED.has(capture.placeClass)) packet.permittedUses = [`restricted:${capture.placeClass}`];
    return { capture, packet };
  }

  private packagePacket(capture: Capture): Packet {
    const proof = sha256(
      `${this.chainTip ?? "genesis"}|${capture.owner}|${capture.capturedAt}|${capture.rawDigest}|${capture.note}`,
    );
    const packet: Packet = {
      id: nid("pkt"),
      captureId: capture.id,
      owner: capture.owner,
      observation: capture.note,
      quality: Math.min(0.99, Math.round((qualityOf(capture.note, capture.placeClass, capture) + (capture.photo ? 0.02 : 0) + (capture.followsUp ? 0.02 : 0)) * 100) / 100),
      permittedUses: ["inspection", "research"],
      placeLabel: capture.placeLabel,
      status: "draft",
      proof,
      previousProof: this.chainTip,
      createdAt: iso(),
      expiresAt: iso(Date.now() + 1000 * 60 * 60 * 24 * 180),
      priceCredits: 40,
      ...details(capture),
      ...(capture.area ? { area: { ...capture.area } } : {}),
      ...(capture.photo ? { photo: { ...capture.photo } } : {}),
      ...(capture.followsUp ? { followsUp: { ...capture.followsUp } } : {}),
      ...(capture.observedAt ? { observedAt: capture.observedAt } : {}),
    };
    this.chainTip = proof;
    this.packets.set(packet.id, packet);
    this.chainWalk = undefined;
    return packet;
  }

  decide(packetId: string, action: "keep" | "list" | "delete", priceCredits?: number, actor?: string): Packet {
    const packet = this.requirePacket(packetId);
    mustBe(actor, packet.owner, "owner");
    if (action === "delete") {
      // An expired packet is retired but its text is still the owner's to wipe; a deleted one is done.
      const capture = this.captures.get(packet.captureId);
      if (packet.status === "retired" && (!capture || capture.status === "deleted")) throw new HrvstError("packet was already deleted", 409);
      this.erasePacket(packet);
      return packet;
    }
    if (packet.status === "retired") throw new HrvstError("packet is retired", 409);
    if (action === "keep") {
      packet.status = "private";
      return packet;
    }
    const restricted = restrictedSalePlace(packet);
    if (restricted) throw new HrvstError(`observations from ${restricted} are not sold`, 403);
    if (priceCredits !== undefined) {
      packet.priceCredits = creditsIn(priceCredits, "price");
    }
    const firstListing = packet.status !== "listed";
    packet.status = "listed";
    // Buyers who asked for a follow-up on the earlier packet hear that one is on the market.
    if (firstListing && packet.followsUp) {
      // Any packet earlier in the same history counts: the owner usually follows up the newest one.
      const thread = this.threadOf(packet);
      for (const g of this.grants) {
        if (!g.followUpAskedAt || g.packetId === packet.id) continue;
        const bought = this.packets.get(g.packetId);
        if (!bought || this.threadOf(bought) !== thread || bought.createdAt > packet.createdAt) continue;
        delete g.followUpAskedAt;
        this.notify(g.licensee, "follow_up_listed", packet.placeLabel, { packetId: packet.id });
      }
    }
    return packet;
  }

  /**
   * The owner asks to be reminded to look again at a packet in `days` (1 to 90); null clears it. The
   * reminder arrives in their activity feed when the sweep finds it due.
   */
  remindMe(packetId: string, days: number | null, actor?: string, now = Date.now()): Packet {
    const packet = this.requirePacket(packetId);
    mustBe(actor, packet.owner, "owner");
    if (days === null) {
      delete packet.remindAt;
      return packet;
    }
    if (packet.status !== "private" && packet.status !== "listed") throw new HrvstError("keep or list the packet first", 409);
    if (!Number.isInteger(days) || days < 1 || days > REMIND_MAX_DAYS) throw new HrvstError(`days must be a whole number from 1 to ${REMIND_MAX_DAYS}`);
    packet.remindAt = iso(now + days * 24 * 60 * 60 * 1000);
    return packet;
  }

  /**
   * A licensee asks the contributor to look again. The contributor hears about it without learning who
   * asked; the buyer hears back once a follow-up is listed. Once a week per licence at most.
   */
  askFollowUp(grantId: string, actor?: string, now = Date.now()): Grant {
    const grant = this.grants.find((g) => g.id === grantId);
    if (!grant) throw new HrvstError("grant not found", 404);
    mustBe(actor, grant.licensee, "licensee");
    const packet = this.requirePacket(grant.packetId);
    const capture = this.captures.get(packet.captureId);
    if (packet.status === "retired" || !capture || capture.status === "deleted") throw new HrvstError("the contributor can no longer follow this up", 409);
    if (grant.followUpAskedAt && now - Date.parse(grant.followUpAskedAt) < FOLLOW_UP_ASK_GAP_MS) throw new HrvstError("you asked within the last 7 days", 429);
    grant.followUpAskedAt = iso(now);
    this.notify(packet.owner, "follow_up_asked", packet.placeLabel, { packetId: packet.id });
    return grant;
  }

  postMission(input: {
    buyer: string;
    title: string;
    brief: string;
    rewardCredits: number;
    placeClass: PlaceClass;
    /** Optional: whole days (1 to 90) until the mission lapses. */
    deadlineDays?: number;
    /** Optional: up to 10 questions the contributor answers when submitting. */
    questions?: unknown;
    /** Optional: the approximate area it should be seen in, snapped to the 1 km grid. */
    area?: { lat: unknown; lon: unknown };
    /** With area: how far from it a submission may be, 1 to 50 km (default 5). */
    withinKm?: number;
  }, now = Date.now()): Mission {
    const questions = questionsFrom(input.questions);
    const area = input.area ? coarseArea(input.area.lat, input.area.lon) : undefined;
    if (input.withinKm !== undefined && !area) throw new HrvstError("withinKm needs an area");
    const withinKm = input.withinKm ?? MISSION_DEFAULT_KM;
    if (!Number.isInteger(withinKm) || withinKm < 1 || withinKm > 50) throw new HrvstError("withinKm must be a whole number from 1 to 50");
    if (input.deadlineDays !== undefined && (!Number.isInteger(input.deadlineDays) || input.deadlineDays < 1 || input.deadlineDays > 90)) {
      throw new HrvstError("deadline must be a whole number of days from 1 to 90");
    }
    if (!input.buyer.trim() || !input.title.trim()) throw new HrvstError("buyer and title are required");
    const buyer = account(input.buyer, "buyer");
    const title = bounded(input.title, LIMITS.title, "title");
    const brief = bounded(input.brief, LIMITS.brief, "brief");
    creditsIn(input.rewardCredits, "reward");
    if (RESTRICTED.has(input.placeClass)) throw new HrvstError(`a mission cannot ask for ${input.placeClass}`);
    const reward = Math.round(input.rewardCredits);
    if ((this.balances.get(buyer) ?? 0) < reward) {
      throw new HrvstError("buyer cannot cover the reward");
    }
    const mission: Mission = {
      id: nid("msn"),
      buyer,
      title,
      brief,
      rewardCredits: reward,
      placeClass: input.placeClass,
      status: "open",
      createdAt: iso(now),
      escrowed: true,
      ...(input.deadlineDays ? { deadline: iso(now + input.deadlineDays * DAY_MS) } : {}),
      ...(questions.length ? { questions } : {}),
      ...(area ? { area, withinKm } : {}),
    };
    this.credit(buyer, -reward, `escrow ${mission.id}`);
    this.credit(ESCROW, reward, `escrow ${mission.id}`);
    this.missions.set(mission.id, mission);
    return mission;
  }

  /**
   * The same mission for several people at once ("I need 10 observations of supermarket queues"). Each
   * copy is an ordinary mission with its own held reward, so claiming, answering, accepting and lapsing
   * work as for one; they share a batch so one person can take only one copy at a time.
   */
  postMissionBatch(input: Parameters<HrvstBackend["postMission"]>[0], copies: number): Mission[] {
    if (!Number.isInteger(copies) || copies < 2 || copies > MISSION_MAX_COPIES) {
      throw new HrvstError(`copies must be a whole number from 2 to ${MISSION_MAX_COPIES}`);
    }
    const buyer = input.buyer.trim();
    const total = Math.round(input.rewardCredits) * copies;
    if (Number.isFinite(total) && (this.balances.get(buyer) ?? 0) < total) {
      throw new HrvstError(`buyer cannot cover ${copies} rewards (${total} credits)`);
    }
    const batch = nid("bat");
    const missions: Mission[] = [];
    for (let i = 0; i < copies; i++) {
      const mission = this.postMission(input);
      mission.batch = { id: batch, index: i + 1, size: copies };
      missions.push(mission);
    }
    return missions;
  }

  /**
   * A mission that comes back every `everyDays` days, `times` times in all. The first occurrence is
   * posted now; each later one is posted by the sweep when it falls due, with its own held reward, so the
   * buyer never has more than one reward per occurrence held and pays nothing for occurrences that were
   * never posted. Each occurrence lapses before the next one comes (its deadline is at most `everyDays`).
   * If the buyer cannot cover a reward when it falls due, the recurrence stops and they are told.
   */
  postRecurring(input: Parameters<HrvstBackend["postMission"]>[0], everyDays: number, times: number, now = Date.now()): { recurrence: Recurrence; mission: Mission } {
    if (!Number.isInteger(everyDays) || everyDays < 1 || everyDays > RECUR_MAX_EVERY_DAYS) {
      throw new HrvstError(`everyDays must be a whole number from 1 to ${RECUR_MAX_EVERY_DAYS}`);
    }
    if (!Number.isInteger(times) || times < 2 || times > RECUR_MAX_TIMES) {
      throw new HrvstError(`times must be a whole number from 2 to ${RECUR_MAX_TIMES}`);
    }
    if (input.deadlineDays !== undefined && input.deadlineDays > everyDays) {
      throw new HrvstError("a repeating mission's deadline cannot be longer than the gap between occurrences");
    }
    const deadlineDays = input.deadlineDays ?? everyDays;
    const mission = this.postMission({ ...input, deadlineDays }, now);
    const recurrence: Recurrence = {
      id: nid("rec"),
      buyer: mission.buyer,
      everyDays,
      times,
      posted: 1,
      nextAt: iso(now + everyDays * DAY_MS),
      status: "active",
      template: {
        title: mission.title,
        brief: mission.brief,
        rewardCredits: mission.rewardCredits,
        placeClass: mission.placeClass,
        deadlineDays,
        ...(mission.questions ? { questions: mission.questions } : {}),
        ...(mission.area ? { area: mission.area, withinKm: mission.withinKm } : {}),
      },
      missionIds: [mission.id],
      createdAt: iso(now),
    };
    mission.series = { id: recurrence.id, index: 1, size: times };
    this.recurrences.set(recurrence.id, recurrence);
    return { recurrence, mission };
  }

  /** The buyer stops a repeating mission. Occurrences already posted stay as they are. */
  stopRecurring(recurrenceId: string, actor?: string): Recurrence {
    const recurrence = this.recurrences.get(recurrenceId);
    if (!recurrence) throw new HrvstError("no such repeating mission", 404);
    mustBe(actor, recurrence.buyer, "buyer");
    if (recurrence.status !== "active") throw new HrvstError(`this repeating mission is already ${recurrence.status}`, 409);
    this.endRecurrence(recurrence, "buyer");
    return recurrence;
  }

  private endRecurrence(recurrence: Recurrence, reason?: Recurrence["stoppedReason"]) {
    delete recurrence.nextAt;
    recurrence.status = reason ? "stopped" : "done";
    if (reason) recurrence.stoppedReason = reason;
  }

  /** Post the next occurrence of every repeating mission that has fallen due. Returns how many were posted. */
  private postDueRecurrences(now: number): number {
    let posted = 0;
    for (const recurrence of this.recurrences.values()) {
      if (recurrence.status !== "active" || !recurrence.nextAt || Date.parse(recurrence.nextAt) > now) continue;
      const { template } = recurrence;
      // A sweep that ran late posts one occurrence, not a backlog; the next is a full gap away.
      // Posted more than an hour late: the next round is a full gap from now, so this one keeps its whole window.
      const due = Date.parse(recurrence.nextAt);
      const next = (now - due > 60 * 60_000 ? now : due) + recurrence.everyDays * DAY_MS;
      let mission: Mission;
      try {
        mission = this.postMission({ buyer: recurrence.buyer, ...template }, now);
      } catch (e) {
        if (!(e instanceof HrvstError)) throw e;
        this.endRecurrence(recurrence, "funds");
        this.notify(recurrence.buyer, "recurring_stopped", template.title, { credits: template.rewardCredits });
        continue;
      }
      recurrence.posted++;
      mission.series = { id: recurrence.id, index: recurrence.posted, size: recurrence.times };
      recurrence.missionIds.push(mission.id);
      this.notify(recurrence.buyer, "recurring_posted", template.title, { missionId: mission.id });
      posted++;
      if (recurrence.posted >= recurrence.times) this.endRecurrence(recurrence);
      else {
        recurrence.nextAt = iso(next);
        // A round lapses before the next one comes, even one posted late: one reward held at a time.
        if (!mission.deadline || Date.parse(mission.deadline) > next) mission.deadline = iso(next);
      }
    }
    return posted;
  }

  /** The buyer withdraws an open mission and the held reward comes back. */
  cancelMission(missionId: string, actor?: string): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.buyer, "buyer");
    const stale = mission.status === "claimed" && Date.now() - new Date(mission.claimedAt ?? 0).getTime() > CLAIM_TIMEOUT_MS;
    if (mission.status !== "open" && !stale) {
      throw new HrvstError("only an open mission, or one claimed over 7 days ago with no submission, can be cancelled", 409);
    }
    if (mission.escrowed) {
      this.credit(ESCROW, -mission.rewardCredits, `refund ${mission.id}`);
      this.credit(mission.buyer, mission.rewardCredits, `refund ${mission.id}`);
    }
    if (mission.status === "claimed" && mission.claimer) this.notify(mission.claimer, "claim_cancelled", mission.title, { missionId: mission.id });
    mission.status = "cancelled";
    return mission;
  }

  claimMission(missionId: string, owner: string): Mission {
    const mission = this.requireMission(missionId);
    if (mission.status !== "open") throw new HrvstError("mission is not open", 409);
    lapsed(mission);
    owner = account(owner, "owner");
    if (owner === mission.buyer) throw new HrvstError("buyer cannot claim their own mission");
    let holding = 0;
    for (const m of this.missions.values()) if (m.status === "claimed" && m.claimer === owner) holding++;
    if (holding >= MAX_OPEN_CLAIMS) {
      throw new HrvstError(`you already hold ${MAX_OPEN_CLAIMS} claimed missions; submit or give one back first`, 409);
    }
    if (mission.batch) {
      const taken = [...this.missions.values()].some((m) =>
        m.batch?.id === mission.batch!.id && m.id !== mission.id && m.claimer === owner &&
        (m.status === "claimed" || m.status === "submitted" || m.status === "accepted"));
      if (taken) throw new HrvstError("you already have a copy of this mission; each copy goes to someone else", 409);
    }
    mission.status = "claimed";
    mission.claimer = owner;
    mission.claimedAt = iso();
    this.notify(mission.buyer, "mission_claimed", mission.title, { missionId: mission.id });
    return mission;
  }

  /** The claimer gives the mission back so someone else can take it. */
  releaseMission(missionId: string, actor?: string): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.claimer, "claimer");
    if (mission.status !== "claimed") throw new HrvstError("only a claimed mission can be released", 409);
    this.notify(mission.buyer, "mission_released", mission.title, { missionId: mission.id });
    return this.reopen(mission);
  }

  /** The buyer turns a submission down. The mission reopens and the reward stays in escrow. */
  rejectMission(missionId: string, actor?: string): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.buyer, "buyer");
    if (mission.status !== "submitted" || !mission.packetId) throw new HrvstError("mission has no submission", 409);
    mission.rejectedPackets = [...(mission.rejectedPackets ?? []), mission.packetId];
    if (mission.claimer) this.notify(mission.claimer, "submission_rejected", mission.title, { missionId: mission.id, packetId: mission.packetId });
    return this.reopen(mission);
  }

  private reopen(mission: Mission): Mission {
    mission.status = "open";
    delete mission.claimer;
    delete mission.claimedAt;
    delete mission.packetId;
    delete mission.answers;
    delete mission.submittedAt;
    delete mission.waitingNoticeAt;
    return mission;
  }

  submitMission(missionId: string, packetId: string, actor?: string, answers?: unknown): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.claimer, "claimer");
    if (mission.status !== "claimed" || !mission.claimer) throw new HrvstError("mission is not claimed", 409);
    lapsed(mission);
    const packet = this.requirePacket(packetId);
    if (packet.owner !== mission.claimer) throw new HrvstError("packet is not owned by the claimer");
    if (mission.rejectedPackets?.includes(packet.id)) throw new HrvstError("the buyer already turned this packet down", 409);
    // The buyer would pay twice for one observation: once already, or through another of their missions.
    const held = this.grants.some((g) => g.packetId === packet.id && g.licensee === mission.buyer) ||
      [...this.missions.values()].some((m) => m.id !== mission.id && m.buyer === mission.buyer && m.packetId === packet.id &&
        (m.status === "submitted" || m.status === "accepted"));
    if (held) throw new HrvstError("the buyer already has this packet; send a different one", 409);
    if (this.retireIfExpired(packet)) throw new HrvstError("packet has expired", 409);
    if (packet.status === "draft" || packet.status === "retired") {
      throw new HrvstError("packet must be kept or listed before it can fulfil a mission");
    }
    const restricted = restrictedSalePlace(packet);
    if (restricted) throw new HrvstError(`observations from ${restricted} are not sold`, 403);
    if (mission.area) {
      const km = mission.withinKm ?? MISSION_DEFAULT_KM;
      if (!packet.area) throw new HrvstError(`this mission wants an observation within ${km} km of its area: capture with the approximate area turned on`);
      if (distanceKm(mission.area, packet.area) > km) throw new HrvstError(`this packet was seen more than ${km} km from the mission's area`);
    }
    const checked = answersFor(mission.questions ?? [], answers);
    mission.status = "submitted";
    mission.packetId = packet.id;
    mission.submittedAt = iso();
    delete mission.waitingNoticeAt;
    if (Object.keys(checked).length) mission.answers = checked;
    else delete mission.answers;
    this.notify(mission.buyer, "mission_submitted", mission.title, { missionId: mission.id });
    return mission;
  }

  /**
   * The submission as the buyer sees it before deciding: place, quality, uses and when it was made.
   * The observation itself comes only with the licence that accepting creates.
   */
  submissionPreview(missionId: string, actor?: string): SubmissionPreview {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.buyer, "buyer");
    if (mission.status !== "submitted" || !mission.packetId) throw new HrvstError("mission has no submission", 409);
    const packet = this.requirePacket(mission.packetId);
    return {
      missionId: mission.id,
      placeLabel: packet.placeLabel,
      quality: packet.quality,
      permittedUses: [...packet.permittedUses],
      createdAt: packet.createdAt,
      rejectedBefore: mission.rejectedPackets?.length ?? 0,
      answered: Object.keys(mission.answers ?? {}).length,
      questions: mission.questions?.length ?? 0,
    };
  }

  acceptMission(missionId: string, actor?: string): Mission {
    const mission = this.requireMission(missionId);
    mustBe(actor, mission.buyer, "buyer");
    if (mission.status !== "submitted" || !mission.packetId || !mission.claimer) {
      throw new HrvstError("mission has no submission", 409);
    }
    const sent = this.requirePacket(mission.packetId);
    // Expired since the last sweep: retire it now (which reopens this mission) rather than pay for it.
    if (this.retireIfExpired(sent)) throw new HrvstError("the packet sent for this mission has expired; the mission is open again", 409);
    if (sent.status === "retired") throw new HrvstError("the packet sent for this mission has expired or was deleted", 409);
    if (this.grants.some((g) => g.packetId === sent.id && g.licensee === mission.buyer)) {
      throw new HrvstError("you already hold this packet; turn the submission down instead", 409);
    }
    this.credit(mission.escrowed ? ESCROW : mission.buyer, -mission.rewardCredits, `mission ${mission.id}`);
    const platform = Math.round((mission.rewardCredits * PLATFORM_FEE_BPS) / 10_000);
    const contributor = mission.rewardCredits - platform;
    this.credit(mission.claimer, contributor, `mission ${mission.id}`);
    this.credit("platform", platform, `mission fee ${mission.id}`);
    this.grants.push({
      id: nid("grn"),
      packetId: mission.packetId,
      licensee: mission.buyer,
      terms: `mission:${mission.id}`,
      priceCredits: mission.rewardCredits,
      contributorCredits: contributor,
      platformCredits: platform,
      issuedAt: iso(),
    });
    mission.status = "accepted";
    this.notify(mission.claimer, "submission_accepted", mission.title, { missionId: mission.id, packetId: mission.packetId, credits: contributor });
    return mission;
  }

  license(packetId: string, licensee: string): Grant {
    const packet = this.requirePacket(packetId);
    const restricted = restrictedSalePlace(packet);
    if (restricted) throw new HrvstError(`observations from ${restricted} are not sold`, 403);
    if (packet.status !== "listed") throw new HrvstError("packet is not listed", 409);
    licensee = account(licensee, "licensee");
    if (licensee === packet.owner) throw new HrvstError("owner already holds the packet");
    if (this.grants.some((g) => g.packetId === packet.id && g.licensee === licensee)) {
      throw new HrvstError("licensee already holds this packet", 409);
    }
    for (const m of this.missions.values()) {
      if (m.buyer !== licensee) continue;
      if (m.status === "submitted" && m.packetId === packet.id) {
        throw new HrvstError("this packet was sent for one of your missions; accept or turn it down there", 409);
      }
      if (m.rejectedPackets?.includes(packet.id)) throw new HrvstError("you turned this packet down for one of your missions", 409);
    }
    // Expired since the last sweep: retire it properly here (the sweep skips retired packets).
    if (this.retireIfExpired(packet)) throw new HrvstError("packet has expired", 409);
    const price = packet.priceCredits;
    this.credit(licensee, -price, `license ${packet.id}`);
    const platform = Math.round((price * PLATFORM_FEE_BPS) / 10_000);
    const contributor = price - platform;
    this.credit(packet.owner, contributor, `license ${packet.id}`);
    this.credit("platform", platform, `license fee ${packet.id}`);
    const grant: Grant = {
      id: nid("grn"),
      packetId: packet.id,
      licensee,
      terms: packet.permittedUses.join(","),
      priceCredits: price,
      contributorCredits: contributor,
      platformCredits: platform,
      issuedAt: iso(),
    };
    this.grants.push(grant);
    this.notify(packet.owner, "sold", packet.placeLabel, { packetId: packet.id, credits: contributor });
    return grant;
  }

  /** True (and the packet retired as the sweep would) when it is past its expiry but not yet retired. */
  private retireIfExpired(packet: Packet, now = Date.now()): boolean {
    if (packet.status === "retired" || Date.parse(packet.expiresAt) >= now) return false;
    this.expirePacket(packet);
    return true;
  }

  /** Retire an expired packet: its owner hears, and a mission still waiting on it reopens (reward held). */
  private expirePacket(packet: Packet) {
    if (packet.status === "listed" || packet.status === "private") this.notify(packet.owner, "packet_expired", packet.placeLabel, { packetId: packet.id });
    packet.status = "retired";
    for (const mission of this.missions.values()) {
      if (mission.status !== "submitted" || mission.packetId !== packet.id) continue;
      this.notify(mission.buyer, "mission_released", mission.title, { missionId: mission.id });
      if (mission.claimer) this.notify(mission.claimer, "submission_rejected", mission.title, { missionId: mission.id, packetId: packet.id });
      this.reopen(mission);
    }
  }

  /**
   * Tidy up what time has run out on: a packet past its expiry is retired (its owner keeps the text,
   * but it can no longer be sold or used for a mission), and an open or claimed mission past its deadline
   * is cancelled with the reward refunded. A submitted mission waits for the buyer. Returns what changed.
   */
  sweep(now = Date.now()): { packetsRetired: number; missionsLapsed: number; reminders: number; missionsPosted: number } {
    let packetsRetired = 0;
    let missionsLapsed = 0;
    let reminders = 0;
    for (const packet of this.packets.values()) {
      if (packet.remindAt && Date.parse(packet.remindAt) <= now) {
        delete packet.remindAt;
        if (packet.status === "listed" || packet.status === "private") {
          this.notify(packet.owner, "look_again", packet.placeLabel, { packetId: packet.id });
          reminders++;
        }
      }
      if (packet.status !== "retired" && new Date(packet.expiresAt).getTime() < now) {
        this.expirePacket(packet);
        packetsRetired++;
      }
    }
    for (const mission of this.missions.values()) {
      // A submission the buyer has left for SUBMISSION_NUDGE_MS: remind them once, since the contributor
      // is not paid and the reward stays held until they accept or reject it.
      if (mission.status === "submitted" && mission.submittedAt && !mission.waitingNoticeAt &&
        Date.parse(mission.submittedAt) + SUBMISSION_NUDGE_MS <= now) {
        mission.waitingNoticeAt = iso(now);
        this.notify(mission.buyer, "submission_waiting", mission.title, { missionId: mission.id });
        reminders++;
      }
      if (!mission.deadline || new Date(mission.deadline).getTime() >= now) continue;
      if (mission.status !== "open" && mission.status !== "claimed") continue;
      if (mission.escrowed) {
        this.credit(ESCROW, -mission.rewardCredits, `lapsed ${mission.id}`);
        this.credit(mission.buyer, mission.rewardCredits, `lapsed ${mission.id}`);
      }
      this.notify(mission.buyer, "mission_lapsed", mission.title, { missionId: mission.id, ...(mission.escrowed ? { credits: mission.rewardCredits } : {}) });
      if (mission.status === "claimed" && mission.claimer) this.notify(mission.claimer, "mission_lapsed", mission.title, { missionId: mission.id });
      mission.status = "cancelled";
      missionsLapsed++;
    }
    // After lapsing, so an occurrence's reward is back with the buyer before the next one is held.
    const missionsPosted = this.postDueRecurrences(now);
    return { packetsRetired, missionsLapsed, reminders, missionsPosted };
  }

  /** Listed, unexpired packets as a buyer sees them before paying. */
  market(filter: MarketFilter = {}): Listing[] {
    return this.marketPage(filter).listings;
  }

  /**
   * One page of the market: the matching packets are filtered and sorted first, and only the page is
   * turned into listings. `total` is how many match.
   */
  marketPage(filter: MarketFilter = {}, offset = 0, limit = Infinity): { total: number; listings: Listing[] } {
    const now = Date.now();
    const q = filter.q?.trim().toLowerCase();
    // A thread can be asked for by any packet in it.
    const asked = filter.thread ? this.packets.get(filter.thread) : undefined;
    const threadWanted = asked ? this.threadOf(asked) : filter.thread;
    // A thread's size counts only what a buyer can find in the market, never the owner's private packets.
    const onSale = [...this.packets.values()].filter((p) => p.status === "listed" && Date.parse(p.expiresAt) >= now && !restrictedSalePlace(p));
    const sizes = new Map<string, number>();
    for (const p of onSale) sizes.set(this.threadOf(p), (sizes.get(this.threadOf(p)) ?? 0) + 1);
    const matching = onSale.filter((p) =>
      (!q || p.placeLabel.toLowerCase().includes(q)) &&
      (filter.minQuality === undefined || p.quality >= filter.minQuality) &&
      (filter.maxPrice === undefined || p.priceCredits <= filter.maxPrice) &&
      (!filter.use || p.permittedUses.includes(filter.use)) &&
      (!filter.category || (p.category ?? "other") === filter.category) &&
      (!filter.tag || (p.tags ?? []).includes(filter.tag)) &&
      (filter.minSeverity === undefined || (p.severity ?? 0) >= filter.minSeverity) &&
      (!filter.near || (p.area !== undefined && distanceKm(filter.near, p.area) <= (filter.withinKm ?? 5))) &&
      (!filter.withPhoto || p.photo !== undefined) &&
      (!filter.fact || (p.facts !== undefined && filter.fact in p.facts)) &&
      (!filter.barcode || p.facts?.barcode === filter.barcode) &&
      (!filter.thread || this.threadOf(p) === threadWanted));
    // ISO times compare as plain strings.
    const later = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
    const by: Record<MarketSort, (a: Packet, b: Packet) => number> = {
      newest: (a, b) => later(a.createdAt, b.createdAt),
      cheapest: (a, b) => a.priceCredits - b.priceCredits || later(a.createdAt, b.createdAt),
      quality: (a, b) => b.quality - a.quality || a.priceCredits - b.priceCredits,
      urgent: (a, b) => (b.severity ?? 0) - (a.severity ?? 0) || later(a.createdAt, b.createdAt),
    };
    matching.sort(by[filter.sort ?? "newest"]);
    const listings = matching.slice(offset, offset + limit).map((p): Listing => {
      const { id, placeLabel, category, tags, severity, area, facts, photo, followsUp, observedAt, quality, permittedUses, priceCredits, createdAt, expiresAt } = p;
      const thread = this.threadOf(p);
      return {
        id, placeLabel, category: category ?? "other", tags: tags ?? [], ...(severity ? { severity } : {}), ...(area ? { area } : {}),
        // Which fields are filled, never their values: those are what the buyer pays for.
        ...(facts ? { facts: Object.keys(facts) } : {}),
        ...(photo ? { hasPhoto: true } : {}),
        thread,
        threadSize: sizes.get(thread) ?? 1,
        ...(followsUp ? { followUp: followsUp.status } : {}),
        ...(observedAt ? { observedAt } : {}),
        quality, permittedUses, priceCredits, createdAt, expiresAt,
      };
    });
    return { total: matching.length, listings };
  }

  /** The licensee collects what they paid for. The contributor stays anonymous. */
  delivery(grantId: string, actor?: string): Delivery {
    const grant = this.grants.find((g) => g.id === grantId);
    if (!grant) throw new HrvstError("grant not found", 404);
    mustBe(actor, grant.licensee, "licensee");
    return this.deliver(grant, this.cachedChain());
  }

  /** Every licence this person holds, as they would collect it, oldest first. The chain is walked once. */
  purchasesFor(cid: string): Delivery[] {
    const chain = this.cachedChain();
    return this.grants.filter((g) => g.licensee === cid).map((g) => this.deliver(g, chain));
  }

  private deliver(grant: Grant, { report, sealed }: { report: ChainReport; sealed: Set<string> }): Delivery {
    const { owner: _o, captureId: _c, status: _s, priceCredits: _p, remindAt: _r, ...packet } = this.requirePacket(grant.packetId);
    const check: ProofCheck = !report.ok ? "broken" : sealed.has(packet.id) ? "verified" : "linked";
    const mission = grant.terms.startsWith("mission:") ? this.missions.get(grant.terms.slice("mission:".length)) : undefined;
    if (mission?.questions) return { grant, packet, check, questions: mission.questions, answers: mission.answers ?? {} };
    return { grant, packet, check };
  }

  /** Observe → Understand → Act. A kept or listed fault becomes an Architect score, still unapproved. */
  signalArchitect(packetId: string, actor?: string, routingNote?: string): ArchitectSignal {
    const packet = this.requirePacket(packetId);
    mustBe(actor, packet.owner, "owner");
    if (packet.status !== "private" && packet.status !== "listed") {
      throw new HrvstError("only an approved packet can start work");
    }
    if (restrictedSalePlace(packet) === "military" || this.captures.get(packet.captureId)?.placeClass === "military") {
      throw new HrvstError("HRVST does not task military systems", 403);
    }
    if (this.signals.some((sig) => sig.packetId === packet.id && !sig.delivered)) {
      throw new HrvstError("this packet is already waiting to go to Architect", 409);
    }
    let goal = `Field observation ${packet.id} at ${packet.placeLabel}: ${packet.observation}. Prepare a service request and stop for approval before any irreversible step.`;
    if (
      routingNote &&
      routingNote.length <= 240 &&
      /^[A-Za-z0-9._:!+,\- ;]+$/.test(routingNote) &&
      /[A-Za-z0-9]/.test(routingNote)
    ) {
      goal += ` Geo routing: ${routingNote}.`;
    }
    const signal: ArchitectSignal = {
      id: nid("sig"),
      product: "hrvst",
      type: "fault",
      packetId: packet.id,
      goal,
      createdAt: iso(),
      delivered: false,
    };
    this.signals.push(signal);
    return signal;
  }

  markDelivered(signalId: string, architectScoreId?: string): ArchitectSignal {
    const signal = this.signals.find((item) => item.id === signalId);
    if (!signal) throw new HrvstError("signal not found", 404);
    signal.delivered = true;
    if (architectScoreId) signal.architectScoreId = architectScoreId;
    return signal;
  }

  /** Issue Harvest Credits to an account (a purchase or a grant settled outside HRVST). */
  topUp(account: string, credits: number, reason: string): number {
    const who = account.trim();
    if (!who || who === ESCROW || who === "platform") throw new HrvstError("a person or buyer account is required");
    if (!Number.isInteger(credits) || credits < 1) throw new HrvstError("credits must be a whole number of at least 1");
    if (credits > LIMITS.credits) throw new HrvstError(`a top-up cannot exceed ${LIMITS.credits} credits`);
    bounded(who, LIMITS.id, "account");
    bounded(reason, LIMITS.title, "reason");
    if (!reason.trim()) throw new HrvstError("a reason is required");
    this.credit(who, credits, `top up: ${reason.trim()}`);
    return this.balance(who);
  }

  snapshot(): Board {
    return {
      activity: [...this.activity],
      captures: [...this.captures.values()],
      packets: [...this.packets.values()],
      missions: [...this.missions.values()],
      grants: [...this.grants],
      ledger: [...this.ledger],
      signals: [...this.signals],
      balances: Object.fromEntries(this.balances),
      recurrences: [...this.recurrences.values()],
    };
  }

  /** A mission as one person sees it: anyone else who posted or claimed it is `anonymous`. A service sees it all. */
  missionFor(mission: Mission, cid?: string): Mission {
    if (cid === undefined) return mission;
    const hide = (who: string) => (who === cid ? who : ANONYMOUS);
    const { answers, packetId, rejectedPackets: _rejected, ...rest } = mission;
    // Answers are part of what the buyer pays for: the claimer sees their own, the buyer only after accepting.
    const seesAnswers = answers && (mission.claimer === cid || (mission.buyer === cid && mission.status === "accepted"));
    // Which packet was sent is part of it too: with the id a buyer could buy a listed packet cheaply in the
    // market and then turn the submission down. The claimer sees their own; the buyer after accepting.
    const seesPacket = packetId && (mission.claimer === cid || (mission.buyer === cid && mission.status === "accepted"));
    // Turned-down packet ids stay with HRVST: anyone else could tie them to market listings, and the buyer
    // could buy the one they just turned down for its listing price. The preview carries the count.
    // (A service sees the whole mission above.)
        return {
      ...rest,
      buyer: hide(mission.buyer),
      ...(mission.claimer ? { claimer: hide(mission.claimer) } : {}),
      ...(seesAnswers ? { answers } : {}),
      ...(seesPacket ? { packetId } : {}),
    };
  }

  /**
   * What one person may see: their own silo, credits and grants, plus open missions and their own
   * missions. Other people stay anonymous: a contributor does not learn who bought their packet, and
   * nobody learns who posted or claimed a mission that is not theirs.
   */
  snapshotFor(cid: string): Board {
    const hide = (who: string) => (who === cid ? who : ANONYMOUS);
    const packets = [...this.packets.values()].filter((p) => p.owner === cid);
    const mine = new Set(packets.map((p) => p.id));
    return {
      activity: this.activity.filter((a) => a.account === cid).slice(-50).reverse(),
      captures: [...this.captures.values()].filter((c) => c.owner === cid),
      packets,
      missions: [...this.missions.values()]
        .filter((m) => m.status === "open" || m.buyer === cid || m.claimer === cid)
        .map((m) => this.missionFor(m, cid)),
      grants: this.grants
        .filter((g) => g.licensee === cid || mine.has(g.packetId))
        .map((g) => ({ ...g, licensee: hide(g.licensee) })),
      ledger: this.ledger.filter((e) => e.account === cid),
      signals: this.signals.filter((s) => mine.has(s.packetId)),
      balances: { [cid]: this.balance(cid) },
      recurrences: [...this.recurrences.values()].filter((r) => r.buyer === cid),
    };
  }

  /**
   * Deleting erases the words, not the proof. The capture's note is wiped. The packet's observation is
   * wiped too, unless someone already holds a licence to it: they paid for that copy, so it stays for them.
   * Proof hashes stay so the chain still verifies.
   */
  private erasePacket(packet: Packet) {
    this.chainWalk = undefined;
    packet.status = "retired";
    // A mission waiting on this packet cannot be paid for an observation that is gone: it reopens, the
    // reward stays held, and the buyer hears that it was given back.
    for (const mission of this.missions.values()) {
      if (mission.status !== "submitted" || mission.packetId !== packet.id) continue;
      this.notify(mission.buyer, "mission_released", mission.title, { missionId: mission.id });
      this.reopen(mission);
    }
    const licensed = this.grants.some((g) => g.packetId === packet.id);
    if (!licensed) {
      packet.observation = "";
      packet.placeLabel = "deleted";
      delete packet.area;
      delete packet.photo;
      delete packet.facts;
      delete packet.tags;
    }
    delete packet.remindAt;
    this.withdrawSignals(packet);
    const capture = this.captures.get(packet.captureId);
    if (capture) this.eraseCapture(capture, licensed);
  }

  /**
   * A fault report carries the observation in its words. One not yet handed to Architect is withdrawn;
   * HRVST's copy of one already handed over keeps only which packet it was about.
   */
  private withdrawSignals(packet: Packet) {
    this.signals = this.signals.filter((sig) => sig.packetId !== packet.id || sig.delivered);
    for (const sig of this.signals) if (sig.packetId === packet.id) sig.goal = `Field observation ${packet.id}: erased by its owner.`;
  }

  /** keepPhoto: a buyer licensed the packet, so the photo they paid for stays for them. */
  private eraseCapture(capture: Capture, keepPhoto = false) {
    this.chainWalk = undefined;
    if (capture.status !== "deleted") this.liveCaptures.set(capture.owner, Math.max(0, (this.liveCaptures.get(capture.owner) ?? 1) - 1));
    capture.status = "deleted";
    capture.note = "";
    capture.placeLabel = "deleted";
    delete capture.excludedReason;
    delete capture.area;
    delete capture.photo;
    if (capture.clientRef) this.clientRefs?.delete(`${capture.owner}|${capture.clientRef}`);
    delete capture.clientRef;
    delete capture.facts;
    if (!keepPhoto) this.photos.delete(capture.id);
  }

  /** Everything HRVST holds about one person, for them to download. */
  exportFor(cid: string): Board & {
    owner: string;
    exportedAt: string;
    usage: { consents: ReturnType<UsageLedger["consents"]>; events: UsageEvent[] };
    photos: Array<{ captureId: string; type: PhotoRef["type"]; data: string }>;
  } {
    return {
      owner: cid,
      exportedAt: iso(),
      ...this.snapshotFor(cid),
      usage: { consents: this.usage.consents(cid), events: this.usage.events(cid) },
      photos: [...this.captures.values()]
        .filter((c) => c.owner === cid && c.photo && this.photos.has(c.id))
        .map((c) => ({ captureId: c.id, type: c.photo!.type, data: this.photos.get(c.id)!.bytes.toString("base64") })),
    };
  }

  /** Drop group report sale records older than 30 days; past that, no limit depends on them. */
  pruneCohortSales(now = Date.now()): number {
    const since = now - 30 * 24 * 60 * 60 * 1000;
    const before = this.cohortSales.length + this.summarySales.length;
    this.cohortSales = this.cohortSales.filter((s) => Date.parse(s.at) > since);
    this.summarySales = this.summarySales.filter((s) => Date.parse(s.at) > since);
    return before - this.cohortSales.length - this.summarySales.length;
  }

  /**
   * The listed packets a checklist summary would cover: the market search narrowed to one category with a
   * checklist, packets with at least one answer, the newest SUMMARY_MAX_PACKETS, and never the buyer's own.
   */
  private summaryPool(filter: MarketFilter, buyer?: string): { category: Category; packets: Packet[] } {
    const category = filter.category;
    if (!category || !CHECKLISTS[category]) throw new HrvstError("pick a category that has a checklist");
    const packets = this.market({ ...filter, sort: "newest" })
      .map((l) => this.packets.get(l.id)!)
      .filter((p) => p.facts && Object.keys(p.facts).length && p.owner !== buyer)
      .slice(0, SUMMARY_MAX_PACKETS);
    return { category, packets };
  }

  /** Free: how big a summary for this search would be and what it costs, without any figures. */
  summaryOffer(filter: MarketFilter, buyer?: string): SummaryOffer {
    const { category, packets } = this.summaryPool(filter, buyer);
    const summary = summarise(category, packets);
    const short = summary.packets < SUMMARY_MIN_PACKETS
      ? `needs at least ${SUMMARY_MIN_PACKETS} packets with answers (has ${summary.packets})`
      : summary.contributors < SUMMARY_MIN_PEOPLE
        ? `needs packets from at least ${SUMMARY_MIN_PEOPLE} people (has ${summary.contributors})`
        : undefined;
    return {
      category,
      packets: summary.packets,
      contributors: summary.contributors,
      fields: summary.fields.map((f) => ({ key: f.key, answered: f.answered })),
      priceCredits: summary.packets * SUMMARY_PRICE_PER_PACKET,
      available: !short,
      ...(short ? { reason: short } : {}),
    };
  }

  /**
   * Buy the summary. The price is per packet covered; after the platform fee, each packet's owner gets an
   * equal share per packet and sees the sale in their activity without learning who bought.
   */
  buySummary(filter: MarketFilter, buyer: string): { summary: FactSummary; priceCredits: number } {
    buyer = account(buyer, "buyer");
    const { category, packets } = this.summaryPool(filter, buyer);
    const summary = summarise(category, packets);
    if (summary.packets < SUMMARY_MIN_PACKETS || summary.contributors < SUMMARY_MIN_PEOPLE) {
      throw new HrvstError(`a summary needs at least ${SUMMARY_MIN_PACKETS} packets from ${SUMMARY_MIN_PEOPLE} people`, 409);
    }
    // Two summaries whose packets differ by only a few would, subtracted, give those few packets' answers.
    const ids = new Set(packets.map((p) => p.id));
    for (const sale of this.summarySales) {
      if (sale.buyer !== buyer || sale.category !== category) continue;
      // Counted overall and per field (only packets that answered it), since a field's figures could be
      // subtracted even when other packets pad the overall difference.
      const before = new Set(sale.packets);
      const changed = [...sale.packets.filter((id) => !ids.has(id)), ...[...ids].filter((id) => !before.has(id))]
        .map((id) => this.packets.get(id)).filter((p): p is Packet => Boolean(p));
      const counts = [changed.length, ...(CHECKLISTS[category] ?? []).map((f) => changed.filter((p) => p.facts?.[f.key] !== undefined).length)];
      const differ = counts.find((n) => n > 0 && n < SUMMARY_MIN_PACKETS);
      if (differ !== undefined) {
        throw new HrvstError(`this summary differs from one you bought recently by only ${differ} packet(s); widen or narrow the search so at least ${SUMMARY_MIN_PACKETS} differ`, 409);
      }
    }
    const price = summary.packets * SUMMARY_PRICE_PER_PACKET;
    if (this.balance(buyer) < price) throw new HrvstError(`a summary of ${summary.packets} packets costs ${price} credits`, 402);
    const fee = Math.round((price * PLATFORM_FEE_BPS) / 10_000);
    const shares = splitEvenly(price - fee, packets.length);
    const owed = new Map<string, number>();
    packets.forEach((p, i) => owed.set(p.owner, (owed.get(p.owner) ?? 0) + shares[i]!));
    const label = `${category} summary`;
    this.credit(buyer, -price, label);
    for (const [owner, credits] of owed) {
      this.credit(owner, credits, label);
      this.notify(owner, "summary_sold", category, { credits });
    }
    this.credit("platform", fee, `${label} fee`);
    this.summarySales.push({ buyer, category, at: iso(), packets: [...ids] });
    return { summary, priceCredits: price };
  }

  /**
   * Sell a group report on `app` to `buyer`. The price is cohortPrice of the rounded group size; the
   * platform keeps exactly its 15% and the rest is split evenly among the people in it. Each of them
   * sees the sale in their activity, without the buyer.
   */
  buyCohort(app: string, buyer: string, days = 14, now = Date.now()): { report: CohortReport; priceCredits: number } {
    buyer = account(buyer, "buyer");
    const since = now - Math.max(days, 14) * 24 * 60 * 60 * 1000;
    if (this.cohortSales.some((s) => s.buyer === buyer && s.app === app && Date.parse(s.at) > since)) {
      throw new HrvstError("you already bought a group report on this app recently; one per app per window", 409);
    }
    const { report, people } = this.usage.cohortReport(app, days, now);
    const sellers = people.filter((cid) => cid !== buyer);
    if (sellers.length < people.length) throw new HrvstError("you are part of this group; buy a report you are not in", 409);
    // Priced on the rounded count the report shows, so the price does not give away the exact group size.
    const price = cohortPrice(people.length);
    const fee = Math.round((price * PLATFORM_FEE_BPS) / 10_000);
    const shares = splitEvenly(price - fee, people.length);
    this.credit(buyer, -price, `group report ${app}`);
    people.forEach((cid, i) => {
      this.credit(cid, shares[i]!, `group report ${app}`);
      this.notify(cid, "cohort_sold", `${app} app`, { credits: shares[i]! });
    });
    this.credit("platform", fee, `group report fee ${app}`);
    this.cohortSales.push({ buyer, app, at: new Date(now).toISOString() });
    return { report, priceCredits: price };
  }

  /**
   * Turn a person's usage summary for one app into a packet in their own silo, as a capture of the
   * "digital" kind, refined at once. From there it is like any other packet: kept, listed, delivered
   * with its proof. Needs at least USAGE_MIN_EVENTS events in the window.
   */
  packageUsage(cid: string, app: string, days = 14, now = Date.now()): { summary: UsageSummary; packet: Packet } {
    if (!this.usage.hasConsent(cid, app)) throw new HrvstError(`no usage has been collected for ${app} yet`, 403);
    const summary = this.usage.summarise(cid, app, days, now);
    if (summary.events < USAGE_MIN_EVENTS) {
      throw new HrvstError(`not enough usage yet: ${summary.events} of ${USAGE_MIN_EVENTS} actions in the last ${days} days`, 409);
    }
    const capture = this.capture({
      owner: cid,
      note: describeUsage(summary),
      placeLabel: `${app} app`,
      placeClass: "digital",
      mediaKind: "note",
    });
    const packet = this.refine(capture.id, false, cid).packet!;
    return { summary, packet };
  }

  /**
   * Erase a person's data: every capture and packet (as delete does), every open mission they posted
   * (reward refunded), and every mission they claimed but did not finish (given back). Credits, licences
   * already sold and the ledger stay: they are other people's purchases and the money record.
   */
  eraseAccount(cid: string): { captures: number; packets: number; missionsCancelled: number; missionsReleased: number } {
    let captures = 0;
    let packets = 0;
    let missionsCancelled = 0;
    let missionsReleased = 0;
    const licensedCaptures = new Set<string>();
    for (const packet of this.packets.values()) {
      if (packet.owner !== cid) continue;
      const licensed = this.grants.some((g) => g.packetId === packet.id);
      if (licensed) licensedCaptures.add(packet.captureId);
      if (packet.status === "retired" && (!packet.observation || licensed)) {
        // Already erased, or expired after a sale: its text stays for the buyer, but no fault report
        // may still carry it to Architect.
        this.withdrawSignals(packet);
        delete packet.remindAt;
        continue;
      }
      // erasePacket wipes the capture too, so count it here; the loop below skips it.
      const capture = this.captures.get(packet.captureId);
      if (capture && !(capture.status === "deleted" && !capture.note)) captures++;
      this.erasePacket(packet);
      packets++;
    }
    for (const capture of this.captures.values()) {
      if (capture.owner !== cid || (capture.status === "deleted" && !capture.note)) continue;
      // A photo a buyer paid for stays for them, as when a single packet is deleted.
      this.eraseCapture(capture, licensedCaptures.has(capture.id));
      captures++;
    }
    for (const recurrence of this.recurrences.values()) {
      if (recurrence.buyer === cid && recurrence.status === "active") this.endRecurrence(recurrence, "erased");
    }
    for (const mission of this.missions.values()) {
      if (mission.buyer === cid && mission.status === "open") {
        this.cancelMission(mission.id);
        missionsCancelled++;
      } else if (mission.claimer === cid && mission.status === "claimed") {
        this.releaseMission(mission.id);
        missionsReleased++;
      }
    }
    this.activity = this.activity.filter((a) => a.account !== cid);
    this.summarySales = this.summarySales.filter((s) => s.buyer !== cid);
    this.cohortSales = this.cohortSales.filter((s) => s.buyer !== cid);
    this.usage.erase(cid);
    return { captures, packets, missionsCancelled, missionsReleased };
  }

  /**
   * Check the money record: every balance must equal the sum of its ledger lines, no balance may be
   * negative, and the credits held in all accounts must equal the ledger's total. Returns the
   * accounts that disagree (at most 20), so an edited or damaged data file is noticed on start.
   */
  verifyLedger(): { ok: boolean; issued: number; held: number; mismatches: Array<{ account: string; balance: number; ledger: number }> } {
    const sums = new Map<string, number>();
    // Every move between accounts is a pair of lines that cancel, so the ledger's total is what was issued.
    let issued = 0;
    for (const e of this.ledger) {
      sums.set(e.account, (sums.get(e.account) ?? 0) + e.delta);
      issued += e.delta;
    }
    const mismatches: Array<{ account: string; balance: number; ledger: number }> = [];
    for (const account of new Set([...sums.keys(), ...this.balances.keys()])) {
      const balance = this.balances.get(account) ?? 0;
      const ledger = sums.get(account) ?? 0;
      if ((balance !== ledger || balance < 0) && mismatches.length < 20) mismatches.push({ account, balance, ledger });
    }
    let held = 0;
    for (const b of this.balances.values()) held += b;
    return { ok: mismatches.length === 0 && held === issued, issued, held, mismatches };
  }

  /**
   * Walk the proof chain in the order packets were made. Every packet must point at the proof before
   * it (the first at none), the last must be the stored tip, and where the capture still holds its text
   * the proof is recomputed from it and the packet's observation must match it.
   */
  verifyChain(): ChainReport {
    this.chainWalk = this.walkChain();
    return this.chainWalk.report;
  }

  /** The last walk of the proof chain, redone only after a packet is made or erased. */
  chainReport(): ChainReport {
    return this.cachedChain().report;
  }

  /**
   * The last walk of the chain, kept until a packet is made or erased. Collecting a licence would
   * otherwise walk every packet. verifyChain() always walks afresh and refreshes this.
   */
  private chainWalk?: { report: ChainReport; sealed: Set<string> };
  private cachedChain(): { report: ChainReport; sealed: Set<string> } {
    return (this.chainWalk ??= this.walkChain());
  }

  private walkChain(): { report: ChainReport; sealed: Set<string> } {
    const sealed = new Set<string>();
    let previous: string | null = null;
    let packets = 0;
    const result = (extra: Partial<ChainReport> = {}) => ({
      report: { ok: !extra.reason, packets, sealed: sealed.size, tip: this.chainTip, ...extra },
      sealed,
    });
    for (const packet of this.packets.values()) {
      packets++;
      if (packet.previousProof !== previous) return result({ brokenAt: packet.id, reason: "does not link to the packet before it" });
      const capture = this.captures.get(packet.captureId);
      if (capture && capture.status === "refined" && capture.note) {
        const expected = sha256(`${previous ?? "genesis"}|${capture.owner}|${capture.capturedAt}|${capture.rawDigest}|${capture.note}`);
        if (expected !== packet.proof) return result({ brokenAt: packet.id, reason: "proof does not match its capture" });
        if (packet.observation && packet.observation !== capture.note) return result({ brokenAt: packet.id, reason: "observation differs from its capture" });
        sealed.add(packet.id);
      }
      previous = packet.proof;
    }
    if (previous !== this.chainTip) return result({ reason: "the stored tip is not the last proof" });
    return result();
  }

  /** Everything needed to rebuild the store, including the proof-chain tip. */
  toJSON(withPhotos = true): StoredState {
    const photos = withPhotos ? [...this.photos].map(([captureId, p]) => ({ captureId, type: p.type, data: p.bytes.toString("base64") })) : [];
    return { version: 1, ...this.snapshot(), chainTip: this.chainTip, usage: this.usage.toJSON(), cohortSales: this.cohortSales, summarySales: this.summarySales, photos };
  }

  static fromJSON(state: StoredState): HrvstBackend {
    if (state.version !== 1) throw new Error(`unknown HRVST data version ${String(state.version)}`);
    const store = new HrvstBackend();
    store.balances = new Map(Object.entries(state.balances));
    store.captures = new Map(state.captures.map((c) => [c.id, c]));
    for (const c of store.captures.values()) if (c.status !== "deleted") store.liveCaptures.set(c.owner, (store.liveCaptures.get(c.owner) ?? 0) + 1);
    store.packets = new Map(state.packets.map((p) => [p.id, p]));
    store.missions = new Map(state.missions.map((m) => [m.id, m]));
    store.recurrences = new Map((state.recurrences ?? []).map((r) => [r.id, r]));
    store.grants = state.grants;
    store.ledger = state.ledger;
    store.signals = state.signals;
    store.activity = state.activity ?? [];
    store.usage = UsageLedger.fromJSON(state.usage);
    store.cohortSales = state.cohortSales ?? [];
    store.summarySales = state.summarySales ?? [];
    store.photos = new Map((state.photos ?? []).map((p) => [p.captureId, { type: p.type, bytes: Buffer.from(p.data, "base64") }]));
    store.chainTip = state.chainTip;
    return store;
  }

  /**
   * Write the store to disk atomically (temp file, then rename). No-op without a data file. Photos are
   * kept as their own files next to it (`<file>.photos/<capture id>`), written once when added, so a
   * change to the board does not rewrite every picture. New photo files are written before the data
   * file that names them; files no longer named are removed after it.
   */
  save(file = this.file) {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    const dir = photoDir(file);
    const written = this.photoFilesWritten.get(file) ?? new Set<string>();
    this.photoFilesWritten.set(file, written);
    for (const [captureId, photo] of this.photos) {
      if (written.has(captureId)) continue;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = join(dir, captureId);
      const part = `${target}.${process.pid}.tmp`;
      writeDurable(part, photo.bytes);
      renameSync(part, target);
      written.add(captureId);
    }
    const { photos: _inline, ...state } = this.toJSON(false);
    const photoFiles = [...this.photos].map(([captureId, p]) => ({ captureId, type: p.type }));
    const tmp = `${file}.${process.pid}.tmp`;
    writeDurable(tmp, JSON.stringify({ ...state, photoFiles }));
    renameSync(tmp, file);
    syncDir(dirname(file));
    for (const captureId of [...written]) {
      if (this.photos.has(captureId)) continue;
      rmSync(join(dir, captureId), { force: true });
      written.delete(captureId);
    }
  }

  file?: string;
  /** Per data file, the photo files already on disk, so each is written only once. */
  private photoFilesWritten = new Map<string, Set<string>>();

  /** Load the photo files a saved data file names; a data file from before this keeps them inline. */
  static readPhotoFiles(file: string, state: StoredState): StoredState {
    if (!state.photoFiles?.length) return state;
    const dir = photoDir(file);
    const photos = state.photoFiles.map(({ captureId, type }) => {
      if (!/^cap_[0-9a-f-]{1,60}$/.test(captureId)) throw new Error(`HRVST data file names a bad photo id ${captureId}`);
      return { captureId, type, data: readFileSync(join(dir, captureId)).toString("base64") };
    });
    return { ...state, photos: [...(state.photos ?? []), ...photos] };
  }

  /** Mark the photos just loaded from `file` as already on disk there. */
  notePhotosOnDisk(file: string, state: StoredState) {
    this.photoFilesWritten.set(file, new Set((state.photoFiles ?? []).map((p) => p.captureId)));
  }

  private requireCapture(id: string): Capture {
    const capture = this.captures.get(id);
    if (!capture) throw new HrvstError("capture not found", 404);
    return capture;
  }

  private requirePacket(id: string): Packet {
    const packet = this.packets.get(id);
    if (!packet) throw new HrvstError("packet not found", 404);
    return packet;
  }

  private requireMission(id: string): Mission {
    const mission = this.missions.get(id);
    if (!mission) throw new HrvstError("mission not found", 404);
    return mission;
  }
}

/** Files written before the activity feed have no `activity`; they load with an empty one. */
export type StoredState = Omit<Board, "activity"> & {
  activity?: Activity[];
  usage?: UsageState;
  cohortSales?: Array<{ buyer: string; app: string; at: string }>;
  summarySales?: Array<{ buyer: string; category: Category; at: string; packets: string[] }>;
  /** Photo files by capture, base64. Files written before photos have none. */
  photos?: Array<{ captureId: string; type: PhotoRef["type"]; data: string }>;
  /** Photos kept as files beside the data file (`<file>.photos/<captureId>`). */
  photoFiles?: Array<{ captureId: string; type: PhotoRef["type"] }>;
  version: 1;
  chainTip: string | null;
};

/** Where a data file's photos live. */
/**
 * Write a file and flush it to the disk before it is renamed into place, so a power cut after the rename
 * cannot leave an empty or half-written data file where the last good one was.
 */
function writeDurable(path: string, data: string | Buffer) {
  const fd = openSync(path, "w", 0o600);
  try {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Make a rename in `dir` itself survive a power cut. Windows cannot open a folder for this; NTFS journals it. */
function syncDir(dir: string) {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function photoDir(file: string): string {
  return `${file}.photos`;
}

let backend: HrvstBackend | null = null;

/**
 * Open the store. With a data file it is loaded from disk and survives restarts; a new file starts empty
 * unless `seedDemo` is set. Without a data file the store lives in memory with the demo seed.
 */
/**
 * Remove what a save cut short left behind: temp files beside the data file, and photo files the data
 * file no longer names (a photo removed or erased just before a crash must not stay on disk).
 */
function tidyOnDisk(file: string, state: StoredState) {
  const dir = dirname(file);
  const prefix = `${basename(file)}.`;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(prefix) && /^\d+\.tmp$/.test(name.slice(prefix.length))) rmSync(join(dir, name), { force: true });
  }
  const photos = photoDir(file);
  if (!existsSync(photos)) return;
  const named = new Set((state.photoFiles ?? []).map((p) => p.captureId));
  for (const name of readdirSync(photos)) {
    if (!named.has(name)) rmSync(join(photos, name), { force: true });
  }
}

export function openBackend(file?: string, seedDemo = !file): HrvstBackend {
  if (file && existsSync(file)) {
    const state = JSON.parse(readFileSync(file, "utf8")) as StoredState;
    const store = HrvstBackend.fromJSON(HrvstBackend.readPhotoFiles(file, state));
    store.notePhotosOnDisk(file, state);
    tidyOnDisk(file, state);
    store.file = file;
    const chain = store.verifyChain();
    if (!chain.ok) console.warn(`HRVST proof chain does not hold (${chain.reason}${chain.brokenAt ? ` at ${chain.brokenAt}` : ""}); the data file may have been edited`);
    const money = store.verifyLedger();
    if (!money.ok) {
      const first = money.mismatches[0];
      console.warn(`HRVST credits do not add up (issued ${money.issued}, held ${money.held}${first ? `; ${first.account} has ${first.balance}, ledger says ${first.ledger}` : ""}); the data file may have been edited`);
    }
    return store;
  }
  const store = new HrvstBackend();
  if (seedDemo) seed(store);
  store.file = file;
  store.save();
  return store;
}

export function getBackend(): HrvstBackend {
  if (!backend) {
    const file = process.env.HRVST_DATA_FILE || undefined;
    backend = openBackend(file, file ? process.env.HRVST_SEED === "1" : true);
  }
  return backend;
}

export function seed(store: HrvstBackend) {
  store.credit("cid:field", 0, "open silo");
  store.credit("cid:auditor", 500, "opening balance");
  store.credit("cid:retail", 800, "opening balance");
  const fault = store.capture({
    owner: "cid:field",
    note: "Lifted sidewalk slab outside the municipal library. Trip edge about two centimetres. No people in frame.",
    placeLabel: "Library approach",
    placeClass: "street",
  });
  const refined = store.refine(fault.id);
  if (refined.packet) store.decide(refined.packet.id, "keep");
  store.postMission({
    buyer: "cid:auditor",
    title: "Accessible entrances on 4th",
    brief: "Document step-free public entrances. Blur faces and plates. Do not record residences.",
    rewardCredits: 120,
    placeClass: "public_building",
  });
  store.postMission({
    buyer: "cid:retail",
    title: "Empty shelf, aisle 6",
    brief: "Note missing oat milk facings. No customer faces.",
    rewardCredits: 60,
    placeClass: "retail",
  });
}
