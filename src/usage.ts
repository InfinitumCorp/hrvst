import { createHash } from "node:crypto";
import { HrvstError, privacyFilter } from "./domain.ts";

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
/** A summary needs at least this many events before it can become a packet. */
export const USAGE_MIN_EVENTS = 20;

const DAY = 24 * 60 * 60 * 1000;
const SESSION_GAP_MS = 30 * 60 * 1000;
const APP_ID = /^[a-z][a-z0-9-]{1,40}$/;
const EVENT_NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;
const PROP_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_PROPS = 8;
const MAX_PROP_TEXT = 80;
/** An idempotency key a product picks for an event or a batch, so a retry is never stored twice. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
/** Keys remembered per person; the oldest are forgotten first (they also go with the retention period). */
export const USAGE_KEYS_PER_PERSON = USAGE_EVENTS_PER_PERSON * 2;

/**
 * Property keys made of any of these words are dropped: they would identify or locate a person.
 * This filter applies to collected events and to anything later packaged for sale. It is not a
 * product deny-list. Sold Infinitum products are collected.
 */
const BLOCKED_WORDS = new Set([
  "email", "mail", "phone", "tel", "name", "address", "addr", "ip", "lat", "lng", "lon", "latitude", "longitude",
  "geo", "location", "loc", "gps", "device", "ua", "useragent", "agent", "token", "password", "pass", "card",
  "cid", "user", "userid", "uid", "id", "account", "session", "cookie", "fingerprint", "imei", "mac", "serial",
]);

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
  /** Share of the group (0 to 1, two decimals) that used each action; only actions COHORT_MIN_PEOPLE or more used. */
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
  /** Idempotency keys already taken, per person: "<app>|e:<key>" or "<app>|b:<key>" to the time it was seen (ms). */
  keys?: Record<string, Record<string, number>>;
}

/** What a batch did: replays (a known batch key, or a known event key) are counted, never stored. */
export interface UsageRecordResult {
  accepted: number;
  dropped: number;
  /** Events skipped because their key was already taken. Present only when there were some. */
  duplicates?: number;
  /** True when the whole batch was a replay of a batch key already taken. */
  duplicate?: true;
}

/**
 * A checkpoint over a person's events for one app: a SHA-256 digest of the canonical event list
 * (sorted by time, then name, then properties; property keys sorted), the count and the latest time.
 * Replaying a batch leaves it unchanged; a new event changes it.
 */
export interface UsageCheckpoint {
  app: string;
  algorithm: "sha256";
  events: number;
  latestAt: string | null;
  digest: string;
}

/** A product's idempotency key, or a 400 when it is not a short plain token. */
export function checkIdempotencyKey(key: unknown): string {
  if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) {
    throw new HrvstError("an idempotency key must be 1 to 128 letters, digits, _ . : or -, starting with a letter or digit");
  }
  return key;
}

/**
 * A well-formed product id. Collection has no deny-list: VEIL, VEIL VPN, defense products and
 * every other sold Infinitum product are accepted. Listing and selling stay separate.
 */
export function checkApp(app: unknown): string {
  if (typeof app !== "string" || !APP_ID.test(app)) throw new HrvstError("app must be a lower-case app id such as cumulus-notes");
  return app;
}

function minute(ms: number): string {
  return new Date(Math.floor(ms / 60_000) * 60_000).toISOString();
}

/** Keep only small, harmless properties. Returns undefined when nothing is left. */
export function cleanProps(raw: unknown): UsageProps | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: UsageProps = {};
  let kept = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (kept >= MAX_PROPS) break;
    if (!PROP_KEY.test(key)) continue;
    if (key.split("_").some((word) => BLOCKED_WORDS.has(word))) continue;
    if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = Math.round(value * 1000) / 1000;
    else if (typeof value === "string") {
      if (value.length > MAX_PROP_TEXT || /\d{5,}/.test(value)) continue;
      const { text, redactions } = privacyFilter(value);
      if (redactions.length || !text) continue;
      out[key] = text;
    } else continue;
    kept++;
  }
  return kept ? out : undefined;
}

