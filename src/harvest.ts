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

/** Feature adoption: of the people active in the window, the share who used each feature. */
export function features(people: People, min: number) {
  const active = people.length;
  return peopleBy(people, (e) => (ofName("feature.use")(e) && typeof e.props?.feature === "string" ? e.props.feature : null), min)
    .map(({ key, people: p, events }) => ({ feature: key, people: p, uses: events, adoption: share(p, active) }));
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
    .map(([experiment, m]) => ({
      experiment,
      variants: [...m]
        .filter(([, v]) => v.exposed >= min)
        .map(([variant, v]) => ({ variant, people: v.exposed, converted: v.converted >= min || v.converted === 0 ? v.converted : null, rate: v.converted >= min || v.converted === 0 ? share(v.converted, v.exposed) : null }))
        .sort((a, b) => a.variant.localeCompare(b.variant)),
    }))
    .filter((x) => x.variants.length)
    .sort((a, b) => a.experiment.localeCompare(b.experiment));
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
  return { people: people.length, crashFreeShare: people.length >= min ? share(people.length - crashed, people.length) : null, groups: groups.slice(0, 50) };
}

/** Timings and web vitals: count and percentiles per metric (and per route when given). */
export function performance(people: People, min: number) {
  const values = new Map<string, { v: number[]; who: Set<string>; ratings: Map<string, number> }>();
  for (const [cid, list] of people) {
    for (const e of list) {
      if (!ofName("perf.timing")(e) || typeof e.props?.metric !== "string" || typeof e.props?.value !== "number") continue;
      const keys = [e.props.metric, ...(typeof e.props.route === "string" ? [`${e.props.metric}|${e.props.route}`] : [])];
      for (const k of keys) {
        const b = values.get(k) ?? values.set(k, { v: [], who: new Set(), ratings: new Map() }).get(k)!;
        b.v.push(e.props.value);
        b.who.add(cid);
        if (typeof e.props.rating === "string") b.ratings.set(e.props.rating, (b.ratings.get(e.props.rating) ?? 0) + 1);
      }
    }
  }
  return [...values]
    .filter(([, b]) => b.who.size >= min)
    .map(([k, b]) => {
      const [metric, route] = k.split("|");
      const good = b.ratings.get("good") ?? 0;
      return { metric, ...(route ? { route } : {}), people: b.who.size, samples: b.v.length, p50: percentile(b.v, 50), p75: percentile(b.v, 75), p95: percentile(b.v, 95), goodShare: b.ratings.size ? share(good, [...b.ratings.values()].reduce((a, n) => a + n, 0)) : null };
    })
    .sort((a, b) => a.metric.localeCompare(b.metric) || String(a.route ?? "").localeCompare(String(b.route ?? "")));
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
  const firstOf = (list: UsageEvent[], key: string): string | null => {
    for (const e of sorted(list)) if (isTouch(e) && typeof e.props?.[key] === "string") return String(e.props[key]);
    return null;
  };
  const by = (key: string) => {
    const counts = new Map<string, number>();
    for (const [, list] of people) {
      const v = firstOf(list, key);
      if (v !== null) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    return [...counts].filter(([, n]) => n >= min).map(([value, n]) => ({ value, people: n })).sort((a, b) => b.people - a.people || a.value.localeCompare(b.value));
  };
  return {
    source: by("utm_source"),
    medium: by("utm_medium"),
    campaign: by("utm_campaign"),
    referrer: by("referrer_host"),
    install: by("install_source"),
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

export const REPORTS = ["overview", "live", "funnel", "retention", "paths", "features", "experiments", "errors", "performance", "search", "navigation", "attribution", "devices"] as const;
export type ReportName = (typeof REPORTS)[number];

export interface ReportParams {
  steps?: string | null;
  withinMinutes?: number;
  start?: string | null;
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
    case "paths": return paths(people, min, params.start ?? undefined);
    case "features": return features(people, min);
    case "experiments": return experiments(people, min);
    case "errors": return errors(people, min);
    case "performance": return performance(people, min);
    case "search": return search(people, min);
    case "navigation": return navigation(people, min);
    case "attribution": return attribution(people, min);
    case "devices": return devices(people, min);
    default: throw new HrvstError(`unknown report; one of ${REPORTS.join(", ")}`, 404);
  }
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
