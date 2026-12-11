import { createHash } from "node:crypto";
import { HrvstError, privacyFilter } from "./domain.ts";
import { validateEvent } from "./harvest-catalog.ts";
import { anomalies, appDashboard, dailyReport, loadDaily, rollupAll, type AppDashboardRow, type Anomaly, type DailyState } from "./harvest-daily.ts";

/**
 * Built-in usage collection for Infinitum user files.
 *
 * Every product sold by Infinitum collects into the signed-in person's user file. There is no
 * product-level opt-in and no off switch. The first event from a signed-in product creates the
 * collection record, so POST /v1/usage/events does not 403 for lack of a toggled consent.
 * Sold products are not refused: VEIL, VEIL VPN, the VEIL browser, AETHER, E(O)N and Infinitum
 * Defense are collected the same way as any other Infinitum product.
 *
 * What is kept is deliberately thin: an event name, the minute it happened, and a few small
 * properties with anything that looks like identity or location removed. No IP address, no
 * device or browser string, no precise time. Raw events are kept for 30 days. The person can
 * see their summary, export it, or erase it. Packaging a summary into a market packet is a
 * separate choice. Collection does not list a packet, sell one, or task a military system.
 */

export const USAGE_RETENTION_DAYS = 30;
export const USAGE_EVENTS_PER_PERSON = 5_000;
export const USAGE_BATCH = 100;
/** Accepted events one product (app id) may store per UTC day, across all people. Beyond it a batch keeps only what fits. */
export const USAGE_APP_DAILY_EVENTS = 500_000;
const QUOTA_APPS = 500;
/** Accepted events one person may send for one app in any one minute (a runaway loop in a product). */
export const USAGE_PERSON_EVENTS_PER_MINUTE = 600;
/** Person-and-app pairs tracked for the per-minute cap (memory only; the oldest is forgotten first). */
const PERSON_RATE_KEYS = 10_000;
/** A person's collection records (one per app); any app id is accepted, so this keeps the store bounded. */
export const USAGE_APPS_PER_PERSON = 100;
/** A summary needs at least this many events before it can become a packet. */
export const USAGE_MIN_EVENTS = 20;

const DAY = 24 * 60 * 60 * 1000;
const SESSION_GAP_MS = 30 * 60 * 1000;
const APP_ID = /^[a-z][a-z0-9-]{1,40}$/;
const EVENT_NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;
const PROP_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_PROPS = 8;
const MAX_PROP_TEXT = 80;

/**
 * Property keys made of any of these words are dropped: they would identify or locate a person.
 * This filter applies to collected events and to anything later packaged for sale. It is not a
 * product deny-list. Sold Infinitum products are collected.
 */
export const BLOCKED_WORDS = new Set([
  "email", "mail", "phone", "tel", "name", "address", "addr", "ip", "lat", "lng", "lon", "latitude", "longitude",
  "geo", "location", "loc", "gps", "device", "ua", "useragent", "agent", "token", "password", "pass", "card",
  "cid", "user", "userid", "uid", "id", "account", "session", "cookie", "fingerprint", "imei", "mac", "serial",
  // Words people often write joined up, and the rest of a postal address.
  "username", "firstname", "lastname", "fullname", "nickname", "login", "emailaddress", "phonenumber", "mobile",
  "ipaddr", "ipaddress", "street", "city", "zip", "zipcode", "postcode", "postal", "birthday", "dob", "passport",
  // Network, phone-line and national or bank identifiers.
  "ipv4", "ipv6", "imsi", "msisdn", "iccid", "idfa", "gaid", "ssn", "snils", "inn", "iban", "nationalid",
]);

/**
 * Whether a property key names identity or location. Keys are lower case; each word between underscores is
 * checked as a whole, with a number on the end allowed ("email2", "ip3"). Words people write joined up
 * ("firstname", "emailaddress") are in the list themselves, so "mailbox" or "passes" are not caught.
 */
export function blockedKey(key: string): boolean {
  return key.split("_").some((word) => {
    // The word itself, or one of the blocked words with only digits after it ("email2", "ipv42").
    for (let end = word.length; end > 0 && (end === word.length || /\d/.test(word[end]!)); end--) if (BLOCKED_WORDS.has(word.slice(0, end))) return true;
    return false;
  });
}

/**
 * Bring a person's events (in time order) down to the cap. The oldest events of whichever app holds the
 * most go first, one at a time, so one busy app cannot push a quieter app's events out of the person's
 * file (and below the minimum a summary needs). With a single app this is "drop the oldest".
 */
function trimToCap(events: UsageEvent[], cap: number): UsageEvent[] {
  const counts = new Map<string, number>();
  for (const e of events) counts.set(e.app, (counts.get(e.app) ?? 0) + 1);
  const drop = new Map<string, number>();
  for (let excess = events.length - cap; excess > 0; excess--) {
    let top = "";
    let most = -1;
    for (const [app, n] of counts) if (n > most) [top, most] = [app, n];
    counts.set(top, most - 1);
    drop.set(top, (drop.get(top) ?? 0) + 1);
  }
  return events.filter((e) => {
    const left = drop.get(e.app);
    if (!left) return true;
    drop.set(e.app, left - 1);
    return false;
  });
}

