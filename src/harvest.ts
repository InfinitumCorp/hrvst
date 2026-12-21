import { createHash } from "node:crypto";
import { HrvstError } from "./domain.ts";
import type { UsageEvent } from "./usage.ts";

/**
 * HRVST harvest analytics: sessions, journeys, funnels, retention, paths, feature adoption, experiments,
 * errors, performance, search, navigation, attribution and device/app-version breakdowns, computed from
 * the events in people's user files.
 *
 * A person's own view (journeys) covers only their events. Aggregate reports are for an Infinitum service
 * and never list a person: every row describes at least `minPeople` people, and smaller rows are left out.
 */

const DAY = 24 * 60 * 60 * 1000;
export const SESSION_GAP_MS = 30 * 60 * 1000;

export interface Session {
  start: string;
  end: string;
  minutes: number;
  events: number;
  /** Event names in order (screen.view shows as `screen:<route>`). */
  steps: string[];
}

// Reports read each event's time many times (sorting, sessions, windows); parse it once per event object.
const parsed = new WeakMap<UsageEvent, number>();
const t = (e: UsageEvent): number => {
  let ms = parsed.get(e);
  if (ms === undefined) parsed.set(e, (ms = Date.parse(e.at)));
  return ms;
};
// Lists usually arrive in time order already: then the list itself is used (callers never change it).
const sorted = (events: UsageEvent[]): readonly UsageEvent[] => {
  for (let i = 1; i < events.length; i++) if (t(events[i - 1]!) > t(events[i]!)) return [...events].sort((a, b) => t(a) - t(b));
  return events;
};

/** The step a journey shows for an event: screens by route, everything else by name. */
export function stepOf(e: UsageEvent): string {
  if (e.name.startsWith("screen.view") && typeof e.props?.route === "string") return `screen:${e.props.route}`;
  return e.name;
}

/** Split one person's events into sessions: a gap of 30 minutes starts a new one. */
export function sessionize(events: UsageEvent[]): UsageEvent[][] {
  const out: UsageEvent[][] = [];
  let cur: UsageEvent[] = [];
  let last = -Infinity;
  for (const e of sorted(events)) {
    if (cur.length && t(e) - last > SESSION_GAP_MS) {
      out.push(cur);
      cur = [];
    }
    cur.push(e);
    last = t(e);
  }
  if (cur.length) out.push(cur);
  return out;
}

export function describeSessions(events: UsageEvent[]): Session[] {
  return sessionize(events).map((s) => ({
    start: s[0]!.at,
    end: s[s.length - 1]!.at,
    minutes: Math.max(1, Math.round((t(s[s.length - 1]!) - t(s[0]!)) / 60_000)),
    events: s.length,
    steps: s.map(stepOf).slice(0, 200),
  }));
}

/**
 * A funnel step: an event name, optionally with one property that must match, e.g.
 * `screen.view[route=/market]` or `feature.use[feature=export]`.
 */
export interface FunnelStep { name: string; key?: string; value?: string }

export function parseSteps(raw: string | null): FunnelStep[] {
  const parts = String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 10) throw new HrvstError("steps must list 2 to 10 events, comma separated");
  return parts.map((p) => {
    const m = /^([a-z][a-z0-9_.:-]{0,63})(?:\[([a-z][a-z0-9_]{0,31})=([^\]]{1,64})\])?$/.exec(p);
    if (!m) throw new HrvstError(`bad funnel step: ${p.slice(0, 80)}`);
    return { name: m[1]!, ...(m[2] ? { key: m[2], value: m[3]! } : {}) };
  });
}

const matches = (e: UsageEvent, s: FunnelStep) => e.name === s.name && (!s.key || String(e.props?.[s.key]) === s.value);

/** How far one person got: the number of steps reached in order, within `withinMs` of the first step. */
export function funnelDepth(events: UsageEvent[], steps: FunnelStep[], withinMs: number): number {
  let best = 0;
  const list = sorted(events);
  for (let i = 0; i < list.length && best < steps.length; i++) {
    if (!matches(list[i]!, steps[0]!)) continue;
    const start = t(list[i]!);
    let depth = 1;
    for (let j = i + 1; j < list.length && depth < steps.length; j++) {
      if (t(list[j]!) - start > withinMs) break;
      if (matches(list[j]!, steps[depth]!)) depth++;
    }
    best = Math.max(best, depth);
  }
  return best;
}

export interface Aggregates {
  minPeople: number;
}

/** Round a share to two decimals. */
const share = (n: number, of: number) => (of ? Math.round((n / of) * 100) / 100 : 0);

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[i]! * 100) / 100;
}

const median = (values: number[]) => percentile(values, 50);

type People = Array<[string, UsageEvent[]]>;