export class UsageLedger {
  private consentsBy = new Map<string, Map<string, UsageConsent>>();
  private eventsBy = new Map<string, UsageEvent[]>();
  private keysBy = new Map<string, Map<string, number>>();

  private keyTaken(cid: string, slot: string): boolean {
    return this.keysBy.get(cid)?.has(slot) ?? false;
  }

  private takeKey(cid: string, slot: string, now: number) {
    const mine = this.keysBy.get(cid) ?? new Map<string, number>();
    mine.set(slot, now);
    while (mine.size > USAGE_KEYS_PER_PERSON) mine.delete(mine.keys().next().value!);
    this.keysBy.set(cid, mine);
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
    const apps = new Set<string>();
    for (const mine of this.consentsBy.values()) for (const c of mine.values()) if (c.pooled) apps.add(c.app);
    return [...apps].sort().flatMap((app) => {
      const n = this.pooledPeople(app, days, now).length;
      return n >= COHORT_MIN_PEOPLE ? [{ app, days, people: Math.floor(n / 5) * 5, priceCredits: n * COHORT_PRICE_PER_PERSON }] : [];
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
        people: Math.floor(people.length / 5) * 5,
        medianActiveDays: median(summaries.map((s) => s.activeDays)),
        medianSessions: median(summaries.map((s) => s.sessions)),
        medianSessionMinutes: median(summaries.map((s) => s.medianSessionMinutes)),
        actions: [...users]
          .filter(([, n]) => n >= COHORT_MIN_PEOPLE)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 12)
          .map(([name, n]) => ({ name, share: Math.round((n / people.length) * 100) / 100 })),
      },
    };
  }

  /** Turning sharing off deletes everything kept for that app. */
  revoke(cid: string, app: string): { eventsDeleted: number } {
    this.consentsBy.get(cid)?.delete(app);
    const keys = this.keysBy.get(cid);
    if (keys) {
      for (const slot of [...keys.keys()]) if (slot.startsWith(`${app}|`)) keys.delete(slot);
      if (!keys.size) this.keysBy.delete(cid);
    }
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
   *
   * Retries are safe. A batch may carry a `batchKey`: sending the same key again for the same app
   * stores nothing and answers `{ accepted: 0, duplicate: true }`. Each event may carry its own `key`:
   * an event whose key was already taken (in this batch or an earlier one) is counted in
   * `duplicates` and not stored. Keys are remembered for the retention period.
   */
  record(cid: string, app: string, batch: unknown, now = Date.now(), batchKey?: unknown): UsageRecordResult {
    checkApp(app);
    if (!Array.isArray(batch)) throw new HrvstError("events must be a list");
    if (batch.length > USAGE_BATCH) throw new HrvstError(`at most ${USAGE_BATCH} events per batch`);
    const batchSlot = batchKey === undefined || batchKey === null ? undefined : `${app}|b:${checkIdempotencyKey(batchKey)}`;
    if (!this.hasConsent(cid, app)) this.grant(cid, app, now);
    if (batchSlot && this.keyTaken(cid, batchSlot)) return { accepted: 0, dropped: 0, duplicate: true };
    const events = this.eventsBy.get(cid) ?? [];
    let accepted = 0;
    let duplicates = 0;
    for (const raw of batch) {
      const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      if (typeof item.name !== "string" || !EVENT_NAME.test(item.name)) continue;
      let eventSlot: string | undefined;
      if (item.key !== undefined && item.key !== null) {
        if (typeof item.key !== "string" || !IDEMPOTENCY_KEY.test(item.key)) continue;
        eventSlot = `${app}|e:${item.key}`;
        if (this.keyTaken(cid, eventSlot)) {
          duplicates++;
          continue;
        }
        this.takeKey(cid, eventSlot, now);
      }
      const at = typeof item.at === "string" ? Date.parse(item.at) : Number.NaN;
      const when = Number.isFinite(at) && at >= now - 7 * DAY && at <= now + 5 * 60_000 ? at : now;
      const props = cleanProps(item.props);
      events.push({ app, name: item.name, at: minute(when), ...(props ? { props } : {}) });
      accepted++;
    }
    if (batchSlot) this.takeKey(cid, batchSlot, now);
    if (events.length > USAGE_EVENTS_PER_PERSON) events.splice(0, events.length - USAGE_EVENTS_PER_PERSON);
    if (events.length) this.eventsBy.set(cid, events);
    return { accepted, dropped: batch.length - accepted - duplicates, ...(duplicates ? { duplicates } : {}) };
  }

  /** The SHA-256 checkpoint over this person's events for `app` (see UsageCheckpoint). */
  checkpoint(cid: string, app: string): UsageCheckpoint {
    checkApp(app);
    const lines = this.events(cid, app)
      .map((e) => {
        const props = e.props ? Object.fromEntries(Object.entries(e.props).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null;
        return JSON.stringify([e.at, e.name, props]);
      })
      .sort();
    const hash = createHash("sha256");
    hash.update(`hrvst-usage-checkpoint/v1\n${app}\n${lines.length}\n`);
    for (const line of lines) hash.update(`${line}\n`);
    let latest = -Infinity;
    for (const e of this.events(cid, app)) latest = Math.max(latest, Date.parse(e.at));
    return {
      app,
      algorithm: "sha256",
      events: lines.length,
      latestAt: Number.isFinite(latest) ? new Date(latest).toISOString() : null,
      digest: hash.digest("hex"),
    };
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
    for (const [cid, keys] of this.keysBy) {
      for (const [slot, at] of keys) if (at < cutoff) keys.delete(slot);
      if (!keys.size) this.keysBy.delete(cid);
    }
    return removed;
  }

  events(cid: string, app?: string): UsageEvent[] {
    return (this.eventsBy.get(cid) ?? []).filter((e) => !app || e.app === app);
  }

  overview(cid: string): UsageOverview {
    const byApp = new Map<string, UsageEvent[]>();
    for (const e of this.events(cid)) byApp.set(e.app, [...(byApp.get(e.app) ?? []), e]);
    for (const c of this.consents(cid)) if (!byApp.has(c.app)) byApp.set(c.app, []);
    return {
      consents: this.consents(cid),
      apps: [...byApp].map(([app, events]) => ({
        app,
        events: events.length,
        firstAt: events[0]?.at ?? null,
        lastAt: events.at(-1)?.at ?? null,
      })),
    };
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

  /** Erase a person's consents and events. */
  erase(cid: string): { consents: number; events: number } {
    const consents = this.consents(cid).length;
    const events = this.events(cid).length;
    this.consentsBy.delete(cid);
    this.eventsBy.delete(cid);
    this.keysBy.delete(cid);
    return { consents, events };
  }

  toJSON(): UsageState {
    return {
      consents: Object.fromEntries([...this.consentsBy].map(([cid, m]) => [cid, [...m.values()]])),
      events: Object.fromEntries(this.eventsBy),
      keys: Object.fromEntries([...this.keysBy].map(([cid, m]) => [cid, Object.fromEntries(m)])),
    };
  }

  static fromJSON(state: UsageState | undefined): UsageLedger {
    const ledger = new UsageLedger();
    for (const [cid, list] of Object.entries(state?.consents ?? {})) {
      ledger.consentsBy.set(cid, new Map(list.map((c) => [c.app, c])));
    }
    for (const [cid, list] of Object.entries(state?.events ?? {})) ledger.eventsBy.set(cid, list);
    for (const [cid, keys] of Object.entries(state?.keys ?? {})) ledger.keysBy.set(cid, new Map(Object.entries(keys)));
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