export interface UsageConsent {
  app: string;
  grantedAt: string;
  /** A second, separate yes: include this person in group reports buyers can purchase. */
  pooled?: boolean;
}

/** A group report never covers fewer people than this, so nobody stands out in it. */
export const COHORT_MIN_PEOPLE = 10;
/** Credits a buyer pays per person in a group report; 85% of it is shared among them. */
export const COHORT_PRICE_PER_PERSON = 10;
/**
 * A group's size as shown to buyers: rounded down to a multiple of 5. The price is worked out from this
 * too, so it cannot give the exact number away.
 */
export const cohortShownPeople = (n: number): number => Math.floor(n / 5) * 5;
/** What a group report on `n` pooled people costs. */
export const cohortPrice = (n: number): number => cohortShownPeople(n) * COHORT_PRICE_PER_PERSON;

/** What a buyer receives: figures about the group as a whole, never about one person. */
export interface CohortReport {
  app: string;
  days: number;
  from: string;
  to: string;
  /** Rounded down to a multiple of 5. */
  people: number;
  medianActiveDays: number;
  medianSessions: number;
  medianSessionMinutes: number;
  /**
   * Share of the group (0 to 1, one decimal) that used each action; only actions COHORT_MIN_PEOPLE or more used.
   * One decimal, not two: with the same exact head count behind every share, finer shares would give that
   * count away (10 of 12 people is 0.83, 10 of 13 is 0.77) even though `people` is rounded.
   */
  actions: Array<{ name: string; share: number }>;
}

export type UsageProps = Record<string, string | number | boolean>;

export interface UsageEvent {
  app: string;
  name: string;
  /** Rounded down to the minute. */
  at: string;
  props?: UsageProps;
}

export interface UsageSummary {
  app: string;
  from: string;
  to: string;
  days: number;
  events: number;
  activeDays: number;
  sessions: number;
  medianSessionMinutes: number;
  topActions: Array<{ name: string; count: number }>;
}

export interface UsageOverview {
  consents: UsageConsent[];
  apps: Array<{ app: string; events: number; firstAt: string | null; lastAt: string | null }>;
}

export interface UsageState {
  consents: Record<string, UsageConsent[]>;
  events: Record<string, UsageEvent[]>;
  /** Daily rollups per app (harvest-daily.ts): no person in them, kept past the raw-event retention. */
  daily?: DailyState;
  /** The latest client event ids and batch keys per person (at most USAGE_DEDUP_SAVED), so a retry after a restart is still dropped. */
  seen?: Record<string, string[]>;
}

/**
 * A well-formed product id. Collection has no deny-list: VEIL, VEIL VPN, defense products and
 * every other sold Infinitum product are accepted. Listing and selling stay separate.
 */
/** Same limit as USAGE_APPS_PER_PERSON, kept under its earlier name. */
export const USAGE_MAX_APPS = USAGE_APPS_PER_PERSON;

/** Quota headroom for an app today: `ok` below 80 percent, `warn` from 80, `full` at 100 (new events are refused past it). */
export type QuotaState = "ok" | "warn" | "full";
export const QUOTA_WARN_PERCENT = 80;
export function quotaState(percent: number): QuotaState {
  if (percent >= 100) return "full";
  return percent >= QUOTA_WARN_PERCENT ? "warn" : "ok";
}

export function checkApp(app: unknown): string {
  if (typeof app !== "string" || !APP_ID.test(app)) throw new HrvstError("app must be a lower-case app id such as cumulus-notes");
  return app;
}

function minute(ms: number): string {
  return new Date(Math.floor(ms / 60_000) * 60_000).toISOString();
}

/** Why a property was dropped by the privacy lint. */
export type PropDropReason =
  | "bad-key"
  | "identity-key"
  | "over-limit"
  | "not-scalar"
  | "number-too-precise"
  | "text-too-long"
  | "contains-digits"
  | "contains-private-data"
  | "empty"
  | "too-many";

export interface PropLint {
  kept: UsageProps;
  dropped: Array<{ key: string; reason: PropDropReason }>;
}

/**
 * Privacy lint for event properties. Keeps only small, harmless scalars and reports every drop with a reason,
 * so a client can see why a property never arrived. cleanProps uses the same rules and returns only `kept`.
 */