/** Count distinct people per key and drop keys with fewer than `min` of them. */
function peopleBy(people: People, keyOf: (e: UsageEvent) => string | null, min: number): Array<{ key: string; people: number; events: number }> {
  const who = new Map<string, Set<string>>();
  const count = new Map<string, number>();
  for (const [cid, events] of people) {
    for (const e of events) {
      const k = keyOf(e);
      if (k === null) continue;
      (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
      count.set(k, (count.get(k) ?? 0) + 1);
    }
  }
  return [...who]
    .filter(([, s]) => s.size >= min)
    .map(([key, s]) => ({ key, people: s.size, events: count.get(key)! }))
    .sort((a, b) => b.people - a.people || b.events - a.events || a.key.localeCompare(b.key));
}

/** The latest value of a property per person, counted across people. */
function latestBy(people: People, name: string, prop: string, min: number): Array<{ value: string; people: number }> {
  const counts = new Map<string, number>();
  for (const [, events] of people) {
    let latest: UsageEvent | undefined;
    for (const e of events) if (e.name === name && e.props?.[prop] !== undefined && (!latest || t(e) >= t(latest))) latest = e;
    if (latest) {
      const v = String(latest.props![prop]);
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
  }
  return [...counts].filter(([, n]) => n >= min).map(([value, n]) => ({ value, people: n })).sort((a, b) => b.people - a.people || a.value.localeCompare(b.value));
}

export function funnel(people: People, steps: FunnelStep[], withinMs: number, min: number) {
  const reached = steps.map(() => 0);
  for (const [, events] of people) {
    const d = funnelDepth(events, steps, withinMs);
    for (let i = 0; i < d; i++) reached[i]!++;
  }
  const entered = reached[0]!;
  if (entered < min) return { steps: [], entered: 0, suppressed: true };
  return {
    entered,
    suppressed: false,
    steps: steps.map((s, i) => {
      const n = reached[i]! >= min ? reached[i]! : 0;
      return { step: s.key ? `${s.name}[${s.key}=${s.value}]` : s.name, people: n, conversion: share(n, entered), fromPrevious: i ? share(n, reached[i - 1]!) : 1 };
    }),
  };
}

/** Smallest value of an iterable without spreading it into call arguments. */
function minOf(values: Iterable<number>, start = Infinity): number {
  let m = start;
  for (const v of values) if (v < m) m = v;
  return m;
}

/** Day-N retention by first-seen day: of the people first seen on a day, the share seen again N days later. */
export function retention(people: People, now: number, days: number, offsets: number[], min: number) {
  const dayOf = (ms: number) => Math.floor(ms / DAY);
  const cohorts = new Map<number, Array<Set<number>>>();
  for (const [, events] of people) {
    if (!events.length) continue;
    const active = new Set(events.map((e) => dayOf(t(e))));
    const first = minOf(active);
    (cohorts.get(first) ?? cohorts.set(first, []).get(first)!).push(active);
  }
  const today = dayOf(now);
  return [...cohorts]
    .filter(([, members]) => members.length >= min)
    .sort((a, b) => a[0] - b[0])
    .map(([day, members]) => ({
      cohort: new Date(day * DAY).toISOString().slice(0, 10),
      people: members.length,
      returned: offsets
        .filter((n) => day + n <= today && n < days)
        .map((n) => {
          const back = members.filter((a) => a.has(day + n)).length;
          return { day: n, share: back >= min || back === 0 ? share(back, members.length) : null };
        }),
    }));
}

/** Most common step-to-step moves within sessions, and the most common 3-step paths. */
export function paths(people: People, min: number, start?: string) {
  const moves = new Map<string, Set<string>>();
  const triples = new Map<string, Set<string>>();
  for (const [cid, events] of people) {
    for (const s of sessionize(events)) {
      const steps = s.map(stepOf).filter((x, i, a) => i === 0 || x !== a[i - 1]);
      for (let i = 0; i + 1 < steps.length; i++) {
        const k = `${steps[i]} -> ${steps[i + 1]}`;
        (moves.get(k) ?? moves.set(k, new Set()).get(k)!).add(cid);
        if (i + 2 < steps.length && (!start || steps[i] === start)) {
          const k3 = `${steps[i]} -> ${steps[i + 1]} -> ${steps[i + 2]}`;
          (triples.get(k3) ?? triples.set(k3, new Set()).get(k3)!).add(cid);
        }
      }
    }
  }
  const top = (m: Map<string, Set<string>>) =>
    [...m].filter(([, s]) => s.size >= min).map(([path, s]) => ({ path, people: s.size })).sort((a, b) => b.people - a.people || a.path.localeCompare(b.path)).slice(0, 25);
  return { transitions: top(moves), paths: top(triples) };
}

/** Bucket a number into labelled ranges (upper bounds inclusive); the last bucket is open-ended. */
function bucket(value: number, bounds: number[], unit: string): string {
  let lo = 0;
  for (const b of bounds) {
    if (value <= b) return lo === b ? `${b}${unit}` : `${lo}-${b}${unit}`;
    lo = b + 1;
  }
  return `${bounds[bounds.length - 1]! + 1}+${unit}`;
}

/**
 * Session analytics: how long sessions last, how many events they hold, how many sessions each person
 * has, where sessions start and end, and stickiness (average daily people over people in the window).
 * Distribution rows are counted in people (a person counts once per bucket), so a row never names fewer
 * than `min` people.
 */
export function sessions(people: People, now: number, days: number, min: number) {
  if (people.length < min) return { suppressed: true };
  const lengthWho = new Map<string, Set<string>>();
  const depthWho = new Map<string, Set<string>>();
  const perPersonWho = new Map<string, Set<string>>();
  const entry = new Map<string, Set<string>>();
  const exit = new Map<string, Set<string>>();
  const daily = new Map<number, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, cid: string) => (m.get(k) ?? m.set(k, new Set()).get(k)!).add(cid);
  const minutes: number[] = [];
  const depth: number[] = [];
  let total = 0;
  for (const [cid, events] of people) {
    const list = sessionize(events);
    total += list.length;
    add(perPersonWho, bucket(list.length, [1, 2, 5, 10, 20], ""), cid);
    for (const sess of list) {
      const m = Math.max(1, Math.round((t(sess[sess.length - 1]!) - t(sess[0]!)) / 60_000));
      minutes.push(m);
      depth.push(sess.length);
      add(lengthWho, bucket(m, [1, 5, 15, 30, 60], " min"), cid);
      add(depthWho, bucket(sess.length, [1, 3, 10, 30], ""), cid);
      add(entry, stepOf(sess[0]!), cid);
      add(exit, stepOf(sess[sess.length - 1]!), cid);
    }
    for (const e of events) (daily.get(Math.floor(t(e) / DAY)) ?? daily.set(Math.floor(t(e) / DAY), new Set()).get(Math.floor(t(e) / DAY))!).add(cid);
  }
  const rows = (m: Map<string, Set<string>>, limit = 25) =>
    [...m].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key)).slice(0, limit);
  const windowDays = Math.max(1, Math.min(days, Math.ceil((now - minOf([...daily.keys()].map((d) => d * DAY), now)) / DAY)));
  let dailySum = 0;
  for (const w of daily.values()) dailySum += w.size;
  return {
    suppressed: false,
    people: people.length,
    sessions: total,
    sessionsPerPerson: Math.round((total / people.length) * 100) / 100,
    minutes: { p50: percentile(minutes, 50), p75: percentile(minutes, 75), p95: percentile(minutes, 95) },
    eventsPerSession: { p50: percentile(depth, 50), p75: percentile(depth, 75), p95: percentile(depth, 95) },
    length: rows(lengthWho),
    depth: rows(depthWho),
    frequency: rows(perPersonWho),
    entry: rows(entry),
    exit: rows(exit),
    stickiness: share(dailySum / windowDays, people.length),
  };
}

