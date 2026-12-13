import { HrvstError } from "../domain.ts";
import { argusCsv, argusJsonl, cotEvents, toArgusObservation } from "./feed.ts";
import type { MilStore } from "./store.ts";

export interface MilCaller {
  kind: "service" | "person";
  cid?: string;
  admin?: boolean;
}

export type MilResponse =
  | { kind: "json"; status: number; body: unknown; write: boolean }
  | { kind: "file"; status: number; contentType: string; filename?: string; body: string };

function serviceOnly(caller: MilCaller): void {
  if (caller.kind !== "service" && !caller.admin) throw new HrvstError("this route is for services", 403);
}

function actorOf(caller: MilCaller): string | undefined {
  return caller.kind === "person" && !caller.admin ? caller.cid : undefined;
}

function ownerFor(caller: MilCaller, asked: unknown): string {
  if (caller.kind === "service" || caller.admin) {
    if (typeof asked !== "string" || !asked.trim()) throw new HrvstError("owner is required");
    return asked;
  }
  if (asked !== undefined && asked !== null && asked !== "" && asked !== caller.cid) {
    throw new HrvstError("you can only act as your own Cumulus ID", 403);
  }
  if (!caller.cid) throw new HrvstError("owner is required");
  return caller.cid;
}

function flag(value: unknown, name: string): boolean {
  if (value === undefined || value === null || value === "") return false;
  if (value === true || value === false) return value;
  throw new HrvstError(`${name} must be true or false`);
}

function num(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  throw new HrvstError(`${name} must be a number`);
}

function str(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HrvstError("a text field was expected");
  return value;
}

function feedQuery(query: URLSearchParams): { since?: string; limit?: number } {
  const since = query.get("since") || undefined;
  if (since && !Number.isFinite(Date.parse(since))) throw new HrvstError("since must be a time");
  const raw = query.get("limit");
  if (!raw) return { since };
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new HrvstError("limit must be a whole number from 1 to 500");
  return { since, limit };
}

/**
 * MIL HTTP routes. The commercial server calls this only when the edition is on.
 * Feeds are for a service. A soldier sees and releases only their own reports.
 */
export function dispatchMil(store: MilStore, req: {
  method: string;
  tail: string[];
  query: URLSearchParams;
  body: Record<string, unknown>;
  caller: MilCaller;
}): MilResponse {
  const [head, a, b] = req.tail;
  if (req.tail.length > 3) throw new HrvstError("not found", 404);
  if (!head && req.method === "GET") {
    return {
      kind: "json",
      status: 200,
      write: false,
      body: {
        edition: "mil",
        product: "hrvst",
        billing: false,
        sold: false,
        tasking: false,
        feeds: ["argus", "odin", "cot"],
      },
    };
  }

  if (head === "observations" && req.tail.length === 1 && req.method === "GET") {
    const status = req.query.get("status");
    if (status && status !== "held" && status !== "released") throw new HrvstError("status must be held or released");
    const owner = actorOf(req.caller);
    return { kind: "json", status: 200, write: false, body: { observations: store.list(owner, status as "held" | "released" | undefined) } };
  }

  if (head === "observations" && req.tail.length === 1 && req.method === "POST") {
    const owner = ownerFor(req.caller, req.body.owner);
    const { observation, created } = store.record({
      owner,
      callsign: str(req.body.callsign),
      clientRef: str(req.body.clientRef),
      rawClass: str(req.body.class) ?? str(req.body.rawClass),
      note: str(req.body.note),
      lat: num(req.body.lat, "lat") ?? NaN,
      lon: num(req.body.lon, "lon") ?? NaN,
      altM: num(req.body.altM, "altM"),
      velocityMps: num(req.body.velocityMps, "velocityMps"),
      headingDeg: num(req.body.headingDeg, "headingDeg"),
      confidence: num(req.body.confidence, "confidence"),
      spectrumAnomaly: flag(req.body.spectrumAnomaly, "spectrumAnomaly"),
      potentialThreat: flag(req.body.potentialThreat, "potentialThreat"),
      observedAt: str(req.body.observedAt),
    });
    return { kind: "json", status: created ? 201 : 200, write: created, body: { observation, created } };
  }

  if (head === "observations" && a && b === "release" && req.tail.length === 3 && req.method === "POST") {
    return { kind: "json", status: 200, write: true, body: { observation: store.release(a, actorOf(req.caller)) } };
  }
  if (head === "observations" && a && b === "hold" && req.tail.length === 3 && req.method === "POST") {
    return { kind: "json", status: 200, write: true, body: { observation: store.hold(a, actorOf(req.caller)) } };
  }
  if (head === "observations" && a && req.tail.length === 2 && req.method === "DELETE") {
    return { kind: "json", status: 200, write: true, body: store.remove(a, actorOf(req.caller)) };
  }

  if (head === "feed" && req.tail.length === 2 && req.method === "GET") {
    serviceOnly(req.caller);
    const { since, limit } = feedQuery(req.query);
    const rows = store.released(since, limit ?? 500).map(toArgusObservation);
    const generatedAt = new Date().toISOString();
    if (a === "argus") {
      return { kind: "json", status: 200, write: false, body: { consumer: "argus", product: "hrvst-mil", format: "argus-observation-v1", sold: false, generatedAt, observations: rows } };
    }
    if (a === "odin") {
      return {
        kind: "json",
        status: 200,
        write: false,
        body: {
          consumer: "odin",
          product: "hrvst-mil",
          exercise: true,
          sold: false,
          point: "reported observation, not a wearer position",
          omitted: ["observer", "callsign", "device", "wearerPosition", "engagement"],
          generatedAt,
          observations: rows,
        },
      };
    }
    if (a === "argus.jsonl") {
      return { kind: "file", status: 200, contentType: "application/x-ndjson; charset=utf-8", filename: "hrvst-mil-argus.jsonl", body: argusJsonl(rows) };
    }
    if (a === "argus.csv") {
      return { kind: "file", status: 200, contentType: "text/csv; charset=utf-8", filename: "hrvst-mil-argus.csv", body: argusCsv(rows) };
    }
    if (a === "cot") {
      return { kind: "file", status: 200, contentType: "application/xml; charset=utf-8", filename: "hrvst-mil-cot.xml", body: cotEvents(rows) };
    }
  }

  throw new HrvstError("not found", 404);
}