export function lintProps(raw: unknown): PropLint {
  const kept: UsageProps = {};
  const dropped: PropLint["dropped"] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kept, dropped };
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_PROPS) {
      dropped.push({ key, reason: "too-many" });
      continue;
    }
    if (!PROP_KEY.test(key)) {
      dropped.push({ key, reason: "bad-key" });
      continue;
    }
    if (blockedKey(key)) {
      dropped.push({ key, reason: "identity-key" });
      continue;
    }
    if (typeof value === "boolean") kept[key] = value;
    else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        dropped.push({ key, reason: "not-scalar" });
        continue;
      }
      // Same rule as text: 5+ digits could be a phone or an id; more than 2 decimals could be a coordinate.
      if (Math.abs(value) >= 10_000) {
        dropped.push({ key, reason: "over-limit" });
        continue;
      }
      if (Math.round(value * 100) !== value * 100) {
        dropped.push({ key, reason: "number-too-precise" });
        continue;
      }
      kept[key] = value;
    } else if (typeof value === "string") {
      if (value.length > MAX_PROP_TEXT) {
        dropped.push({ key, reason: "text-too-long" });
        continue;
      }
      if (/\d{5,}/.test(value)) {
        dropped.push({ key, reason: "contains-digits" });
        continue;
      }
      const { text, redactions } = privacyFilter(value);
      if (redactions.length) {
        dropped.push({ key, reason: "contains-private-data" });
        continue;
      }
      if (!text) {
        dropped.push({ key, reason: "empty" });
        continue;
      }
      kept[key] = text;
    } else {
      dropped.push({ key, reason: "not-scalar" });
      continue;
    }
    count++;
  }
  return { kept, dropped };
}

/** Keep only small, harmless properties. Returns undefined when nothing is left. */
export function cleanProps(raw: unknown): UsageProps | undefined {
  const { kept } = lintProps(raw);
  return Object.keys(kept).length ? kept : undefined;
}

/** Client event ids remembered per person to drop a retried batch's repeats (memory only). */
export const USAGE_DEDUP_WINDOW = 2_000;
/** How many of those ids per person are written to the data file (the most recent). */
export const USAGE_DEDUP_SAVED = 300;
const EVENT_ID = /^[A-Za-z0-9_-]{8,40}$/;

/** See UsageLedger.checkpoint. */
export interface UsageCheckpoint {
  app: string;
  algorithm: "sha256";
  events: number;
  latestAt: string | null;
  digest: string;
}

export interface RecordResult {
  accepted: number;
  dropped: number;
  /** Events already received under the same client event id (a retried batch). */
  duplicates?: number;
  /** The whole batch was a resend under a batch key already taken; nothing was stored. */
  duplicate?: true;
  /** Why catalogued events were refused, by reason (`missing_results`, `bad_platform`, `unknown_version`, ...). */
  rejected?: Record<string, number>;
}

export class UsageLedger {
  private consentsBy = new Map<string, Map<string, UsageConsent>>();
  private eventsBy = new Map<string, UsageEvent[]>();
  private seenBy = new Map<string, { ids: Set<string>; order: string[] }>();
  /** Ingest counters per app since the process started (memory only, no personal data). */
  private daily: DailyState = {};
  private ingestBy = new Map<string, { batches: number; accepted: number; dropped: number; duplicates: number; rejected: Record<string, number> }>();
  /** Accepted events per app for the current UTC day (memory only; reset when the day changes). */
  private quotaBy = new Map<string, { day: string; used: number }>();

  /** Accepted events per person and app in the current minute (memory only). */
  private rateBy = new Map<string, { start: number; used: number }>();

  private readonly appDailyLimit: number;

  constructor(appDailyLimit = USAGE_APP_DAILY_EVENTS) {
    this.appDailyLimit = appDailyLimit;
  }

  /** Today's accepted events per app against the daily quota (memory only, no person named). */
  quotaStatus(now = Date.now()): Array<{ app: string; day: string; used: number; limit: number; percent: number; state: QuotaState; perPersonPerMinute: number }> {
    const day = new Date(now).toISOString().slice(0, 10);
    return [...this.quotaBy]
      .filter(([, q]) => q.day === day)
      .map(([app, q]) => {
        const percent = this.appDailyLimit > 0 ? Math.min(100, Math.round((q.used / this.appDailyLimit) * 1000) / 10) : 100;
        return {
          app,
          day,
          used: q.used,
          limit: this.appDailyLimit,
          percent,
          state: quotaState(percent),
          perPersonPerMinute: USAGE_PERSON_EVENTS_PER_MINUTE,
        };
      })
      .sort((a, b) => a.app.localeCompare(b.app));
  }

  /** What ingestion has taken and refused per app since start: for monitoring a product's collector. */
  ingest(): Array<{ app: string; batches: number; accepted: number; dropped: number; duplicates: number; rejected: Record<string, number> }> {
    return [...this.ingestBy].map(([app, s]) => ({ app, ...s, rejected: { ...s.rejected } })).sort((a, b) => a.app.localeCompare(b.app));
  }

