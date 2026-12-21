import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { HrvstError, privacyFilter } from "../domain.ts";
import { milEdition } from "./edition.ts";

/** Classes ARGUS already fuses. A report is an observation, not an order. */
export const MIL_CLASSES = ["unknown", "person", "vehicle", "uas", "jammer", "anomalous", "friendly"] as const;
export type MilClass = (typeof MIL_CLASSES)[number];

export interface FieldObservation {
  id: string;
  owner: string;
  callsign?: string;
  clientRef?: string;
  rawClass: MilClass;
  /** Privacy-filtered text. Empty when the soldier sent none. */
  note: string;
  redactions: string[];
  /** Reported point, snapped to 0.0001° (about 11 m). Not a wearer track. */
  lat: number;
  lon: number;
  altM: number;
  velocityMps: number;
  headingDeg: number;
  confidence: number;
  spectrumAnomaly: boolean;
  /** What the soldier reported. HRVST does not turn this into an action. */
  potentialThreat: boolean;
  observedAt: string;
  createdAt: string;
  status: "held" | "released";
  releasedAt?: string;
}

export interface FieldReportInput {
  owner: string;
  callsign?: string;
  clientRef?: string;
  rawClass?: string;
  note?: string;
  lat: number;
  lon: number;
  altM?: number;
  velocityMps?: number;
  headingDeg?: number;
  confidence?: number;
  spectrumAnomaly?: boolean;
  potentialThreat?: boolean;
  observedAt?: string;
}

const MAX_OBSERVATIONS = 10_000;
const NOTE_MAX = 500;
const CLIENT_REF = /^[A-Za-z0-9_-]{8,64}$/;
const SAVED_ID = /^mil_[0-9a-f]{20}$/;
const CALLSIGN = /^[A-Za-z0-9][A-Za-z0-9-]{0,23}$/;

function snap(n: number): number {
  const sign = n < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(n) * 10_000)) / 10_000;
}

/** Cut a note to the limit without leaving half of a surrogate pair at the end. */
function cutNote(text: string): string {
  if (text.length <= NOTE_MAX) return text;
  const last = text.charCodeAt(NOTE_MAX - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? NOTE_MAX - 1 : NOTE_MAX);
}

function round1(n: number): number {
  const sign = n < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(n) * 10)) / 10;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function headingOf(n: number): number {
  const heading = Math.round(n) % 360;
  return heading < 0 ? heading + 360 : heading;
}

