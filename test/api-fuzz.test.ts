import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";

/** A small seeded generator, so a failure names a seed that reproduces it. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x1_0000_0000;
  };
}

const ODD_STRINGS = ["", " ", "__proto__", "constructor", "toString", "0", "-1", "1e309", "NaN", "null", "x".repeat(5000), "a\u0000b", "\ud800", "😀", "cid:ada", "<script>", "../../etc/passwd"];

function value(r: () => number, ids: string[], depth = 0): unknown {
  const k = Math.floor(r() * (depth > 2 ? 9 : 12));
  switch (k) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return Math.floor(r() * 2000) - 1000;
    case 3: return [0, -0, 1.5, 1e21, -1e21, Number.MAX_SAFE_INTEGER, 2 ** 53 + 1][Math.floor(r() * 7)];
    case 4: return ODD_STRINGS[Math.floor(r() * ODD_STRINGS.length)];
    case 5: case 6: return ids.length ? ids[Math.floor(r() * ids.length)] : "x";
    case 7: return ["street", "retail", "hazard", "keep", "list", "delete", "yesno", "erase", "hrvst_pro"][Math.floor(r() * 9)];
    case 8: return String(Math.floor(r() * 100));
    case 9: return Array.from({ length: Math.floor(r() * 4) }, () => value(r, ids, depth + 1));
    default: {
      const o: Record<string, unknown> = {};
      for (let i = 0; i < Math.floor(r() * 5); i++) o[KEYS[Math.floor(r() * KEYS.length)]] = value(r, ids, depth + 1);
      return o;
    }
  }
}

const KEYS = ["owner", "note", "placeLabel", "placeClass", "category", "tags", "severity", "area", "lat", "lon", "optedIn", "action", "priceCredits",
  "licensee", "packetId", "answers", "q1", "q2", "rewardCredits", "title", "placeClasses", "deadlineDays", "questions", "text", "kind", "options",
  "required", "account", "credits", "reason", "confirm", "rows", "csv", "photo", "type", "data", "checklist", "facts", "barcode", "repeatDays",
  "count", "batch", "areas", "within", "uses", "returnUrl", "planId", "orgName", "architectScoreId", "app", "events", "event", "props", "cohort", "__proto__"];

const ROUTES: [string, string][] = [
  ["POST", "/v1/captures"], ["POST", "/v1/captures/import"], ["POST", "/v1/captures/:id/refine"], ["POST", "/v1/captures/:id/photo"],
  ["POST", "/v1/packets/:id/decide"], ["POST", "/v1/packets/:id/license"], ["POST", "/v1/packets/:id/signal"], ["POST", "/v1/packets/:id/follow-up"],
  ["POST", "/v1/packets/:id/remind"], ["POST", "/v1/missions"], ["POST", "/v1/missions/:id/claim"], ["POST", "/v1/missions/:id/submit"],
  ["POST", "/v1/missions/:id/accept"], ["POST", "/v1/missions/:id/cancel"], ["POST", "/v1/missions/:id/release"], ["POST", "/v1/missions/:id/reject"],
  ["GET", "/v1/missions/:id/submission"], ["POST", "/v1/recurrences/:id/stop"], ["GET", "/v1/grants/:id"], ["GET", "/v1/grants/:id/photo"],
  ["POST", "/v1/grants/:id/ask-follow-up"], ["POST", "/v1/summaries/buy"], ["POST", "/v1/signals/:id/delivered"], ["POST", "/v1/credits"],
  ["POST", "/v1/me/erase"], ["POST", "/v1/usage/events"], ["POST", "/v1/usage/cohorts"], ["POST", "/v1/usage/cohorts/:id/buy"],
  ["GET", "/v1/market"], ["GET", "/v1/summaries"], ["GET", "/v1/board"], ["GET", "/v1/proof"], ["GET", "/v1/firm"], ["GET", "/v1/me/export"],
];

const QUERY_KEYS = ["q", "minQuality", "maxPrice", "use", "category", "tag", "minSeverity", "near", "within", "sort", "limit", "offset", "owner", "barcode", "fact", "thread", "pending"];

test("no request shape makes the API answer 500 or stop (seeded fuzz over every route)", async () => {
  process.env.HRVST_RATE_READS = "0";
  process.env.HRVST_RATE_WRITES = "0";
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const who = auth.endsWith("t-bob") ? "cid:bob" : "cid:ada";
    return new Response(JSON.stringify({ cid: who, username: who.slice(4) }), { status: 200 });
  });
  const errors: unknown[] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  const server = createHrvstServer("svc", verify, null, { geo: null, accessLog: null });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const failures: string[] = [];
  const statuses: Record<number, number> = {};
  try {
    const board = await (await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer svc" } })).json();
    const ids = new Set<string>();
    JSON.stringify(board, (k, v) => {
      if (typeof v === "string" && (k === "id" || k.endsWith("Id")) && v.length < 80) ids.add(v);
      return v;
    });
    const idList = [...ids, "cid:ada", "cid:bob"];
    const seed = Number(process.env.HRVST_FUZZ_SEED ?? 20261202);
    const r = rng(seed);
    const runs = Number(process.env.HRVST_FUZZ_RUNS ?? 1500);
    for (let i = 0; i < runs; i++) {
      const [method, path] = ROUTES[Math.floor(r() * ROUTES.length)];
      const id = idList[Math.floor(r() * idList.length)];
      const params = new URLSearchParams();
      for (let j = 0; j < Math.floor(r() * 3); j++) params.set(QUERY_KEYS[Math.floor(r() * QUERY_KEYS.length)], String(value(r, idList, 3) ?? ""));
      const url = `${base}${path.replace(":id", encodeURIComponent(id))}${params.size ? `?${params}` : ""}`;
      const token = ["svc", "t-ada", "t-bob"][Math.floor(r() * 3)];
      const raw = r() < 0.1 ? ["{", "[]", "null", "1", "\"x\"", "{\"a\":"][Math.floor(r() * 6)] : JSON.stringify(value(r, idList));
      const body = method === "POST" ? (raw.startsWith("{") || r() < 0.3 ? raw : JSON.stringify({ x: raw })) : undefined;
      const response = await fetch(url, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
      await response.arrayBuffer();
      statuses[response.status] = (statuses[response.status] ?? 0) + 1;
      if (response.status >= 500) failures.push(`${response.status} ${method} ${path} as ${token} body=${String(body).slice(0, 200)} (run ${i}, seed ${seed})`);
    }
    if (process.env.HRVST_FUZZ_VERBOSE) console.log(statuses);
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    console.error = log;
    await new Promise((r) => server.close(r));
    delete process.env.HRVST_RATE_READS;
    delete process.env.HRVST_RATE_WRITES;
  }
  assert.deepEqual(failures.slice(0, 10), [], `${failures.length} requests failed; first errors: ${JSON.stringify(errors.slice(0, 3), null, 1).slice(0, 2000)}`);
});