  /** Whether this client event id was already taken for the person; remembers it if not. */
  private seen(cid: string, app: string, eid: unknown, kind = ""): boolean {
    if (typeof eid !== "string" || !EVENT_ID.test(eid)) return false;
    const key = `${app}/${kind}${eid}`;
    const mine = this.seenBy.get(cid) ?? { ids: new Set<string>(), order: [] };
    this.seenBy.set(cid, mine);
    if (mine.ids.has(key)) return true;
    mine.ids.add(key);
    mine.order.push(key);
    if (mine.order.length > USAGE_DEDUP_WINDOW) mine.ids.delete(mine.order.shift()!);
    return false;
  }

  consents(cid: string): UsageConsent[] {
    return [...(this.consentsBy.get(cid)?.values() ?? [])];
  }

  hasConsent(cid: string, app: string): boolean {
    return this.consentsBy.get(cid)?.has(app) ?? false;
  }

  grant(cid: string, app: string, now = Date.now()): UsageConsent {
    checkApp(app);
    const mine = this.consentsBy.get(cid) ?? new Map<string, UsageConsent>();
    const existing = mine.get(app);
    if (existing) return existing;
    if (mine.size >= USAGE_APPS_PER_PERSON) throw new HrvstError(`usage is collected for at most ${USAGE_APPS_PER_PERSON} apps per person`, 409);
    const consent = { app, grantedAt: new Date(now).toISOString() };
    mine.set(app, consent);
    this.consentsBy.set(cid, mine);
    return consent;
  }

  /** Join or leave group reports for an app the person already shares from. */
  setPooled(cid: string, app: string, pooled: boolean): UsageConsent {
    checkApp(app);
    const consent = this.consentsBy.get(cid)?.get(app);
    if (!consent) throw new HrvstError(`no usage has been collected for ${app} yet`, 403);
    if (pooled) consent.pooled = true;
    else delete consent.pooled;
    return consent;
  }

  /** People pooled for `app` who used it in the window. */
  pooledPeople(app: string, days: number, now = Date.now()): string[] {
    const from = now - days * DAY;
    const out: string[] = [];
    for (const [cid, mine] of this.consentsBy) {
      if (!mine.get(app)?.pooled) continue;
      if (this.events(cid, app).some((e) => Date.parse(e.at) >= from)) out.push(cid);
    }
    return out.sort();
  }

  /** Apps with enough pooled people for a report right now; smaller groups are not mentioned at all. */
  cohortsAvailable(days = 14, now = Date.now()): Array<{ app: string; days: number; people: number; priceCredits: number }> {
    // One pass over everyone: counting app by app read every member's events once per app, and the web app
    // asks for this list on every load.
    const from = now - days * DAY;
    const counts = new Map<string, number>();
    for (const [cid, mine] of this.consentsBy) {
      const pooled = new Set<string>();
      for (const c of mine.values()) if (c.pooled) pooled.add(c.app);
      if (!pooled.size) continue;
      for (const e of this.eventsBy.get(cid) ?? []) {
        // Deleting from the set counts each person once per app.
        if (pooled.has(e.app) && Date.parse(e.at) >= from) {
          pooled.delete(e.app);
          counts.set(e.app, (counts.get(e.app) ?? 0) + 1);
          if (!pooled.size) break;
        }
      }
    }
    return [...counts.keys()].sort().flatMap((app) => {
      const n = counts.get(app)!;
      return n >= COHORT_MIN_PEOPLE ? [{ app, days, people: cohortShownPeople(n), priceCredits: cohortPrice(n) }] : [];
    });
  }

