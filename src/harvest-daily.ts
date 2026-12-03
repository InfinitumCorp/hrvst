import type { UsageEvent } from "./usage.ts";
import { sessionize } from "./harvest.ts";

/**
 * Daily rollups: per app and UTC day, how many people were active, their events and sessions, and the
 * events by name. They outlive the 30-day raw-event retention (kept DAILY_KEEP_DAYS) so trends stay
 * visible, and they carry no person: no ids, and nothing that covers fewer than DAILY_MIN_PEOPLE people
 * is written at all (a smaller day is stored as suppressed), so nothing in them can be traced to one person.
 */

export const DAILY_KEEP_DAYS = 400;
export const DAILY_MIN_PEOPLE = 5;
const DAY = 24 * 60 * 60 * 1000;
/** At most this many event names per app and day (the busiest first). */
const MAX_NAMES = 100;

export interface DayRollup {
  people: number;
  events: number;
  sessions: number;
  suppressed?: true;
  names: Record<string, { people: number; events: number }>;
}

/** app → day (YYYY-MM-DD) → rollup */
export type DailyState = Record<string, Record<string, DayRollup>>;

const dayOf = (ms: number) => new Date(Math.floor(ms / DAY) * DAY).toISOString().slice(0, 10);
/** A versioned name counts under its base (`search.submit:v2` → `search.submit`). */
const baseName = (name: string) => name.replace(/:v\d{1,3}$/, "");

/** Roll up one app and day from each person's events on that day. */
export function rollupDay(people: Array<[string, UsageEvent[]]>, min = DAILY_MIN_PEOPLE): DayRollup {
  const active = people.filter(([, list]) => list.length);
  if (active.length < min) return { people: 0, events: 0, sessions: 0, suppressed: true, names: {} };
  let events = 0;
  let sessions = 0;
  const who = new Map<string, Set<string>>();
  const count = new Map<string, number>();
  for (const [cid, list] of active) {
    events += list.length;
    sessions += sessionize(list).length;
    for (const e of list) {
      const n = baseName(e.name);
      (who.get(n) ?? who.set(n, new Set()).get(n)!).add(cid);
      count.set(n, (count.get(n) ?? 0) + 1);
    }
  }
  const names = [...who]
    .filter(([, s]) => s.size >= min)
    .sort((a, b) => b[1].size - a[1].size || count.get(b[0])! - count.get(a[0])! || a[0].localeCompare(b[0]))
    .slice(0, MAX_NAMES);
  return { people: active.length, events, sessions, names: Object.fromEntries(names.map(([n, s]) => [n, { people: s.size, events: count.get(n)! }])) };
}

/**
 * Recompute every complete day still covered by raw events (late events up to 7 days old can still
 * arrive, so recent days are redone), keep older stored days as they are, and forget days past
 * DAILY_KEEP_DAYS. Returns how many stored days changed.
 */
export function rollupAll(state: DailyState, eventsByPerson: Iterable<[string, UsageEvent[]]>, retentionDays: number, now = Date.now()): number {
  const today = dayOf(now);
  const firstRaw = dayOf(now - (retentionDays - 1) * DAY);
  // app → day → person → events
  const grouped = new Map<string, Map<string, Map<string, UsageEvent[]>>>();
  for (const [cid, events] of eventsByPerson) {
    for (const e of events) {
      const d = e.at.slice(0, 10);
      if (d >= today || d < firstRaw) continue;
      const byDay = grouped.get(e.app) ?? grouped.set(e.app, new Map()).get(e.app)!;
      const byPerson = byDay.get(d) ?? byDay.set(d, new Map()).get(d)!;
      (byPerson.get(cid) ?? byPerson.set(cid, []).get(cid)!).push(e);
    }
  }
  let changed = 0;
  for (const [app, byDay] of grouped) {
    const stored = state[app] ?? (state[app] = {});
    for (const [d, byPerson] of byDay) {
      const next = rollupDay([...byPerson]);
      if (JSON.stringify(stored[d]) !== JSON.stringify(next)) {
        stored[d] = next;
        changed++;
      }
    }
  }
  // A recent day whose raw events have all gone (everyone erased) is dropped rather than left stale.
  const cutoff = dayOf(now - DAILY_KEEP_DAYS * DAY);
  for (const [app, days] of Object.entries(state)) {
    for (const d of Object.keys(days)) {
      const stale = d < cutoff || (d >= firstRaw && d < today && !grouped.get(app)?.has(d));
      if (stale) {
        delete days[d];
        changed++;
      }
    }
    if (!Object.keys(days).length) delete state[app];
  }
  return changed;
}

/** One app's days in a range, oldest first, with totals per name over the range. */
export function dailyReport(state: DailyState, app: string, days: number, now = Date.now()) {
  const from = dayOf(now - days * DAY);
  const list = Object.entries(state[app] ?? {})
    .filter(([d]) => d >= from)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, r]) => ({ day, ...r }));
  const totals = new Map<string, number>();
  for (const r of list) for (const [n, v] of Object.entries(r.names)) totals.set(n, (totals.get(n) ?? 0) + v.events);
  return {
    series: list,
    totals: [...totals].map(([name, events]) => ({ name, events })).sort((a, b) => b.events - a.events || a.name.localeCompare(b.name)),
  };
}

/** Load a stored rollup, keeping only well-formed entries. */
export function loadDaily(raw: unknown): DailyState {
  const out: DailyState = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  for (const [app, days] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(app) || !days || typeof days !== "object") continue;
    for (const [d, r] of Object.entries(days as Record<string, unknown>)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !r || typeof r !== "object") continue;
      const x = r as Record<string, unknown>;
      const people = num(x.people), events = num(x.events), sessions = num(x.sessions);
      if (people === null || events === null || sessions === null) continue;
      const names: DayRollup["names"] = {};
      for (const [n, v] of Object.entries((x.names && typeof x.names === "object" ? x.names : {}) as Record<string, unknown>)) {
        const vv = (v ?? {}) as Record<string, unknown>;
        if (/^[a-z][a-z0-9_.:-]{0,63}$/.test(n) && num(vv.people) !== null && num(vv.events) !== null && (vv.people as number) >= DAILY_MIN_PEOPLE) {
          names[n] = { people: vv.people as number, events: vv.events as number };
        }
      }
      if (people < DAILY_MIN_PEOPLE) (out[app] ??= {})[d] = { people: 0, events: 0, sessions: 0, suppressed: true, names: {} };
      else (out[app] ??= {})[d] = { people, events, sessions, names };
    }
  }
  return out;
}
