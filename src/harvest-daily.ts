import type { UsageEvent } from "./usage.ts";
import { sessionize } from "./harvest.ts";
import { toCsv } from "./export-csv.ts";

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

/** Daily rows as CSV: counts only, one line per day, oldest first. */
export function dailyCsv(series: Array<DayRollup & { day: string }>): string {
  const header = ["day", "people", "events", "sessions", "suppressed"];
  return toCsv(header, series.map((r) => [r.day, r.people, r.events, r.sessions, r.suppressed ? "yes" : "no"]));
}

/** The usage dashboard as CSV: one line per app, counts and percentages only, no person named. */
export function dashboardCsv(rows: AppDashboardRow[]): string {
  const header = ["app", "events", "previous_events", "change_pct", "active_days", "avg_per_day", "last_active_day", "anomalies"];
  return toCsv(header, rows.map((r) => [r.app, r.events, r.previousEvents, r.changePct ?? "", r.activeDays, r.avgPerDay, r.lastDay ?? "", r.anomalies]));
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

/** Anomaly detection: a day that breaks the recent baseline for one app. */
export const ANOMALY_BASELINE_DAYS = 14;
export const ANOMALY_MIN_BASELINE = 7;
export const ANOMALY_Z = 3;
export const ANOMALY_MIN_EVENTS = 50;

export interface Anomaly {
  day: string;
  kind: "spike" | "drop" | "name_spike";
  name?: string;
  events: number;
  baseline: number;
  z: number;
}

function meanSd(xs: number[]): { mean: number; sd: number } {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length;
  return { mean, sd: Math.sqrt(variance) };
}

/**
 * Flag days in the last `days` that break the preceding ANOMALY_BASELINE_DAYS of stored (not suppressed)
 * rollups: a whole-app spike or drop in events, and a spike in one event name. A day needs at least
 * ANOMALY_MIN_BASELINE baseline days, ANOMALY_Z standard deviations away, and ANOMALY_MIN_EVENTS events,
 * so small noise is not reported. Only rollups are read, so nothing here names a person.
 */
export function anomalies(state: DailyState, app: string, days: number, now = Date.now()): Anomaly[] {
  const stored = state[app] ?? {};
  const sorted = Object.keys(stored).filter((d) => !stored[d]!.suppressed).sort();
  const out: Anomaly[] = [];
  const firstDay = dayOf(now - days * DAY);
  for (const day of sorted) {
    if (day < firstDay) continue;
    const idx = sorted.indexOf(day);
    const base = sorted.slice(Math.max(0, idx - ANOMALY_BASELINE_DAYS), idx).filter((d) => {
      // Only consecutive history counts: a gap of more than a few days is not a baseline.
      return (Date.parse(day) - Date.parse(d)) / DAY <= ANOMALY_BASELINE_DAYS + 2;
    });
    if (base.length < ANOMALY_MIN_BASELINE) continue;
    const rollup = stored[day]!;
    const totals = meanSd(base.map((d) => stored[d]!.events));
    const z = totals.sd > 0 ? (rollup.events - totals.mean) / totals.sd : rollup.events > totals.mean ? Infinity : 0;
    if (rollup.events >= ANOMALY_MIN_EVENTS && rollup.events > totals.mean && z >= ANOMALY_Z && rollup.events >= 2 * totals.mean) {
      out.push({ day, kind: "spike", events: rollup.events, baseline: Math.round(totals.mean), z: Math.round(z * 10) / 10 });
    } else if (totals.mean >= ANOMALY_MIN_EVENTS && rollup.events < totals.mean && totals.sd > 0 && (totals.mean - rollup.events) / totals.sd >= ANOMALY_Z && rollup.events * 2 <= totals.mean) {
      out.push({ day, kind: "drop", events: rollup.events, baseline: Math.round(totals.mean), z: Math.round(((rollup.events - totals.mean) / totals.sd) * 10) / 10 });
    }
    const names = new Set(Object.keys(rollup.names));
    for (const name of names) {
      const series = base.map((d) => stored[d]!.names[name]?.events ?? 0);
      const v = rollup.names[name]!.events;
      const m = meanSd(series);
      const nz = m.sd > 0 ? (v - m.mean) / m.sd : v > m.mean ? Infinity : 0;
      if (v >= ANOMALY_MIN_EVENTS && v >= 2 * m.mean && nz >= ANOMALY_Z) {
        out.push({ day, kind: "name_spike", name, events: v, baseline: Math.round(m.mean), z: Math.round(nz * 10) / 10 });
      }
    }
  }
  return out.sort((a, b) => b.day.localeCompare(a.day) || (a.name ?? "").localeCompare(b.name ?? ""));
}

export interface AppDashboardRow {
  app: string;
  /** Events in the window (the last `days` UTC days, today included). */
  events: number;
  /** Events in the `days` before that window. */
  previousEvents: number;
  /** Percent change against the previous window, one decimal; null when the previous window is empty. */
  changePct: number | null;
  /** Days in the window with at least one event. */
  activeDays: number;
  avgPerDay: number;
  lastDay: string | null;
  eventsLastDay: number;
  /** Flags from `anomalies` over the same window. */
  anomalies: number;
}

/**
 * One row per app for the usage dashboard: the window's events against the window before it, how many days
 * were active, and how many anomaly flags it raised. Reads rollups only, so no row names a person, and a
 * suppressed day (fewer than DAILY_MIN_PEOPLE people) counts for nothing.
 */
export function appDashboard(state: DailyState, days: number, now = Date.now()): AppDashboardRow[] {
  const from = dayOf(now - days * DAY);
  const previousFrom = dayOf(now - 2 * days * DAY);
  const rows: AppDashboardRow[] = [];
  for (const app of Object.keys(state).sort()) {
    const stored = state[app] ?? {};
    let events = 0, previousEvents = 0, activeDays = 0;
    let lastDay: string | null = null;
    for (const [day, r] of Object.entries(stored)) {
      if (r.suppressed) continue;
      if (day >= from) {
        events += r.events;
        if (r.events > 0) activeDays += 1;
        if (r.events > 0 && (!lastDay || day > lastDay)) lastDay = day;
      } else if (day >= previousFrom) {
        previousEvents += r.events;
      }
    }
    rows.push({
      app,
      events,
      previousEvents,
      changePct: previousEvents > 0 ? Math.round(((events - previousEvents) / previousEvents) * 1000) / 10 : null,
      activeDays,
      avgPerDay: Math.round((events / days) * 10) / 10,
      lastDay,
      eventsLastDay: lastDay ? stored[lastDay]!.events : 0,
      anomalies: anomalies(state, app, days, now).length,
    });
  }
  return rows.sort((a, b) => b.events - a.events || a.app.localeCompare(b.app));
}