  /**
   * The group report: medians across pooled people, and for each action the share of people who used
   * it. Refused below COHORT_MIN_PEOPLE; actions fewer than that many people used are left out.
   */
  cohortReport(app: string, days = 14, now = Date.now()): { report: CohortReport; people: string[] } {
    checkApp(app);
    if (!Number.isInteger(days) || days < 1 || days > USAGE_RETENTION_DAYS) {
      throw new HrvstError(`days must be a whole number from 1 to ${USAGE_RETENTION_DAYS}`);
    }
    const people = this.pooledPeople(app, days, now);
    if (people.length < COHORT_MIN_PEOPLE) throw new HrvstError("not enough people have joined group reports for this app yet", 409);
    const summaries = people.map((cid) => this.summarise(cid, app, days, now));
    const median = (xs: number[]) => {
      const s = [...xs].sort((a, b) => a - b);
      const m = s.length >> 1;
      return s.length % 2 ? s[m]! : Math.round(((s[m - 1]! + s[m]!) / 2) * 10) / 10;
    };
    const users = new Map<string, number>();
    for (const cid of people) for (const name of new Set(this.events(cid, app).filter((e) => Date.parse(e.at) >= now - days * DAY).map((e) => e.name))) {
      users.set(name, (users.get(name) ?? 0) + 1);
    }
    return {
      people,
      report: {
        app,
        days,
        from: new Date(now - days * DAY).toISOString(),
        to: new Date(now).toISOString(),
        people: cohortShownPeople(people.length),
        medianActiveDays: median(summaries.map((s) => s.activeDays)),
        medianSessions: median(summaries.map((s) => s.sessions)),
        medianSessionMinutes: median(summaries.map((s) => s.medianSessionMinutes)),
        actions: [...users]
          .filter(([, n]) => n >= COHORT_MIN_PEOPLE)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 12)
          // Both counts rounded down to a multiple of 5, like `people`, and the share to one decimal, so
          // it cannot give away the exact group size (10 of 11 would read 0.91, 10 of 12 0.83, ...).
          .map(([name, n]) => ({ name, share: Math.round(((Math.floor(n / 5) * 5) / (Math.floor(people.length / 5) * 5)) * 10) / 10 })),
      },
    };
  }

  /** Turning sharing off deletes everything kept for that app. */
  revoke(cid: string, app: string): { eventsDeleted: number } {
    // The app's event ids and batch keys go too: nothing kept for that app is left behind.
    const seen = this.seenBy.get(cid);
    if (seen) {
      seen.order = seen.order.filter((k) => !k.startsWith(`${app}/`));
      seen.ids = new Set(seen.order);
      if (!seen.order.length) this.seenBy.delete(cid);
    }
    this.consentsBy.get(cid)?.delete(app);
    const events = this.eventsBy.get(cid) ?? [];
    const kept = events.filter((e) => e.app !== app);
    if (kept.length) this.eventsBy.set(cid, kept);
    else this.eventsBy.delete(cid);
    return { eventsDeleted: events.length - kept.length };
  }

  /**
   * Take a batch from a signed-in person's product. The collection record is created on the first
   * batch, so a product does not wait for a toggle. Events with a bad name are dropped. A time
   * more than 7 days old or more than 5 minutes ahead is replaced by now.
   */
  record(cid: string, app: string, batch: unknown, now = Date.now(), batchKey?: unknown): RecordResult {
    checkApp(app);
    // Checked before the record is made, so a refused batch leaves nothing behind.
    if (!Array.isArray(batch)) throw new HrvstError("events must be a list");
    if (batch.length > USAGE_BATCH) throw new HrvstError(`at most ${USAGE_BATCH} events per batch`);
    if (batchKey !== undefined && batchKey !== null && (typeof batchKey !== "string" || !EVENT_ID.test(batchKey))) {
      throw new HrvstError("a batch key (Idempotency-Key) must be 8 to 40 letters, digits, _ or -");
    }
    if (!this.hasConsent(cid, app)) this.grant(cid, app, now);
    // A whole batch resent under the same key (a retry after a lost reply) is stored once.
    if (typeof batchKey === "string" && this.seen(cid, app, batchKey, "batch:")) {
      return { accepted: 0, dropped: 0, duplicates: batch.length, duplicate: true };
    }
    const events = this.eventsBy.get(cid) ?? [];
    let accepted = 0;
    let duplicates = 0;
    let outOfOrder = false;
    const rejected: Record<string, number> = {};
    const day = new Date(now).toISOString().slice(0, 10);
    const quota = this.quotaBy.get(app)?.day === day ? this.quotaBy.get(app)! : { day, used: 0 };
    const rateKey = `${app}/${cid}`;
    const minuteStart = now - (now % 60_000);
    const rate = this.rateBy.get(rateKey)?.start === minuteStart ? this.rateBy.get(rateKey)! : { start: minuteStart, used: 0 };
    for (const raw of batch) {
      const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      if (typeof item.name !== "string" || !EVENT_NAME.test(item.name)) continue;
      // Like a property's text: five or more digits in a row (an order, account or phone number written
      // into the name, "order:123456789") could single a person out in a packaged packet, so it is dropped.
      if (/\d{5,}/.test(item.name)) continue;
      if (quota.used >= this.appDailyLimit) {
        rejected.app_quota = (rejected.app_quota ?? 0) + 1;
        continue;
      }
      if (rate.used >= USAGE_PERSON_EVENTS_PER_MINUTE) {
        rejected.person_rate = (rejected.person_rate ?? 0) + 1;
        continue;
      }
      // Catalogued events are checked against their schema; anything else takes the generic filter.
      const checked = validateEvent(item.name, item.props);
      if (checked && !checked.ok) {
        rejected[checked.reason] = (rejected[checked.reason] ?? 0) + 1;
        continue;
      }
      if (this.seen(cid, app, item.eid)) {
        duplicates++;
        continue;
      }
      const at = typeof item.at === "string" ? Date.parse(item.at) : Number.NaN;
      const when = Number.isFinite(at) && at >= now - 7 * DAY && at <= now + 5 * 60_000 ? at : now;
      const props = checked ? checked.props : cleanProps(item.props);
      const stamp = minute(when);
      if (events.length && stamp < events[events.length - 1]!.at) outOfOrder = true;
      events.push({ app, name: item.name, at: stamp, ...(props ? { props } : {}) });
      accepted++;
      quota.used++;
      rate.used++;
    }
    if (rate.used) {
      if (!this.rateBy.has(rateKey) && this.rateBy.size >= PERSON_RATE_KEYS) this.rateBy.delete(this.rateBy.keys().next().value!);
      this.rateBy.set(rateKey, rate);
    }
    if (accepted) {
      if (!this.quotaBy.has(app) && this.quotaBy.size >= QUOTA_APPS) this.quotaBy.delete([...this.quotaBy.keys()][0]!);
      this.quotaBy.set(app, quota);
    }
    // Keep events in time order: a batch sent late from an offline device carries older times, and
    // the overview's first and last times and the cap (which drops the oldest) rely on the order.
    if (outOfOrder) events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    const kept = events.length > USAGE_EVENTS_PER_PERSON ? trimToCap(events, USAGE_EVENTS_PER_PERSON) : events;
    if (kept.length) this.eventsBy.set(cid, kept);
    const stat = this.ingestBy.get(app) ?? { batches: 0, accepted: 0, dropped: 0, duplicates: 0, rejected: {} };
    stat.batches++;
    stat.accepted += accepted;
    stat.dropped += batch.length - accepted - duplicates;
    stat.duplicates += duplicates;
    for (const [k, n] of Object.entries(rejected)) stat.rejected[k] = (stat.rejected[k] ?? 0) + n;
    // App ids are free-form, so the counters are bounded like everything else kept in memory.
    if (this.ingestBy.has(app) || this.ingestBy.size < 500) this.ingestBy.set(app, stat);
    return {
      accepted,
      dropped: batch.length - accepted - duplicates,
      ...(duplicates ? { duplicates } : {}),
      ...(Object.keys(rejected).length ? { rejected } : {}),
    };
  }

  /** Every person's events for one app within the last `days` days (service analytics only). */
  peopleEvents(app: string, days: number, now = Date.now()): Array<[string, UsageEvent[]]> {
    const from = now - days * DAY;
    const out: Array<[string, UsageEvent[]]> = [];
    for (const [cid, events] of this.eventsBy) {
      const mine = events.filter((e) => e.app === app && Date.parse(e.at) >= from);
      if (mine.length) out.push([cid, mine]);
    }
    return out;
  }

  /** Apps with collected events, and how many people and events each has. */
  apps(): Array<{ app: string; people: number; events: number }> {
    const by = new Map<string, { people: number; events: number }>();
    for (const events of this.eventsBy.values()) {
      const counts = new Map<string, number>();
      for (const e of events) counts.set(e.app, (counts.get(e.app) ?? 0) + 1);
      for (const [app, n] of counts) {
        const a = by.get(app) ?? { people: 0, events: 0 };
        a.people++;
        a.events += n;
        by.set(app, a);
      }
    }
    return [...by].map(([app, a]) => ({ app, ...a })).sort((a, b) => a.app.localeCompare(b.app));
  }

  /** Bring the daily rollups up to date from the raw events. Returns how many stored days changed. */
  rollup(now = Date.now()): number {
    return rollupAll(this.daily, this.eventsBy, USAGE_RETENTION_DAYS, now);
  }

  /** One app's daily rollups over the last `days` days (up to the rollup keep period). */
  dailyReport(app: string, days: number, now = Date.now()) {
    return dailyReport(this.daily, app, days, now);
  }

  /** One row per app over the last `days` days against the days before (the usage dashboard). Rollups only. */
  dashboard(days: number, now = Date.now()): AppDashboardRow[] {
    this.rollup(now);
    return appDashboard(this.daily, days, now);
  }

  /** Days that break the recent baseline for one app (spikes, drops and event-name spikes). Reads rollups only. */
  anomalies(app: string, days: number, now = Date.now()): Anomaly[] {
    this.rollup(now);
    return anomalies(this.daily, app, days, now);
  }

  /** Forget events older than the retention period. Returns how many went. */
  prune(now = Date.now()): number {
    const cutoff = now - USAGE_RETENTION_DAYS * DAY;
    let removed = 0;
    for (const [cid, events] of this.eventsBy) {
      const kept = events.filter((e) => Date.parse(e.at) >= cutoff);
      removed += events.length - kept.length;
      if (kept.length) this.eventsBy.set(cid, kept);
      else this.eventsBy.delete(cid);
    }
    return removed;
  }

  events(cid: string, app?: string): UsageEvent[] {
    return (this.eventsBy.get(cid) ?? []).filter((e) => !app || e.app === app);
  }

  overview(cid: string): UsageOverview {
    const byApp = new Map<string, UsageEvent[]>();
    // Appended in place: copying the list for every event made a person's overview quadratic in their events.
    for (const e of this.events(cid)) {
      const list = byApp.get(e.app);
      if (list) list.push(e);
      else byApp.set(e.app, [e]);
    }
    for (const c of this.consents(cid)) if (!byApp.has(c.app)) byApp.set(c.app, []);
    return {
      consents: this.consents(cid),
      apps: [...byApp].map(([app, events]) => ({
        app,
        events: events.length,
        // Events may arrive stamped earlier than ones already kept, so not insertion order.
        firstAt: events.reduce<string | null>((min, e) => (min === null || e.at < min ? e.at : min), null),
        lastAt: events.reduce<string | null>((max, e) => (max === null || e.at > max ? e.at : max), null),
      })),
    };
  }

  /**
   * A checkpoint over a person's events for one app: a SHA-256 digest of the canonical event list
   * (time, name, props with sorted keys; lines sorted), the count and the latest time. A product
   * compares it before and after a retry to confirm the retry landed once. Resending a batch leaves it
   * unchanged; a new event changes it.
   */
  checkpoint(cid: string, app: string): UsageCheckpoint {
    checkApp(app);
    const mine = this.events(cid, app);
    const lines = mine
      .map((e) => JSON.stringify([e.at, e.name, e.props ? Object.fromEntries(Object.entries(e.props).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null]))
      .sort();
    const hash = createHash("sha256");
    hash.update(`hrvst-usage-checkpoint/v1
${app}
${lines.length}
`);
    for (const line of lines) hash.update(`${line}
`);
    let latest = -Infinity;
    for (const e of mine) latest = Math.max(latest, Date.parse(e.at));
    return { app, algorithm: "sha256", events: lines.length, latestAt: Number.isFinite(latest) ? new Date(latest).toISOString() : null, digest: hash.digest("hex") };
  }

  /**
   * The summary: over the last `days` days, how many days the app was used, how many sessions (a gap of
   * 30 minutes starts a new one), the median session length, and the most frequent actions.
   */
  summarise(cid: string, app: string, days = 14, now = Date.now()): UsageSummary {
    checkApp(app);
    if (!Number.isInteger(days) || days < 1 || days > USAGE_RETENTION_DAYS) {
      throw new HrvstError(`days must be a whole number from 1 to ${USAGE_RETENTION_DAYS}`);
    }
    const from = now - days * DAY;
    const times = this.events(cid, app)
      .filter((e) => Date.parse(e.at) >= from)
      .map((e) => ({ name: e.name, t: Date.parse(e.at) }))
      .sort((a, b) => a.t - b.t);
    const counts = new Map<string, number>();
    for (const { name } of times) counts.set(name, (counts.get(name) ?? 0) + 1);
    const lengths: number[] = [];
    let start = -1;
    let last = -1;
    for (const { t } of times) {
      if (start < 0 || t - last > SESSION_GAP_MS) {
        if (start >= 0) lengths.push(last - start);
        start = t;
      }
      last = t;
    }
    if (start >= 0) lengths.push(last - start);
    const minutes = lengths.map((ms) => Math.max(1, Math.round(ms / 60_000))).sort((a, b) => a - b);
    const mid = minutes.length >> 1;
    const median = !minutes.length ? 0 : minutes.length % 2 ? minutes[mid]! : Math.round((minutes[mid - 1]! + minutes[mid]!) / 2);
    return {
      app,
      from: new Date(from).toISOString(),
      to: new Date(now).toISOString(),
      days,
      events: times.length,
      activeDays: new Set(times.map(({ t }) => new Date(t).toISOString().slice(0, 10))).size,
      sessions: lengths.length,
      medianSessionMinutes: median,
      topActions: [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([name, count]) => ({ name, count })),
    };
  }

  /**
   * A person's own data for one app, for them to download: the consent for that app and every event
   * kept for it. Other apps are not included, so a person can take one product's data on its own.
   */
  exportApp(cid: string, app: string, now = Date.now()): { app: string; exportedAt: string; consent: UsageConsent | null; events: UsageEvent[] } {
    checkApp(app);
    return {
      app,
      exportedAt: new Date(now).toISOString(),
      consent: this.consents(cid).find((c) => c.app === app) ?? null,
      events: this.events(cid, app),
    };
  }

  /** Erase a person's consents and events. */
  erase(cid: string): { consents: number; events: number } {
    const consents = this.consents(cid).length;
    const events = this.events(cid).length;
    this.consentsBy.delete(cid);
    this.eventsBy.delete(cid);
    this.seenBy.delete(cid);
    return { consents, events };
  }

  toJSON(): UsageState {
    return {
      consents: Object.fromEntries([...this.consentsBy].map(([cid, m]) => [cid, [...m.values()]])),
      events: Object.fromEntries(this.eventsBy),
      ...(Object.keys(this.daily).length ? { daily: this.daily } : {}),
      ...(this.seenBy.size ? { seen: Object.fromEntries([...this.seenBy].map(([cid, m]) => [cid, m.order.slice(-USAGE_DEDUP_SAVED)])) } : {}),
    };
  }

  /**
   * Load what toJSON wrote. Anything that is not the shape it writes (a hand-edited or damaged data file)
   * is left out instead of loaded, so one bad entry cannot make that person's usage requests fail later.
   */
  static fromJSON(state: UsageState | undefined): UsageLedger {
    const ledger = new UsageLedger();
    ledger.daily = loadDaily(state?.daily);
    const entries = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v as Record<string, unknown>) : []);
    for (const [cid, list] of entries(state?.consents)) {
      if (!Array.isArray(list)) continue;
      const mine = new Map<string, UsageConsent>();
      for (const c of list as Array<Partial<UsageConsent> | null>) {
        if (!c || typeof c.app !== "string" || !APP_ID.test(c.app) || typeof c.grantedAt !== "string") continue;
        mine.set(c.app, { app: c.app, grantedAt: c.grantedAt, ...(c.pooled === true ? { pooled: true } : {}) });
      }
      if (mine.size) ledger.consentsBy.set(cid, mine);
    }
    for (const [cid, list] of entries(state?.events)) {
      if (!Array.isArray(list)) continue;
      const kept: UsageEvent[] = [];
      for (const e of list as Array<Partial<UsageEvent> | null>) {
        if (!e || typeof e.app !== "string" || !APP_ID.test(e.app) || typeof e.name !== "string" || !EVENT_NAME.test(e.name)) continue;
        if (typeof e.at !== "string" || !Number.isFinite(Date.parse(e.at))) continue;
        // Catalogued events are reloaded through their schema (the generic filter would drop, say, results >= 10000).
        const checked = validateEvent(e.name, e.props);
        if (checked && !checked.ok) continue;
        const props = checked ? checked.props : cleanProps(e.props);
        kept.push({ app: e.app, name: e.name, at: e.at, ...(props ? { props } : {}) });
      }
      if (kept.length) ledger.eventsBy.set(cid, kept.slice(-USAGE_EVENTS_PER_PERSON));
    }
    // Only for people who still have a usage record: an erased person's ids are not brought back.
    for (const [cid, list] of entries(state?.seen)) {
      if (!Array.isArray(list) || !(ledger.consentsBy.has(cid) || ledger.eventsBy.has(cid))) continue;
      const order = (list as unknown[]).filter((k): k is string => typeof k === "string" && /^[a-z0-9][a-z0-9_.:-]{0,63}\/(batch:)?[A-Za-z0-9_-]{8,40}$/.test(k)).slice(-USAGE_DEDUP_SAVED);
      if (order.length) ledger.seenBy.set(cid, { ids: new Set(order), order });
    }
    return ledger;
  }
}