/**
 * Weekly acquisition cohorts: people grouped by the UTC week (Monday) they were first seen, and the share
 * active in each later week. With `by` set (utm_source, utm_medium, utm_campaign, referrer_host,
 * install_source, platform, os, app_version), cohorts are split by each person's first value of it.
 */
export const COHORT_BY = ["utm_source", "utm_medium", "utm_campaign", "referrer_host", "install_source", "platform", "os", "app_version"] as const;

export function cohorts(people: People, now: number, min: number, by?: string | null) {
  if (by && !(COHORT_BY as readonly string[]).includes(by)) throw new HrvstError(`by must be one of ${COHORT_BY.join(", ")}`);
  const weekOf = (ms: number) => Math.floor((Math.floor(ms / DAY) + 3) / 7); // weeks since the Monday before 1970-01-01
  const mondayOf = (w: number) => new Date((w * 7 - 3) * DAY).toISOString().slice(0, 10);
  const segmentOf = (list: UsageEvent[]): string | null => {
    if (!by) return "all";
    const source = by === "platform" || by === "os" || by === "app_version" ? "app.open" : "campaign.touch";
    for (const e of sorted(list)) if (ofName(source)(e) && typeof e.props?.[by] === "string") return String(e.props[by]);
    return null;
  };
  const groups = new Map<string, Array<Set<number>>>();
  for (const [, events] of people) {
    if (!events.length) continue;
    const seg = segmentOf(events);
    if (seg === null) continue;
    const weeks = new Set(events.map((e) => weekOf(t(e))));
    const first = minOf(weeks);
    const key = `${first}|${seg}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(new Set([...weeks].map((w) => w - first)));
  }
  const thisWeek = weekOf(now);
  return [...groups]
    .filter(([, members]) => members.length >= min)
    .map(([key, members]) => {
      const [first, segment] = [Number(key.split("|")[0]), key.slice(key.indexOf("|") + 1)];
      const weeks: Array<{ week: number; share: number | null }> = [];
      for (let w = 0; w <= Math.min(8, thisWeek - first); w++) {
        const back = members.filter((m) => m.has(w)).length;
        weeks.push({ week: w, share: back >= min || back === 0 ? share(back, members.length) : null });
      }
      return { cohort: mondayOf(first), ...(by ? { [by]: segment } : {}), people: members.length, weeks };
    })
    .sort((a, b) => a.cohort.localeCompare(b.cohort) || b.people - a.people);
}

export { share, percentile, median, peopleBy, latestBy };
export type { People };

/** No aggregate row ever describes fewer people than this. */
export const REPORT_MIN_PEOPLE = 5;

const ofName = (prefix: string) => (e: UsageEvent) => e.name === prefix || e.name.startsWith(`${prefix}:v`);

/** Headline numbers for one app. */
export function overview(people: People, min: number) {
  const perPerson: number[] = [];
  const minutes: number[] = [];
  let events = 0;
  let sessions = 0;
  for (const [, list] of people) {
    events += list.length;
    perPerson.push(list.length);
    for (const s of sessionize(list)) {
      sessions++;
      minutes.push(Math.max(1, Math.round((t(s[s.length - 1]!) - t(s[0]!)) / 60_000)));
    }
  }
  if (people.length < min) return { suppressed: true, people: 0, events: 0, sessions: 0, medianSessionMinutes: 0, medianEventsPerPerson: 0, topEvents: [] };
  return {
    suppressed: false,
    people: people.length,
    events,
    sessions,
    medianSessionMinutes: median(minutes),
    medianEventsPerPerson: median(perPerson),
    topEvents: peopleBy(people, (e) => e.name, min).slice(0, 25).map(({ key, people: p, events: n }) => ({ name: key, people: p, events: n })),
  };
}

/**
 * Feature adoption: of the people active in the window, the share who used each feature; `repeat` is the
 * share of its users who came back to it in another session, `medianHoursToFirstUse` how long after a
 * person's first event in the window they first used it, and `retained` / `retainedOthers` the share of its
 * users and of everyone else still active 7 days or more after their first event (a person whose first event
 * is under 7 days before `now` is not counted in either). A retention pair with either side under `min`
 * people shows `null`.
 */
export function features(people: People, min: number, now = Date.now()) {
  const active = people.length;
  const stats = new Map<string, { users: number; uses: number; repeat: number; hours: number[]; ret: number; eligible: number }>();
  const eligibleAll: Array<{ retained: boolean; used: Set<string> }> = [];
  for (const [, list] of people) {
    if (!list.length) continue;
    const ordered = sorted(list);
    const first = t(ordered[0]!);
    const last = t(ordered[ordered.length - 1]!);
    const eligible = now - first >= 7 * DAY;
    const retained = last - first >= 7 * DAY;
    const sessionsOf = new Map<string, Set<number>>();
    const firstUse = new Map<string, number>();
    const usesOf = new Map<string, number>();
    sessionize(list).forEach((s, i) => {
      for (const e of s) {
        if (!ofName("feature.use")(e) || typeof e.props?.feature !== "string") continue;
        const f = e.props.feature;
        (sessionsOf.get(f) ?? sessionsOf.set(f, new Set()).get(f)!).add(i);
        if (!firstUse.has(f)) firstUse.set(f, t(e));
        usesOf.set(f, (usesOf.get(f) ?? 0) + 1);
      }
    });
    for (const [f, ss] of sessionsOf) {
      const st = stats.get(f) ?? stats.set(f, { users: 0, uses: 0, repeat: 0, hours: [], ret: 0, eligible: 0 }).get(f)!;
      st.users++;
      st.uses += usesOf.get(f)!;
      if (ss.size >= 2) st.repeat++;
      st.hours.push((firstUse.get(f)! - first) / 3_600_000);
      if (eligible) {
        st.eligible++;
        if (retained) st.ret++;
      }
    }
    if (eligible) eligibleAll.push({ retained, used: new Set(sessionsOf.keys()) });
  }
  return [...stats]
    .filter(([, s]) => s.users >= min)
    .sort(([a, x], [b, y]) => y.users - x.users || y.uses - x.uses || a.localeCompare(b))
    .map(([feature, s]) => {
      const others = eligibleAll.filter((p) => !p.used.has(feature));
      const shown = s.eligible >= min && others.length >= min;
      return {
        feature,
        people: s.users,
        uses: s.uses,
        adoption: share(s.users, active),
        repeat: share(s.repeat, s.users),
        medianHoursToFirstUse: median(s.hours),
        retained: shown ? share(s.ret, s.eligible) : null,
        retainedOthers: shown ? share(others.filter((p) => p.retained).length, others.length) : null,
      };
    });
}

/**
 * Experiments: each person counts in the variant they were last shown before their first conversion
 * (or last shown at all). Conversion is any exp.convert for the experiment after an exposure.
 */
export function experiments(people: People, min: number) {
  const byExp = new Map<string, Map<string, { exposed: number; converted: number }>>();
  for (const [, list] of people) {
    const seen = new Map<string, { variant: string; converted: boolean }>();
    for (const e of sorted(list)) {
      const exp = e.props?.experiment;
      if (typeof exp !== "string") continue;
      if (ofName("exp.exposure")(e) && typeof e.props?.variant === "string") {
        const cur = seen.get(exp);
        if (!cur || !cur.converted) seen.set(exp, { variant: e.props.variant, converted: false });
      } else if (ofName("exp.convert")(e)) {
        const cur = seen.get(exp);
        if (cur) cur.converted = true;
      }
    }
    for (const [exp, { variant, converted }] of seen) {
      const m = byExp.get(exp) ?? byExp.set(exp, new Map()).get(exp)!;
      const v = m.get(variant) ?? { exposed: 0, converted: 0 };
      v.exposed++;
      if (converted) v.converted++;
      m.set(variant, v);
    }
  }
  return [...byExp]
    .map(([experiment, m]) => {
      const shown = [...m].filter(([, v]) => v.exposed >= min).sort((a, b) => a[0].localeCompare(b[0]));
      // The baseline is the variant named "control" when there is one, otherwise the first by name.
      const base = shown.find(([name]) => name === "control") ?? shown[0];
      const known = (v: { converted: number }) => v.converted >= min || v.converted === 0;
      return {
        experiment,
        ...(base ? { baseline: base[0] } : {}),
        variants: shown.map(([variant, v]) => {
          const row: Record<string, unknown> = { variant, people: v.exposed, converted: known(v) ? v.converted : null, rate: known(v) ? share(v.converted, v.exposed) : null };
          // Against the baseline: relative lift and a two-sided two-proportion z-test, when both counts are shown.
          if (base && variant !== base[0] && known(v) && known(base[1])) Object.assign(row, compareRates(base[1], v));
          return row;
        }),
      };
    })
    .filter((x) => x.variants.length)
    .sort((a, b) => a.experiment.localeCompare(b.experiment));
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 erf, error < 1.5e-7). */
function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const k = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** Lift of `b` over `a` and the two-sided p-value of a pooled two-proportion z-test. */
export function compareRates(a: { exposed: number; converted: number }, b: { exposed: number; converted: number }): { lift: number | null; pValue: number | null; significant: boolean } {
  const pa = a.converted / a.exposed;
  const pb = b.converted / b.exposed;
  const pooled = (a.converted + b.converted) / (a.exposed + b.exposed);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.exposed + 1 / b.exposed));
  const lift = pa > 0 ? Math.round(((pb - pa) / pa) * 1000) / 1000 : null;
  if (!se) return { lift, pValue: null, significant: false };
  const p = 2 * (1 - normalCdf(Math.abs((pb - pa) / se)));
  const pValue = Math.round(Math.max(0, Math.min(1, p)) * 10000) / 10000;
  return { lift, pValue, significant: pValue < 0.05 };
}

/** Errors, crashes and ANRs grouped by kind and code, and the share of people with no crash. */
export function errors(people: People, min: number) {
  const isErr = ofName("error.app");
  let crashed = 0;
  for (const [, list] of people) if (list.some((e) => isErr(e) && (e.props?.kind === "crash" || e.props?.kind === "anr" || e.props?.fatal === true))) crashed++;
  const groups = peopleBy(people, (e) => (isErr(e) ? `${e.props?.kind ?? "error"}|${e.props?.code ?? e.props?.msg_hash ?? "-"}|${e.props?.source ?? "-"}` : null), min).map(({ key, people: p, events }) => {
    const [kind, code, source] = key.split("|");
    return { kind, code, source, people: p, events };
  });
  // Crash-free share per app version (each person counts under their latest app.open version), to spot a bad release.
  const isOpen = ofName("app.open");
  const byVer = new Map<string, { people: number; crashed: number }>();
  for (const [, list] of people) {
    const ver = [...sorted(list)].reverse().find((e) => isOpen(e) && typeof e.props?.app_version === "string")?.props?.app_version as string | undefined;
    if (!ver) continue;
    const b = byVer.get(ver) ?? byVer.set(ver, { people: 0, crashed: 0 }).get(ver)!;
    b.people++;
    if (list.some((e) => isErr(e) && (e.props?.kind === "crash" || e.props?.kind === "anr" || e.props?.fatal === true))) b.crashed++;
  }
  const byVersion = [...byVer]
    .filter(([, b]) => b.people >= min)
    .map(([version, b]) => ({ version, people: b.people, crashFreeShare: share(b.people - b.crashed, b.people) }))
    .sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
  return { people: people.length, crashFreeShare: people.length >= min ? share(people.length - crashed, people.length) : null, groups: groups.slice(0, 50), byVersion };
}

/** Timings and web vitals: count and percentiles per metric (and per route when given). */
export function performance(people: People, min: number) {
  const values = new Map<string, { v: number[]; who: Set<string>; ratings: Map<string, number>; ver: Map<string, { v: number[]; who: Set<string> }> }>();
  const isOpen = ofName("app.open");
  for (const [cid, list] of people) {
    // Each person counts under their latest app.open version, so a slow release shows up per metric.
    const version = [...sorted(list)].reverse().find((e) => isOpen(e) && typeof e.props?.app_version === "string")?.props?.app_version as string | undefined;
    for (const e of list) {
      if (!ofName("perf.timing")(e) || typeof e.props?.metric !== "string" || typeof e.props?.value !== "number") continue;
      const keys = [e.props.metric, ...(typeof e.props.route === "string" ? [`${e.props.metric}|${e.props.route}`] : [])];
      for (const k of keys) {
        const b = values.get(k) ?? values.set(k, { v: [], who: new Set(), ratings: new Map(), ver: new Map() }).get(k)!;
        b.v.push(e.props.value);
        b.who.add(cid);
        if (version) {
          const vb = b.ver.get(version) ?? b.ver.set(version, { v: [], who: new Set() }).get(version)!;
          vb.v.push(e.props.value);
          vb.who.add(cid);
        }
        if (typeof e.props.rating === "string") b.ratings.set(e.props.rating, (b.ratings.get(e.props.rating) ?? 0) + 1);
      }
    }
  }
  return [...values]
    .filter(([, b]) => b.who.size >= min)
    .map(([k, b]) => {
      const [metric, route] = k.split("|");
      const good = b.ratings.get("good") ?? 0;
      return { metric, ...(route ? { route } : {}), people: b.who.size, samples: b.v.length, p50: percentile(b.v, 50), p75: percentile(b.v, 75), p95: percentile(b.v, 95), goodShare: b.ratings.size ? share(good, [...b.ratings.values()].reduce((a, n) => a + n, 0)) : null, byVersion: [...b.ver].filter(([, x]) => x.who.size >= min).map(([version, x]) => ({ version, people: x.who.size, samples: x.v.length, p75: percentile(x.v, 75) })).sort((x, y) => x.version.localeCompare(y.version, undefined, { numeric: true })) };
    })
    .sort((a, b) => a.metric.localeCompare(b.metric) || String(a.route ?? "").localeCompare(String(b.route ?? "")));
}

/**
 * This window against the one before it (both `days` long, ending at `now`): people, events and sessions in
 * each, the change between them, and how many people were active in both, only now (`arrived`) or only before (`lapsed`). The caller supplies events for
 * both windows (twice `days`). A window under `min` people shows no counts, and no change is given then.
 */
export function trend(people: People, now: number, days: number, min: number) {
  const DAY_MS = 86_400_000;
  const split = now - days * DAY_MS;
  const from = split - days * DAY_MS;
  const cur = { who: new Set<string>(), events: 0, sessions: 0 };
  const prev = { who: new Set<string>(), events: 0, sessions: 0 };
  let both = 0;
  for (const [cid, list] of people) {
    const a = list.filter((e) => t(e) > split && t(e) <= now + 60_000);
    const b = list.filter((e) => t(e) > from && t(e) <= split);
    for (const [w, evs] of [[cur, a], [prev, b]] as const) {
      if (!evs.length) continue;
      w.who.add(cid);
      w.events += evs.length;
      w.sessions += sessionize(evs).length;
    }
    if (a.length && b.length) both++;
  }
  const show = (w: typeof cur) => (w.who.size >= min ? { people: w.who.size, events: w.events, sessions: w.sessions } : { suppressed: true });
  const change = (a: number, b: number) => (b > 0 ? Math.round(((a - b) / b) * 100) / 100 : null);
  const ok = cur.who.size >= min && prev.who.size >= min;
  return {
    days,
    current: show(cur),
    previous: show(prev),
    change: ok ? { people: change(cur.who.size, prev.who.size), events: change(cur.events, prev.events), sessions: change(cur.sessions, prev.sessions) } : null,
    returning: ok && both >= min ? both : null,
    // Not seen in the window before (new, or back after a gap) and seen before but not now (lapsed); a count under `min` shows null.
    arrived: ok && cur.who.size - both >= min ? cur.who.size - both : null,
    lapsed: ok && prev.who.size - both >= min ? prev.who.size - both : null,
  };
}

/**
 * When people are active (UTC): per hour of day and per weekday (0 = Sunday), the people active in that slot
 * and their events. A slot under `min` people shows no counts; a window under `min` people shows no slots.
 */
export function activity(people: People, min: number) {
  const hours = Array.from({ length: 24 }, () => ({ who: new Set<string>(), events: 0 }));
  const weekdays = Array.from({ length: 7 }, () => ({ who: new Set<string>(), events: 0 }));
  for (const [cid, list] of people) {
    for (const e of list) {
      const d = new Date(t(e));
      if (Number.isNaN(d.getTime())) continue;
      const h = hours[d.getUTCHours()]!;
      const w = weekdays[d.getUTCDay()]!;
      h.who.add(cid); h.events++;
      w.who.add(cid); w.events++;
    }
  }
  const show = (slots: typeof hours, key: "hour" | "weekday") =>
    people.length < min ? [] : slots.map((s, i) => (s.who.size >= min ? { [key]: i, people: s.who.size, events: s.events } : { [key]: i, suppressed: true }));
  return { people: people.length >= min ? people.length : 0, byHour: show(hours, "hour"), byWeekday: show(weekdays, "weekday") };
}

/**
 * Engagement depth: how many different UTC days each person was active in the window, as a distribution
 * of people (each person counts once), and the share active on 4 or more days (`regulars`). A row under
 * `min` people is left out; a window under `min` people shows no distribution.
 */
export function engagement(people: People, min: number) {
  if (people.length < min) return { suppressed: true };
  const who = new Map<string, Set<string>>();
  let regulars = 0;
  for (const [cid, list] of people) {
    const dayset = new Set<number>();
    for (const e of list) if (!Number.isNaN(t(e))) dayset.add(Math.floor(t(e) / DAY));
    if (!dayset.size) continue;
    if (dayset.size >= 4) regulars++;
    const k = bucket(dayset.size, [1, 2, 4, 7], " days");
    (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
  }
  const activeDays = [...who].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key));
  return { suppressed: false, people: people.length, activeDays, regulars: regulars >= min ? share(regulars, people.length) : null };
}

/**
 * Recency: how long ago each person was last active (whole days before `now`), as a distribution of people
 * (each person counts once). A row under `min` people is left out; a window under `min` people shows none.
 */
export function recency(people: People, now: number, min: number) {
  if (people.length < min) return { suppressed: true };
  const who = new Map<string, Set<string>>();
  for (const [cid, list] of people) {
    let last = NaN;
    for (const e of list) if (!Number.isNaN(t(e)) && !(t(e) <= last)) last = t(e);
    if (Number.isNaN(last)) continue;
    const k = bucket(Math.max(0, Math.floor((now - last) / DAY)), [0, 1, 3, 7, 14], " days ago");
    (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
  }
  const lastSeen = [...who].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key));
  return { suppressed: false, people: people.length, lastSeen };
}

/**
 * Intensity: how many events each person produced in the window, as a distribution of people (each person
 * counts once). A row under `min` people is left out; a window under `min` people shows none.
 */
export function intensity(people: People, min: number) {
  if (people.length < min) return { suppressed: true };
  const who = new Map<string, Set<string>>();
  for (const [cid, list] of people) {
    if (!list.length) continue;
    const k = bucket(list.length, [1, 5, 20, 100], " events");
    (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
  }
  const eventsPerPerson = [...who].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key));
  return { suppressed: false, people: people.length, eventsPerPerson };
}

/**
 * Breadth: how many different event names (version suffix ignored) each person produced in the window, as a
 * distribution of people (each person counts once). A row under `min` people is left out; a window under
 * `min` people shows none.
 */
export function breadth(people: People, min: number) {
  if (people.length < min) return { suppressed: true };
  const who = new Map<string, Set<string>>();
  for (const [cid, list] of people) {
    const names = new Set(list.map((e) => e.name.replace(/:v\d{1,3}$/, "")));
    if (!names.size) continue;
    const k = bucket(names.size, [1, 2, 4, 8], " event names");
    (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
  }
  const eventNames = [...who].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key));
  return { suppressed: false, people: people.length, eventNames };
}

/**
 * Tenure: whole days between each person's first and last event in the window, as a distribution of people
 * (each person counts once). A row under `min` people is left out; a window under `min` people shows none.
 */
export function tenure(people: People, min: number) {
  if (people.length < min) return { suppressed: true };
  const who = new Map<string, Set<string>>();
  for (const [cid, list] of people) {
    let first = NaN;
    let last = NaN;
    for (const e of list) {
      const x = t(e);
      if (Number.isNaN(x)) continue;
      if (Number.isNaN(first) || x < first) first = x;
      if (Number.isNaN(last) || x > last) last = x;
    }
    if (Number.isNaN(first)) continue;
    const k = bucket(Math.floor((last - first) / DAY), [0, 1, 3, 7, 14], " days");
    (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
  }
  const spanDays = [...who].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key));
  return { suppressed: false, people: people.length, spanDays };
}

/**
 * Activation: how long after their first event each person first used a feature (`feature.use`), as a
 * distribution of people (each person counts once; people who never used one are their own row). A row under
 * `min` people is left out; a window under `min` people shows none.
 */
export function activation(people: People, min: number) {
  if (people.length < min) return { suppressed: true };
  const who = new Map<string, Set<string>>();
  for (const [cid, list] of people) {
    let first = NaN;
    let used = NaN;
    for (const e of list) {
      const x = t(e);
      if (Number.isNaN(x)) continue;
      if (Number.isNaN(first) || x < first) first = x;
      if (ofName("feature.use")(e) && (Number.isNaN(used) || x < used)) used = x;
    }
    if (Number.isNaN(first)) continue;
    const k = Number.isNaN(used) ? "never" : bucket(Math.floor((used - first) / DAY), [0, 1, 3, 7], " days");
    (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
  }
  const daysToFirstFeature = [...who].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key));
  return { suppressed: false, people: people.length, daysToFirstFeature };
}

/**
 * Gaps: the longest stretch, in whole days, between two of a person's consecutive events in the window, as a
 * distribution of people (each person counts once; one event has no gap and is left out). A row under `min`
 * people is left out; a window under `min` people shows none.
 */
export function gaps(people: People, min: number) {
  if (people.length < min) return { suppressed: true };
  const who = new Map<string, Set<string>>();
  for (const [cid, list] of people) {
    const times = list.map(t).filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
    if (times.length < 2) continue;
    let longest = 0;
    for (let i = 1; i < times.length; i++) longest = Math.max(longest, times[i]! - times[i - 1]!);
    const k = bucket(Math.floor(longest / DAY), [0, 1, 3, 7], " days");
    (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
  }
  const longestGapDays = [...who].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key));
  return { suppressed: false, people: people.length, longestGapDays };
}

/**
 * Streaks: the longest run of consecutive UTC days a person had at least one event in the window, as a
 * distribution of people (each person counts once). A row under `min` people is left out; a window under
 * `min` people shows none.
 */
export function streaks(people: People, min: number) {
  if (people.length < min) return { suppressed: true };
  const who = new Map<string, Set<string>>();
  for (const [cid, list] of people) {
    const days = [...new Set(list.map(t).filter((x) => !Number.isNaN(x)).map((x) => Math.floor(x / DAY)))].sort((a, b) => a - b);
    if (!days.length) continue;
    let longest = 1;
    let run = 1;
    for (let i = 1; i < days.length; i++) {
      run = days[i] === days[i - 1]! + 1 ? run + 1 : 1;
      longest = Math.max(longest, run);
    }
    const k = bucket(longest, [1, 3, 6], " days");
    (who.get(k) ?? who.set(k, new Set()).get(k)!).add(cid);
  }
  const longestStreakDays = [...who].filter(([, w]) => w.size >= min).map(([key, w]) => ({ key, people: w.size })).sort((a, b) => b.people - a.people || a.key.localeCompare(b.key));
  return { suppressed: false, people: people.length, longestStreakDays };
}

/** In-app search: submissions, zero-result share, median result count, click-through, common queries. */
export function search(people: People, min: number) {
  const isSubmit = ofName("search.submit");
  const isClick = ofName("search.click");
  let submits = 0;
  let zero = 0;
  let clicks = 0;
  const results: number[] = [];
  const who = new Set<string>();
  for (const [cid, list] of people) {
    for (const e of list) {
      if (isSubmit(e)) {
        submits++;
        who.add(cid);
        const n = Number(e.props?.results ?? 0);
        results.push(n);
        if (n === 0) zero++;
      } else if (isClick(e)) clicks++;
    }
  }
  if (who.size < min) return { suppressed: true, people: 0, searches: 0, zeroResultShare: null, medianResults: null, clickThrough: null, queries: [], zeroResultQueries: [], scopes: [] };
  return {
    suppressed: false,
    people: who.size,
    searches: submits,
    zeroResultShare: share(zero, submits),
    medianResults: median(results),
    clickThrough: share(clicks, submits),
    // A query shows only when enough different people typed it, so nobody's own search stands out.
    queries: peopleBy(people, (e) => (isSubmit(e) && typeof e.props?.query === "string" ? e.props.query : null), min).slice(0, 25).map(({ key, people: p, events }) => ({ query: key, people: p, searches: events })),
    zeroResultQueries: peopleBy(people, (e) => (isSubmit(e) && e.props?.results === 0 && typeof e.props?.query === "string" ? e.props.query : null), min).slice(0, 25).map(({ key, people: p }) => ({ query: key, people: p })),
    scopes: peopleBy(people, (e) => (isSubmit(e) && typeof e.props?.scope === "string" ? e.props.scope : null), min).map(({ key, people: p, events }) => ({ scope: key, people: p, searches: events })),
  };
}

/** Navigation: screens (screen.view routes, and HRVST's own tab.* events) by people, and common moves. */
export function navigation(people: People, min: number) {
  const screenOf = (e: UsageEvent): string | null => {
    if (ofName("screen.view")(e) && typeof e.props?.route === "string") return e.props.route;
    if (e.name.startsWith("tab.")) return `/${e.name.slice(4)}`;
    return null;
  };
  const navOnly: People = people.map(([cid, list]) => [cid, list.filter((e) => screenOf(e) !== null)]);
  return {
    screens: peopleBy(people, screenOf, min).slice(0, 50).map(({ key, people: p, events }) => ({ route: key, people: p, views: events })),
    ...paths(navOnly, min),
  };
}

/** Where people came from: first touch per person (UTM source/medium/campaign, referrer, install source). */
export function attribution(people: People, min: number) {
  const isTouch = ofName("campaign.touch");
  const KEYS = ["utm_source", "utm_medium", "utm_campaign", "referrer_host", "install_source"] as const;
  const counts = Object.fromEntries(KEYS.map((k) => [k, new Map<string, number>()])) as Record<(typeof KEYS)[number], Map<string, number>>;
  // Each person's first value of each key, from one pass over their touches in time order.
  for (const [, list] of people) {
    const first: Partial<Record<(typeof KEYS)[number], string>> = {};
    let left = KEYS.length;
    for (const e of sorted(list)) {
      if (!isTouch(e)) continue;
      for (const k of KEYS) {
        if (first[k] === undefined && typeof e.props?.[k] === "string") {
          first[k] = String(e.props[k]);
          left--;
        }
      }
      if (!left) break;
    }
    for (const k of KEYS) if (first[k] !== undefined) counts[k].set(first[k]!, (counts[k].get(first[k]!) ?? 0) + 1);
  }
  const rows = (k: (typeof KEYS)[number]) =>
    [...counts[k]].filter(([, n]) => n >= min).map(([value, n]) => ({ value, people: n })).sort((a, b) => b.people - a.people || a.value.localeCompare(b.value));
  return {
    source: rows("utm_source"),
    medium: rows("utm_medium"),
    campaign: rows("utm_campaign"),
    referrer: rows("referrer_host"),
    install: rows("install_source"),
  };
}

/** Device and app-version telemetry: each person's latest app.open, counted across people. */
export function devices(people: People, min: number) {
  // latestBy matches by exact name; versioned app.open events are folded to the base name first.
  const folded: People = people.map(([cid, list]) => [cid, list.filter(ofName("app.open")).map((e) => ({ ...e, name: "app.open" }))]);
  return {
    platform: latestBy(folded, "app.open", "platform", min),
    os: latestBy(folded, "app.open", "os", min),
    appVersion: latestBy(folded, "app.open", "app_version", min),
    build: latestBy(folded, "app.open", "build", min),
    install: latestBy(folded, "app.open", "install_source", min),
    language: latestBy(folded, "app.open", "language", min),
  };
}

/** Real time: people and events in the last 5, 15 and 60 minutes, and what the last hour's people did. */
export function live(people: People, now: number, min: number) {
  const windows = [5, 15, 60].map((m) => {
    const from = now - m * 60_000;
    let who = 0;
    let events = 0;
    for (const [, list] of people) {
      const n = list.filter((e) => t(e) >= from && t(e) <= now + 60_000).length;
      if (n) { who++; events += n; }
    }
    return who >= min ? { minutes: m, people: who, events } : { minutes: m, people: 0, events: 0, suppressed: true };
  });
  const hour: People = people.map(([cid, list]) => [cid, list.filter((e) => t(e) >= now - 60 * 60_000)]);
  return { windows, topEvents: peopleBy(hour, (e) => e.name.replace(/:v\d{1,3}$/, ""), min).slice(0, 15).map(({ key, people: p, events }) => ({ name: key, people: p, events })) };
}

export const REPORTS = ["overview", "live", "funnel", "retention", "cohorts", "sessions", "paths", "features", "experiments", "errors", "performance", "search", "navigation", "attribution", "devices", "trend", "activity", "engagement", "recency", "intensity", "breadth", "tenure", "activation", "gaps", "streaks"] as const;
export type ReportName = (typeof REPORTS)[number];

export interface ReportParams {
  steps?: string | null;
  withinMinutes?: number;
  start?: string | null;
  by?: string | null;
}

/** Build one named report over `people` (already limited to one app and window). */
export function buildReport(name: string, people: People, days: number, now: number, params: ReportParams = {}, min = REPORT_MIN_PEOPLE): unknown {
  switch (name) {
    case "overview": return overview(people, min);
    case "live": return live(people, now, min);
    case "funnel": {
      const within = params.withinMinutes ?? 24 * 60;
      if (!Number.isInteger(within) || within < 1 || within > 30 * 24 * 60) throw new HrvstError("within must be 1 to 43200 minutes");
      return funnel(people, parseSteps(params.steps ?? null), within * 60_000, min);
    }
    case "retention": return retention(people, now, days, [0, 1, 3, 7, 14, 28], min);
    case "cohorts": return cohorts(people, now, min, params.by);
    case "sessions": return sessions(people, now, days, min);
    case "paths": return paths(people, min, params.start ?? undefined);
    case "features": return features(people, min, now);
    case "experiments": return experiments(people, min);
    case "errors": return errors(people, min);
    case "performance": return performance(people, min);
    case "search": return search(people, min);
    case "navigation": return navigation(people, min);
    case "attribution": return attribution(people, min);
    case "devices": return devices(people, min);
    case "trend": return trend(people, now, days, min);
    case "activity": return activity(people, min);
    case "engagement": return engagement(people, min);
    case "recency": return recency(people, now, min);
    case "intensity": return intensity(people, min);
    case "breadth": return breadth(people, min);
    case "tenure": return tenure(people, min);
    case "activation": return activation(people, min);
    case "gaps": return gaps(people, min);
    case "streaks": return streaks(people, min);
    default: throw new HrvstError(`unknown report; one of ${REPORTS.join(", ")}`, 404);
  }
}

/**
 * Every report for one app in one answer, for a dashboard or an export job: each report with its default
 * parameters (a funnel only when `steps` is given). Same rules as one report: no row under `min` people.
 */
export function exportReports(people: People, days: number, now: number, params: ReportParams = {}, min = REPORT_MIN_PEOPLE, wide?: People): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of REPORTS) {
    if (name === "funnel" && !params.steps) continue;
    // The trend needs the window before this one too (`wide`, twice the days); without it, it is left out.
    if (name === "trend" && !wide) continue;
    out[name] = buildReport(name, name === "trend" ? wide! : people, days, now, params, min);
  }
  return out;
}

const VARIANT = /^[a-z0-9][a-z0-9_.:-]{0,39}$/;

/**
 * Assign a person to an experiment variant: the same person, app and experiment always get the same
 * variant (a hash, nothing stored), spread evenly across the variants, or by integer `weights` when given.
 */
export function assignVariant(cid: string, app: string, experiment: unknown, variants: unknown, weights?: unknown): { experiment: string; variant: string } {
  if (typeof experiment !== "string" || !VARIANT.test(experiment)) throw new HrvstError("experiment must be a short lower-case id");
  if (!Array.isArray(variants) || variants.length < 2 || variants.length > 10) throw new HrvstError("variants must list 2 to 10 ids");
  if (!variants.every((v) => typeof v === "string" && VARIANT.test(v)) || new Set(variants).size !== variants.length) throw new HrvstError("variants must be distinct short lower-case ids");
  let w: number[] = variants.map(() => 1);
  if (weights !== undefined) {
    if (!Array.isArray(weights) || weights.length !== variants.length || !weights.every((x) => Number.isInteger(x) && x >= 0 && x <= 1000) || !weights.some((x) => x > 0)) {
      throw new HrvstError("weights must be one whole number from 0 to 1000 per variant, not all 0");
    }
    w = weights as number[];
  }
  const digest = createHash("sha256").update(`${cid}\u0000${app}\u0000${experiment}`).digest();
  const total = w.reduce((a, b) => a + b, 0);
  let point = digest.readUInt32BE(0) % total;
  for (let i = 0; i < w.length; i++) {
    if (point < w[i]!) return { experiment, variant: variants[i] as string };
    point -= w[i]!;
  }
  return { experiment, variant: variants[variants.length - 1] as string };
}
