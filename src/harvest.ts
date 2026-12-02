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

const t = (e: UsageEvent) => Date.parse(e.at);
const sorted = (events: UsageEvent[]) => [...events].sort((a, b) => t(a) - t(b));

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

/** Day-N retention by first-seen day: of the people first seen on a day, the share seen again N days later. */
export function retention(people: People, now: number, days: number, offsets: number[], min: number) {
  const dayOf = (ms: number) => Math.floor(ms / DAY);
  const cohorts = new Map<number, Array<Set<number>>>();
  for (const [, events] of people) {
    if (!events.length) continue;
    const active = new Set(events.map((e) => dayOf(t(e))));
    const first = Math.min(...active);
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

export { share, percentile, median, peopleBy, latestBy };
export type { People };