/** The packet text for a usage summary: plain sentences a buyer can read, no names, no times of day. */
export function describeUsage(s: UsageSummary): string {
  const actions = s.topActions.map((a) => `${a.name} ${a.count}`).join(", ");
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return (
    `App usage for ${s.app} over ${s.days} days: active on ${s.activeDays} of them, ${plural(s.sessions, "session")}, ` +
    `median session ${s.medianSessionMinutes} min, ${s.events} actions in all. Most frequent: ${actions || "none"}.`
  );
}

/** One event's result in a dry run: what `record` would do with it, and why. */
export interface EventCheck {
  index: number;
  name: string;
  ok: boolean;
  reason?: string;
  props?: UsageProps;
  dropped?: PropLint["dropped"];
}

export interface BatchCheck {
  app: string;
  total: number;
  wouldAccept: number;
  wouldReject: Record<string, number>;
  events: EventCheck[];
  /** What a dry run cannot know: daily quota and duplicate ids depend on what is already stored. */
  notes: string[];
}

/**
 * Dry run of a batch for a product team: the same name, schema and privacy rules as `record`, but nothing is
 * stored, no quota is used and no event id is remembered. Each event says whether it would be kept, and the
 * reason it would be dropped or which properties the privacy lint would remove.
 */
export function checkBatch(app: unknown, batch: unknown): BatchCheck {
  const appId = checkApp(app);
  if (!Array.isArray(batch)) throw new HrvstError("events must be a list");
  if (batch.length > USAGE_BATCH) throw new HrvstError(`at most ${USAGE_BATCH} events per batch`);
  const events: EventCheck[] = [];
  const wouldReject: Record<string, number> = {};
  let wouldAccept = 0;
  const refuse = (index: number, name: string, reason: string) => {
    wouldReject[reason] = (wouldReject[reason] ?? 0) + 1;
    events.push({ index, name, ok: false, reason });
  };
  batch.forEach((raw, index) => {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name : "";
    if (!EVENT_NAME.test(name)) return refuse(index, name, "bad_name");
    const checked = validateEvent(name, item.props);
    if (checked && !checked.ok) return refuse(index, name, checked.reason);
    const lint = checked ? undefined : lintProps(item.props);
    const props = checked ? checked.props : lint!.kept;
    wouldAccept++;
    events.push({
      index,
      name,
      ok: true,
      ...(props && Object.keys(props).length ? { props } : {}),
      ...(lint && lint.dropped.length ? { dropped: lint.dropped } : {}),
    });
  });
  return {
    app: appId,
    total: batch.length,
    wouldAccept,
    wouldReject,
    events,
    notes: ["Daily app quota and duplicate event ids are checked only when the batch is sent."],
  };
}