function atomicWrite(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function asClass(value: string | undefined): MilClass {
  const name = (value ?? "unknown").trim().toLowerCase();
  if (!(MIL_CLASSES as readonly string[]).includes(name)) {
    throw new HrvstError(`class must be one of ${MIL_CLASSES.join(", ")}`);
  }
  return name as MilClass;
}

function finite(value: number, name: string, min: number, max: number): number {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new HrvstError(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

/**
 * Soldier field observations for the MIL edition.
 * They live in their own file, never on the commercial board, and are never sold.
 * A report stays off the ARGUS and ODIN feeds until the soldier or a service releases it.
 */
export class MilStore {
  readonly file?: string;
  private readonly observations: FieldObservation[] = [];
  private readonly byRef = new Map<string, FieldObservation>();
  private readonly now: () => number;

  constructor(file?: string, now: () => number = () => Date.now()) {
    this.file = file;
    this.now = now;
    if (!file || !existsSync(file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error("HRVST MIL data file is damaged");
    }
    const rows = parsed && typeof parsed === "object" ? (parsed as { observations?: unknown }).observations : undefined;
    if (!Array.isArray(rows) || rows.length > MAX_OBSERVATIONS) throw new Error("HRVST MIL data file is damaged");
    const ids = new Set<string>();
    for (const row of rows) {
      const obs = revive(row);
      if (ids.has(obs.id)) throw new Error("HRVST MIL data file is damaged");
      ids.add(obs.id);
      this.observations.push(obs);
      if (obs.clientRef) {
        const key = `${obs.owner}\0${obs.clientRef}`;
        if (this.byRef.has(key)) throw new Error("HRVST MIL data file is damaged");
        this.byRef.set(key, obs);
      }
    }
  }

  save(): void {
    if (!this.file) return;
    atomicWrite(this.file, JSON.stringify({ version: 1, observations: this.observations }));
  }

  /** Record a report. The same clientRef for the same owner returns the first one. */
  record(input: FieldReportInput): { observation: FieldObservation; created: boolean } {
    const owner = ownerId(input.owner);
    const clientRef = input.clientRef === undefined || input.clientRef === "" ? undefined : input.clientRef.trim();
    if (clientRef !== undefined && !CLIENT_REF.test(clientRef)) {
      throw new HrvstError("clientRef must be 8 to 64 letters, digits, - or _");
    }
    if (clientRef) {
      const prior = this.byRef.get(`${owner}\0${clientRef}`);
      if (prior) return { observation: prior, created: false };
    }
    if (this.observations.length >= MAX_OBSERVATIONS) {
      throw new HrvstError("the field log is full", 409);
    }
    const callsign = input.callsign === undefined || input.callsign === "" ? undefined : input.callsign.trim();
    if (callsign !== undefined && !CALLSIGN.test(callsign)) {
      throw new HrvstError("callsign must be 1 to 24 letters, digits or hyphens");
    }
    const rawNote = input.note ?? "";
    if (rawNote.length > NOTE_MAX) throw new HrvstError(`note must be at most ${NOTE_MAX} characters`);
    const filtered = rawNote ? privacyFilter(rawNote) : { text: "", redactions: [] };
    const observedAt = this.seenAt(input.observedAt);
    const obs: FieldObservation = {
      id: `mil_${randomBytes(10).toString("hex")}`,
      owner,
      ...(callsign ? { callsign } : {}),
      ...(clientRef ? { clientRef } : {}),
      rawClass: asClass(input.rawClass),
      // Tokens such as [email] can be longer than what they replace, so the stored note is cut as a reload cuts it.
      note: cutNote(filtered.text),
      redactions: filtered.redactions,
      lat: snap(finite(input.lat, "lat", -90, 90)),
      lon: snap(finite(input.lon, "lon", -180, 180)),
      altM: clamp(round1(finite(input.altM ?? 0, "altM", -500, 20_000)), -500, 20_000),
      velocityMps: clamp(round1(finite(input.velocityMps ?? 0, "velocityMps", 0, 200)), 0, 200),
      headingDeg: headingOf(finite(input.headingDeg ?? 0, "headingDeg", 0, 360)),
      confidence: Math.round(finite(input.confidence ?? 0.7, "confidence", 0, 1) * 100) / 100,
      spectrumAnomaly: input.spectrumAnomaly === true,
      potentialThreat: input.potentialThreat === true,
      observedAt,
      createdAt: new Date(this.now()).toISOString(),
      status: "held",
    };
    this.observations.push(obs);
    if (clientRef) this.byRef.set(`${owner}\0${clientRef}`, obs);
    return { observation: obs, created: true };
  }

  list(owner?: string, status?: "held" | "released"): FieldObservation[] {
    return this.observations.filter((obs) => {
      if (owner && obs.owner !== owner) return false;
      if (status && obs.status !== status) return false;
      return true;
    });
  }

  release(id: string, actor?: string): FieldObservation {
    const obs = this.require(id, actor);
    if (obs.status !== "released") {
      obs.status = "released";
      obs.releasedAt = new Date(this.now()).toISOString();
    }
    return obs;
  }

  hold(id: string, actor?: string): FieldObservation {
    const obs = this.require(id, actor);
    obs.status = "held";
    delete obs.releasedAt;
    return obs;
  }

  remove(id: string, actor?: string): { id: string; removed: true } {
    const obs = this.require(id, actor);
    const at = this.observations.indexOf(obs);
    if (at >= 0) this.observations.splice(at, 1);
    if (obs.clientRef) this.byRef.delete(`${obs.owner}\0${obs.clientRef}`);
    return { id: obs.id, removed: true };
  }

  /** Released reports only, newest first. Held reports stay off both feeds. */
  released(since?: string, limit = 500): FieldObservation[] {
    const after = since ? Date.parse(since) : NaN;
    const rows = this.observations.filter((obs) => {
      if (obs.status !== "released") return false;
      if (Number.isFinite(after) && Date.parse(obs.observedAt) < after) return false;
      return true;
    });
    // Newest first. Reports seen at the same instant order by creation time, then id, so a feed page does not depend on file order.
    const newer = (x: string, y: string) => (x < y ? 1 : x > y ? -1 : 0);
    rows.sort((a, b) => newer(a.observedAt, b.observedAt) || newer(a.createdAt, b.createdAt) || newer(a.id, b.id));
    // A negative limit would make slice drop rows from the end instead of capping the count.
    return rows.slice(0, Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : MAX_OBSERVATIONS);
  }

  private require(id: string, actor?: string): FieldObservation {
    const obs = this.observations.find((item) => item.id === id);
    if (!obs) throw new HrvstError("observation not found", 404);
    if (actor && obs.owner !== actor) throw new HrvstError("you can only act on your own observation", 403);
    return obs;
  }

  private seenAt(raw: string | undefined): string {
    if (raw === undefined || raw === "") return new Date(this.now()).toISOString();
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) throw new HrvstError("observedAt must be a time");
    const now = this.now();
    if (t > now + 2 * 60_000) throw new HrvstError("observedAt cannot be in the future");
    if (t < now - 7 * 86_400_000) throw new HrvstError("observedAt cannot be more than 7 days ago");
    return new Date(t).toISOString();
  }
}

function ownerId(owner: string): string {
  const who = owner.trim();
  if (!who || who.length > 120) throw new HrvstError("owner is required");
  if (who === "escrow" || who === "platform") throw new HrvstError("that account is HRVST's own and cannot act", 403);
  return who;
}

/** A saved time reloads as canonical ISO (feeds sort times as text); one that does not parse reloads as the epoch. */
function validTime(value: unknown, fallback?: string): string {
  const t = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(t) && fallback) return fallback;
  return new Date(Number.isFinite(t) ? t : 0).toISOString();
}

function laterOf(a: string, b: string): string {
  return Date.parse(a) < Date.parse(b) ? b : a;
}

/**
 * record() never accepts an observation more than 2 minutes after the report was created.
 * A saved one later than that is a hand edit that would pin the report to the top of the newest-first feeds, so it reloads capped.
 * With no usable creation time there is nothing to compare against, so the saved time stands.
 */
function observedBy(observedAt: string, rawCreatedAt: unknown, createdAt: string): string {
  if (typeof rawCreatedAt !== "string" || !Number.isFinite(Date.parse(rawCreatedAt))) return observedAt;
  const latest = new Date(Date.parse(createdAt) + 2 * 60_000).toISOString();
  return Date.parse(observedAt) > Date.parse(latest) ? latest : observedAt;
}

/** A saved number outside its documented range reloads clamped to it, as a new report would be. */
function savedNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** A redaction label is a short word such as "email"; anything else in a saved file is not one the filter wrote. */
const REDACTION_LABEL = /^[a-z][a-z0-9_-]{0,31}$/i;

function revive(row: unknown): FieldObservation {
  if (!row || typeof row !== "object") throw new Error("HRVST MIL data file is damaged");
  const item = row as Partial<FieldObservation>;
  if (typeof item.id !== "string" || typeof item.owner !== "string" || typeof item.lat !== "number" || typeof item.lon !== "number") {
    throw new Error("HRVST MIL data file is damaged");
  }
  if (!Number.isFinite(item.lat) || !Number.isFinite(item.lon) || Math.abs(item.lat) > 90 || Math.abs(item.lon) > 180) {
    throw new Error("HRVST MIL data file is damaged");
  }
  if (!SAVED_ID.test(item.id)) throw new Error("HRVST MIL data file is damaged");
  const owner = item.owner.trim();
  if (!owner || owner.length > 120 || owner === "escrow" || owner === "platform") {
    throw new Error("HRVST MIL data file is damaged");
  }
  if (item.status !== "held" && item.status !== "released") throw new Error("HRVST MIL data file is damaged");
  if (!(MIL_CLASSES as readonly string[]).includes(item.rawClass ?? "")) throw new Error("HRVST MIL data file is damaged");
  // A saved note is filtered again: a file edited by hand must not bring raw personal data back into the log.
  // It is filtered whole and cut after, so the cut cannot leave half an email or number that the filter no longer matches.
  const refiltered = privacyFilter(typeof item.note === "string" ? item.note : "");
  const note = cutNote(refiltered.text);
  const createdAt = validTime(item.createdAt);
  // record() trims these two before saving, so a saved one with stray spaces is a hand edit; trim it as the owner is.
  const callsign = typeof item.callsign === "string" ? item.callsign.trim() : "";
  const clientRef = typeof item.clientRef === "string" ? item.clientRef.trim() : "";
  return {
    id: item.id,
    owner: item.owner.trim(),
    ...(CALLSIGN.test(callsign) ? { callsign } : {}),
    ...(CLIENT_REF.test(clientRef) ? { clientRef } : {}),
    rawClass: item.rawClass as MilClass,
    note,
    redactions: [...new Set([...(Array.isArray(item.redactions) ? item.redactions.slice(0, 50).filter((r) => typeof r === "string" && REDACTION_LABEL.test(r)) : []), ...refiltered.redactions])],
    lat: snap(item.lat),
    lon: snap(item.lon),
    altM: round1(savedNumber(item.altM, 0, -500, 20_000)),
    velocityMps: round1(savedNumber(item.velocityMps, 0, 0, 200)),
    headingDeg: Number.isFinite(item.headingDeg) ? headingOf(item.headingDeg as number) : 0,
    confidence: Math.round(savedNumber(item.confidence, 0.7, 0, 1) * 100) / 100,
    spectrumAnomaly: item.spectrumAnomaly === true,
    potentialThreat: item.potentialThreat === true,
    observedAt: observedBy(validTime(item.observedAt), item.createdAt, createdAt),
    createdAt,
    status: item.status,
    // A released report whose saved release time is unusable was released no earlier than it was created.
    // A release time before the creation time is impossible, so it reloads as the creation time.
    ...(item.status === "released" ? { releasedAt: laterOf(validTime(item.releasedAt, createdAt), createdAt) } : {}),
  };
}

/** The MIL store, or null on the commercial product. */
export function openMilStore(env: NodeJS.ProcessEnv = process.env, now?: () => number): MilStore | null {
  if (!milEdition(env)) return null;
  const file = env.HRVST_MIL_DATA_FILE?.trim() || undefined;
  return new MilStore(file, now);
}
