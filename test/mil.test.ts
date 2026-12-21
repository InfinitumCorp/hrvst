import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { billingEnabled } from "../src/billing.ts";
import { milEdition } from "../src/mil/edition.ts";
import { ARGUS_SENSOR, argusCsv, argusJsonl, cotEvents, cotType, toArgusObservation } from "../src/mil/feed.ts";
import { dispatchMil } from "../src/mil/http.ts";
import { MIL_PAGE_CSP, milAsset } from "../src/mil/page.ts";
import { MilStore } from "../src/mil/store.ts";
import { createHrvstServer } from "../src/server.ts";

const NOW = Date.parse("2026-12-13T09:00:00.000Z");
const clock = () => NOW;

function report(store: MilStore, extra: Partial<Parameters<MilStore["record"]>[0]> = {}) {
  return store.record({
    owner: "cid:ada",
    callsign: "ZEBRA91",
    rawClass: "vehicle",
    note: "truck by the bridge, ivan@mail.ru",
    lat: 55.75583,
    lon: -77.04024,
    clientRef: "clientref01",
    ...extra,
  });
}

test("the MIL edition is off unless HRVST_EDITION is mil", () => {
  assert.equal(milEdition({}), false);
  assert.equal(milEdition({ HRVST_EDITION: "commercial" }), false);
  assert.equal(milEdition({ HRVST_EDITION: " MIL " }), true);
  assert.equal(billingEnabled({ HRVST_EDITION: "mil", HRVST_BILLING: "on" }), false);
});

test("a field report is snapped, filtered, and kept off the feed until release", () => {
  const store = new MilStore(undefined, clock);
  const first = report(store);
  assert.equal(first.created, true);
  assert.equal(first.observation.lat, 55.7558);
  assert.equal(first.observation.lon, -77.0402);
  assert.equal(first.observation.note, "truck by the bridge, [email]");
  assert.deepEqual(first.observation.redactions, ["email"]);
  assert.equal(first.observation.status, "held");
  assert.equal(first.observation.callsign, "ZEBRA91");
  const again = report(store);
  assert.equal(again.created, false);
  assert.equal(again.observation.id, first.observation.id);
  assert.equal(store.released().length, 0);

  store.release(first.observation.id);
  const rows = store.released().map((obs) => obs.id);
  assert.deepEqual(rows, [first.observation.id]);
  const feed = dispatchMil(store, {
    method: "GET",
    tail: ["feed", "argus"],
    query: new URLSearchParams(),
    body: {},
    caller: { kind: "service" },
  });
  assert.equal(feed.kind, "json");
  if (feed.kind !== "json") return;
  const body = feed.body as { sold: boolean; observations: Array<Record<string, unknown>> };
  assert.equal(body.sold, false);
  assert.equal(body.observations.length, 1);
  const row = body.observations[0]!;
  assert.equal(row.sensor, "HRVST-SOLDIER");
  assert.equal(row.raw_class, "vehicle");
  assert.equal(row.detection_id, first.observation.id);
  assert.equal(row.is_potential_threat, false);
  const packed = JSON.stringify(body);
  assert.equal(packed.includes("ZEBRA91"), false);
  assert.equal(packed.includes("cid:ada"), false);
  assert.equal(packed.includes("ivan@mail.ru"), false);

  const odin = dispatchMil(store, {
    method: "GET",
    tail: ["feed", "odin"],
    query: new URLSearchParams(),
    body: {},
    caller: { kind: "service" },
  });
  if (odin.kind !== "json") assert.fail("odin feed");
  const odinBody = odin.body as { omitted: string[]; observations: unknown[] };
  assert.ok(odinBody.omitted.includes("wearerPosition"));
  assert.ok(odinBody.omitted.includes("engagement"));
  assert.equal(JSON.stringify(odinBody).includes("ZEBRA91"), false);

  const csv = dispatchMil(store, {
    method: "GET",
    tail: ["feed", "argus.csv"],
    query: new URLSearchParams(),
    body: {},
    caller: { kind: "service" },
  });
  if (csv.kind !== "file") assert.fail("csv");
  assert.match(csv.body.split("\r\n")[0]!, /^detection_id,sensor,/);
  assert.match(csv.body, /HRVST-SOLDIER/);
  assert.equal(csv.body.includes("ZEBRA91"), false);

  const cot = dispatchMil(store, {
    method: "GET",
    tail: ["feed", "cot"],
    query: new URLSearchParams(),
    body: {},
    caller: { kind: "service" },
  });
  if (cot.kind !== "file") assert.fail("cot");
  assert.match(cot.body, /type="a-u-G-E-V"/);
  assert.match(cot.body, /how="h-g-i-g-o"/);
  assert.equal(cot.body.includes("ZEBRA91"), false);
  assert.equal(cotType("uas"), "a-u-A");
  assert.equal(cotType("friendly"), "a-f-G");
  assert.equal(cotType("person"), "a-u-G");

  store.hold(first.observation.id);
  assert.equal(store.released().length, 0);
});

test("a soldier cannot read another soldier's report or the feed", () => {
  const store = new MilStore(undefined, clock);
  const { observation } = report(store);
  assert.throws(() => store.release(observation.id, "cid:bob"), /own observation/);
  assert.throws(
    () => dispatchMil(store, { method: "GET", tail: ["feed", "argus"], query: new URLSearchParams(), body: {}, caller: { kind: "person", cid: "cid:ada" } }),
    /for services/,
  );
  const own = dispatchMil(store, { method: "GET", tail: ["observations"], query: new URLSearchParams(), body: {}, caller: { kind: "person", cid: "cid:bob" } });
  if (own.kind !== "json") assert.fail("list");
  assert.deepEqual((own.body as { observations: unknown[] }).observations, []);
});

test("notes that look like formulas are escaped on the ARGUS spreadsheet, and markup is escaped in CoT", () => {
  const store = new MilStore(undefined, clock);
  const { observation } = store.record({
    owner: "cid:ada",
    rawClass: "unknown",
    note: "=cmd()",
    lat: 1,
    lon: 2,
    clientRef: "formularef",
  });
  store.release(observation.id);
  const csv = dispatchMil(store, { method: "GET", tail: ["feed", "argus.csv"], query: new URLSearchParams(), body: {}, caller: { kind: "service" } });
  if (csv.kind !== "file") assert.fail("csv");
  assert.match(csv.body, /'=cmd\(\)/);
  const marked = store.record({ owner: "cid:ada", rawClass: "person", note: "<script>", lat: 1, lon: 2, clientRef: "markupref1" });
  store.release(marked.observation.id);
  const cot = dispatchMil(store, { method: "GET", tail: ["feed", "cot"], query: new URLSearchParams(), body: {}, caller: { kind: "service" } });
  if (cot.kind !== "file") assert.fail("cot");
  assert.match(cot.body, /&lt;script&gt;/);
  assert.equal(cot.body.includes("<script>"), false);
});

test("the field log reloads from its own file and refuses a damaged one", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    const { observation } = report(store, { clientRef: "persist001" });
    store.release(observation.id, "cid:ada");
    store.save();
    const loaded = new MilStore(file, clock);
    assert.equal(loaded.released()[0]?.id, observation.id);
    assert.equal(loaded.released()[0]?.callsign, "ZEBRA91");
    writeFileSync(file, "{");
    assert.throws(() => new MilStore(file, clock), /damaged/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the field log stops at 10000 reports", () => {
  const store = new MilStore(undefined, clock);
  for (let i = 0; i < 10_000; i++) {
    store.record({ owner: "cid:ada", lat: 1, lon: 2, rawClass: "unknown" });
  }
  assert.throws(() => store.record({ owner: "cid:ada", lat: 1, lon: 2 }), /full/);
});

const verify = async (t: string) => {
  if (t === "cid-token-ada") return { cid: "cid:ada" };
  if (t === "cid-token-bob") return { cid: "cid:bob" };
  return null;
};

function milEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HRVST_EDITION: "mil" };
  delete env.HRVST_MIL_DATA_FILE;
  return env;
}

async function withServer(env: NodeJS.ProcessEnv | undefined, run: (base: string) => Promise<void>) {
  const server = createHrvstServer("svc", verify, undefined, env ? { env } : undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("the commercial server does not expose the MIL edition", async () => {
  const env = { ...process.env };
  delete env.HRVST_EDITION;
  await withServer(env, async (base) => {
    assert.equal((await fetch(`${base}/mil`)).status, 404);
    assert.equal((await fetch(`${base}/v1/mil`, { headers: { authorization: "Bearer svc" } })).status, 404);
    const health = await (await fetch(`${base}/healthz`)).json();
    assert.equal(health.edition, undefined);
    assert.equal(health.product, "hrvst");
  });
});

test("a released field report feeds ARGUS and stays out of the commercial market", async () => {
  await withServer(milEnv(), async (base) => {
    const health = await (await fetch(`${base}/healthz`)).json();
    assert.equal(health.edition, "mil");
    assert.equal(health.billing, false);
    assert.equal(health.milStorage, "memory");
    const page = await fetch(`${base}/mil`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.match(await page.text(), /Field observation/);
    const script = await (await fetch(`${base}/mil/field.js`)).text();
    assert.equal(script.includes("innerHTML"), false);

    const ada = { authorization: "Bearer cid-token-ada", "content-type": "application/json" };
    const note = "ZEBRA-MIL-NOTE truck ivan@mail.ru";
    const created = await (await fetch(`${base}/v1/mil/observations`, {
      method: "POST",
      headers: ada,
      body: JSON.stringify({ class: "vehicle", lat: 55.75, lon: 37.62, note, callsign: "ZEBRA91", clientRef: "httpclient1" }),
    })).json();
    assert.equal(created.created, true);
    assert.equal(created.observation.status, "held");
    assert.equal(created.observation.note.includes("ivan@mail.ru"), false);
    const id = created.observation.id as string;

    const board = await (await fetch(`${base}/v1/board`, { headers: { authorization: "Bearer svc" } })).text();
    const market = await (await fetch(`${base}/v1/market`, { headers: { authorization: "Bearer svc" } })).text();
    assert.equal(board.includes(id), false);
    assert.equal(board.includes("ZEBRA-MIL-NOTE"), false);
    assert.equal(market.includes("ZEBRA-MIL-NOTE"), false);

    const heldFeed = await (await fetch(`${base}/v1/mil/feed/argus`, { headers: { authorization: "Bearer svc" } })).json();
    assert.deepEqual(heldFeed.observations, []);
    assert.equal((await fetch(`${base}/v1/mil/feed/argus`, { headers: ada })).status, 403);
    assert.equal((await fetch(`${base}/v1/mil/observations/${id}/release`, { method: "POST", headers: { authorization: "Bearer cid-token-bob", "content-type": "application/json" }, body: "{}" })).status, 403);

    assert.equal((await fetch(`${base}/v1/mil/observations/${id}/release`, { method: "POST", headers: ada, body: "{}" })).status, 200);
    const argus = await (await fetch(`${base}/v1/mil/feed/argus`, { headers: { authorization: "Bearer svc" } })).json();
    assert.equal(argus.sold, false);
    assert.equal(argus.observations[0].detection_id, id);
    assert.equal(argus.observations[0].sensor, "HRVST-SOLDIER");
    assert.equal(JSON.stringify(argus).includes("ZEBRA91"), false);
    const odin = await (await fetch(`${base}/v1/mil/feed/odin`, { headers: { authorization: "Bearer svc" } })).text();
    assert.equal(odin.includes("cid:ada"), false);
    assert.equal(odin.includes("ZEBRA91"), false);
    const csv = await (await fetch(`${base}/v1/mil/feed/argus.csv`, { headers: { authorization: "Bearer svc" } })).text();
    assert.match(csv, /^detection_id,sensor,/);
    assert.match(csv, /HRVST-SOLDIER/);

    assert.equal((await fetch(`${base}/v1/account/plan`, { headers: ada })).status, 404);
    const card = await (await fetch(`${base}/v1/mil`, { headers: ada })).json();
    assert.equal(card.tasking, false);
    assert.equal(card.sold, false);
  });
});

test("a saved MIL file round-trips the observation id", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-file-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    store.record({ owner: "cid:ada", lat: 10, lon: 20, rawClass: "friendly", clientRef: "roundtrip1" });
    store.save();
    const raw = readFileSync(file, "utf8");
    assert.equal(raw.includes("cid:ada"), true);
    assert.equal(JSON.parse(raw).version, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("toArgusObservation maps the report fields and does not carry the observer's identity", () => {
  const store = new MilStore(undefined, clock);
  const { observation: obs } = report(store);
  const out = toArgusObservation(obs);
  assert.equal(out.detection_id, obs.id);
  assert.equal(out.sensor, ARGUS_SENSOR);
  assert.equal(out.timestamp, obs.observedAt);
  assert.equal(out.raw_class, "vehicle");
  assert.equal(out.lat, obs.lat);
  assert.equal(out.lon, obs.lon);
  assert.equal(out.remarks, obs.note);
  const text = JSON.stringify(out);
  assert.ok(!text.includes("cid:ada") && !text.includes("ZEBRA91") && !text.includes("clientref01"));
  assert.ok(!text.includes("ivan@mail.ru"));
});

test("argusCsv keeps a negative longitude numeric, writes booleans, and guards a formula in remarks", () => {
  const obs = {
    detection_id: "obs1", sensor: "HRVST-SOLDIER" as const, timestamp: "2026-12-13T09:00:00.000Z",
    lat: 55.75583, lon: -77.04024, alt_m: 0, velocity_mps: 0, heading_deg: 90, raw_class: "vehicle" as const,
    confidence: 0.8, spectrum_anomaly: false, is_potential_threat: true, remarks: "=HYPERLINK(\"http://x\"), truck",
  };
  const lines = argusCsv([obs]).split("\r\n");
  assert.equal(lines[0], "detection_id,sensor,timestamp,lat,lon,alt_m,velocity_mps,heading_deg,raw_class,confidence,spectrum_anomaly,is_potential_threat,remarks");
  assert.equal(
    lines[1],
    'obs1,HRVST-SOLDIER,2026-12-13T09:00:00.000Z,55.75583,-77.04024,0,0,90,vehicle,0.8,false,true,"\'=HYPERLINK(""http://x""), truck"',
  );
  assert.equal(argusCsv([]), lines[0] + "\r\n");
});

test("argusJsonl writes one JSON object per line with a trailing newline, and nothing for no rows", () => {
  const obs = {
    detection_id: "obs1", sensor: "HRVST-SOLDIER" as const, timestamp: "2026-12-13T09:00:00.000Z",
    lat: 1, lon: -2, alt_m: 0, velocity_mps: 0, heading_deg: 0, raw_class: "person" as const,
    confidence: 0.5, spectrum_anomaly: false, is_potential_threat: false, remarks: "line\nbreak \"q\"",
  };
  const out = argusJsonl([obs, { ...obs, detection_id: "obs2" }]);
  assert.equal(out.endsWith("\n"), true);
  const lines = out.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]!), obs);
  assert.equal(JSON.parse(lines[1]!).detection_id, "obs2");
  assert.equal(argusJsonl([]), "");
});

test("cotType maps vehicle to the ground-equipment-vehicle atom", () => {
  assert.equal(cotType("vehicle"), "a-u-G-E-V");
});

test("cotType maps friendly, uas and every other class", () => {
  assert.equal(cotType("friendly"), "a-f-G");
  assert.equal(cotType("uas"), "a-u-A");
  for (const c of ["unknown", "person", "jammer", "anomalous"] as const) assert.equal(cotType(c), "a-u-G");
});

test("cotEvents sets stale six hours after the sighting, escapes attributes, and wraps no rows in an empty list", () => {
  const obs = {
    detection_id: "o\"1", sensor: "HRVST-SOLDIER" as const, timestamp: "2026-12-13T09:00:00.000Z",
    lat: 1.5, lon: -2.5, alt_m: 3, velocity_mps: 0, heading_deg: 0, raw_class: "uas" as const,
    confidence: 0.5, spectrum_anomaly: false, is_potential_threat: false, remarks: "",
  };
  const xml = cotEvents([obs]);
  assert.match(xml, /uid="o&quot;1"/);
  assert.match(xml, /type="a-u-A"/);
  assert.match(xml, /stale="2026-12-13T15:00:00.000Z"/);
  assert.match(xml, /<point lat="1.5" lon="-2.5" hae="3"/);
  assert.match(xml, /<remarks>uas<\/remarks>/);
  assert.equal(cotEvents([]), '<?xml version="1.0" encoding="UTF-8"?>\n<events></events>\n');
});

test("cotEvents drops control characters that are not legal in XML", () => {
  const obs = {
    detection_id: "o1", sensor: "HRVST-SOLDIER" as const, timestamp: "2026-12-13T09:00:00.000Z",
    lat: 1, lon: 2, alt_m: 3, velocity_mps: 0, heading_deg: 0, raw_class: "uas" as const,
    confidence: 0.5, spectrum_anomaly: false, is_potential_threat: false, remarks: "a\u0000b\u000bc\td\ne",
  };
  assert.match(cotEvents([obs]), /<remarks>uas: abc\td\ne<\/remarks>/);
});

test("cotEvents drops a lone surrogate but keeps a valid surrogate pair", () => {
  const obs = {
    detection_id: "o1", sensor: "HRVST-SOLDIER" as const, timestamp: "2026-12-13T09:00:00.000Z",
    lat: 1, lon: 2, alt_m: 3, velocity_mps: 0, heading_deg: 0, raw_class: "uas" as const,
    confidence: 0.5, spectrum_anomaly: false, is_potential_threat: false, remarks: "a\uD800b\uDC00c\u{1F680}",
  };
  assert.match(cotEvents([obs]), /<remarks>uas: abc\u{1F680}<\/remarks>/u);
});

test("milAsset serves only the four field files with their content types, and a locked-down CSP", () => {
  const page = milAsset("/mil");
  assert.equal(page?.type, "text/html; charset=utf-8");
  assert.deepEqual(milAsset("/mil/")?.body, page?.body);
  assert.equal(milAsset("/mil/field.js")?.type, "text/javascript; charset=utf-8");
  assert.equal(milAsset("/mil/field.css")?.type, "text/css; charset=utf-8");
  assert.ok((milAsset("/mil/field.js")?.body.length ?? 0) > 0);
  for (const p of ["/mil/store.ts", "/mil/../server.ts", "/mil/field.html", "/MIL", "/"]) assert.equal(milAsset(p), null, p);
  assert.match(MIL_PAGE_CSP, /default-src 'none'/);
  assert.match(MIL_PAGE_CSP, /frame-ancestors 'none'/);
  assert.doesNotMatch(MIL_PAGE_CSP, /unsafe-/);
});

function call(store: MilStore, method: string, tail: string[], opts: { query?: string; body?: Record<string, unknown>; caller?: Parameters<typeof dispatchMil>[1]["caller"] } = {}) {
  return dispatchMil(store, { method, tail, query: new URLSearchParams(opts.query ?? ""), body: opts.body ?? {}, caller: opts.caller ?? { kind: "service" } });
}

test("the feed rejects a bad since or limit and an unknown feed or deep path", () => {
  const store = new MilStore(undefined, clock);
  report(store);
  for (const q of ["since=not-a-time", "limit=0", "limit=501", "limit=1.5", "limit=abc"]) {
    assert.throws(() => call(store, "GET", ["feed", "argus"], { query: q }), (e: any) => e.status === 400, q);
  }
  assert.doesNotThrow(() => call(store, "GET", ["feed", "argus"], { query: "limit=500&since=2026-12-01T00:00:00Z" }));
  assert.throws(() => call(store, "GET", ["feed", "nope"]), (e: any) => e.status === 404);
  assert.throws(() => call(store, "GET", ["feed", "argus", "x", "y"]), (e: any) => e.status === 404);
});

test("a report body with a non-numeric, non-boolean or non-text field is refused", () => {
  const store = new MilStore(undefined, clock);
  const person = { kind: "person" as const, cid: "cid:ada" };
  const base = { class: "vehicle", lat: 55.75, lon: -77.04 };
  const post = (extra: Record<string, unknown>) => call(store, "POST", ["observations"], { caller: person, body: { ...base, ...extra } });
  assert.throws(() => post({ lat: "north" }), (e: any) => e.status === 400);
  assert.throws(() => post({ spectrumAnomaly: "yes" }), (e: any) => e.status === 400);
  assert.throws(() => post({ note: 42 }), (e: any) => e.status === 400);
  assert.throws(() => post({ owner: "cid:bob" }), (e: any) => e.status === 403);
  assert.throws(() => call(store, "POST", ["observations"], { body: base }), (e: any) => e.status === 400);
  const ok = post({ lat: "55.75", owner: "cid:ada" });
  assert.equal((ok as any).status, 201);
});

test("record validates time, ranges, owner and ids, and remove frees the clientRef", () => {
  const store = new MilStore(undefined, clock);
  const at = (ms: number) => new Date(NOW + ms).toISOString();
  const bad = (extra: Partial<Parameters<MilStore["record"]>[0]>, pattern: RegExp) =>
    assert.throws(() => store.record({ owner: "cid:ada", lat: 1, lon: 2, ...extra }), pattern);

  bad({ observedAt: at(3 * 60_000) }, /future/);
  bad({ observedAt: at(-8 * 86_400_000) }, /7 days/);
  bad({ observedAt: "not a time" }, /must be a time/);
  assert.equal(store.record({ owner: "cid:ada", lat: 1, lon: 2, observedAt: at(60_000) }).created, true);
  bad({ lat: 90.5 }, /lat must be/);
  bad({ lon: Number.NaN }, /lon must be/);
  bad({ confidence: 1.5 }, /confidence/);
  bad({ headingDeg: -1 }, /headingDeg/);
  bad({ rawClass: "tank" }, /class must be one of/);
  bad({ callsign: "-bad" }, /callsign/);
  bad({ clientRef: "short" }, /clientRef/);
  bad({ note: "x".repeat(501) }, /at most 500/);
  assert.throws(() => store.record({ owner: "escrow", lat: 1, lon: 2 }), /cannot act/);
  assert.throws(() => store.record({ owner: "  ", lat: 1, lon: 2 }), /owner is required/);

  const first = store.record({ owner: "cid:ada", lat: 1, lon: 2, clientRef: "dedupe-ref-1", headingDeg: 360 });
  assert.equal(first.observation.headingDeg, 0);
  const again = store.record({ owner: "cid:ada", lat: 9, lon: 9, clientRef: "dedupe-ref-1" });
  assert.equal(again.created, false);
  assert.equal(again.observation.id, first.observation.id);
  assert.equal(store.record({ owner: "cid:bob", lat: 1, lon: 2, clientRef: "dedupe-ref-1" }).created, true);

  assert.throws(() => store.remove(first.observation.id, "cid:bob"), /your own/);
  store.remove(first.observation.id, "cid:ada");
  assert.throws(() => store.release(first.observation.id), /not found/);
  assert.equal(store.record({ owner: "cid:ada", lat: 1, lon: 2, clientRef: "dedupe-ref-1" }).created, true);
});

test("released lists newest first, honours since and limit, and release/hold keep releasedAt consistent", () => {
  const store = new MilStore(undefined, clock);
  const at = (ms: number) => new Date(NOW + ms).toISOString();
  const make = (ms: number) => store.record({ owner: "cid:ada", lat: 1, lon: 2, observedAt: at(ms) }).observation;
  const old = make(-3 * 3_600_000);
  const mid = make(-2 * 3_600_000);
  const recent = make(-3_600_000);
  const heldOnly = make(-60_000);
  for (const obs of [old, mid, recent]) store.release(obs.id, "cid:ada");

  assert.deepEqual(store.released().map((o) => o.id), [recent.id, mid.id, old.id]);
  assert.deepEqual(store.released(at(-2 * 3_600_000)).map((o) => o.id), [recent.id, mid.id]);
  assert.deepEqual(store.released(undefined, 1).map((o) => o.id), [recent.id]);
  assert.equal(store.released("garbage").length, 3);

  const stamp = store.release(mid.id).releasedAt;
  assert.ok(stamp);
  assert.equal(store.release(mid.id).releasedAt, stamp);
  assert.equal(store.hold(mid.id).releasedAt, undefined);
  assert.equal(store.released().some((o) => o.id === mid.id), false);
  assert.equal(heldOnly.status, "held");
  assert.deepEqual(store.list("cid:ada", "held").map((o) => o.id), [mid.id, heldOnly.id]);
});

test("a saved report with an unparseable time reloads at the epoch instead of an invalid timestamp", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    const { observation } = report(store, { clientRef: "badtime001" });
    store.release(observation.id, "cid:ada");
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].observedAt = "not a time";
    saved.observations[0].createdAt = 42;
    writeFileSync(file, JSON.stringify(saved));
    const row = new MilStore(file, clock).released()[0];
    assert.equal(row?.observedAt, "1970-01-01T00:00:00.000Z");
    assert.equal(row?.createdAt, "1970-01-01T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cotEvents escapes markup in remarks so a note cannot inject XML elements", () => {
  const obs = {
    detection_id: "o1", sensor: "HRVST-SOLDIER" as const, timestamp: "2026-12-13T09:00:00.000Z",
    lat: 1, lon: 2, alt_m: 3, velocity_mps: 0, heading_deg: 0, raw_class: "person" as const,
    confidence: 0.5, spectrum_anomaly: false, is_potential_threat: false,
    remarks: "</remarks><event uid=\"x\"/>&'",
  };
  const xml = cotEvents([obs]);
  assert.match(xml, /<remarks>person: &lt;\/remarks&gt;&lt;event uid=&quot;x&quot;\/&gt;&amp;&apos;<\/remarks>/);
  assert.equal(xml.match(/<event /g)?.length, 1);
});

test("cotEvents emits one event per row in order, and an unparseable time still yields an ISO stale", () => {
  const base = {
    sensor: "HRVST-SOLDIER" as const, lat: 1, lon: 2, alt_m: 3, velocity_mps: 0, heading_deg: 0,
    raw_class: "friendly" as const, confidence: 0.5, spectrum_anomaly: false, is_potential_threat: false, remarks: "",
  };
  const xml = cotEvents([
    { ...base, detection_id: "a", timestamp: "2026-12-13T09:00:00.000Z" },
    { ...base, detection_id: "b", timestamp: "not a time" },
  ]);
  assert.equal(xml.match(/<event /g)?.length, 2);
  assert.ok(xml.indexOf('uid="a"') < xml.indexOf('uid="b"'));
  const stale = /uid="b"[^>]*stale="([^"]+)"/.exec(xml)?.[1];
  assert.ok(stale && !Number.isNaN(Date.parse(stale)) && new Date(stale).toISOString() === stale);
});

test("posting a report: a person cannot act as another cid, a service must name the owner, and a person cannot delete another's report", () => {
  const store = new MilStore(undefined, clock);
  const post = (caller: Parameters<typeof dispatchMil>[1]["caller"], body: Record<string, unknown>) =>
    dispatchMil(store, { method: "POST", tail: ["observations"], query: new URLSearchParams(), body, caller });
  const base = { class: "vehicle", lat: 55.7, lon: 37.6 };
  assert.throws(() => post({ kind: "person", cid: "cid:ada" }, { ...base, owner: "cid:bob" }), (e: any) => e.status === 403);
  assert.throws(() => post({ kind: "service" }, base), (e: any) => e.status === 400);
  assert.throws(() => post({ kind: "person" }, base), (e: any) => e.status === 400);
  const own = post({ kind: "person", cid: "cid:ada" }, { ...base, owner: "cid:ada" });
  if (own.kind !== "json") assert.fail("json");
  assert.equal(own.status, 201);
  const id = (own.body as { observation: { id: string } }).observation.id;
  assert.throws(
    () => dispatchMil(store, { method: "DELETE", tail: ["observations", id], query: new URLSearchParams(), body: {}, caller: { kind: "person", cid: "cid:bob" } }),
    /own observation/,
  );
  const viaService = post({ kind: "service" }, { ...base, owner: "cid:carl" });
  if (viaService.kind !== "json") assert.fail("json");
  assert.equal(viaService.status, 201);
});

test("the argus.jsonl feed route serves one released report per line as a downloadable file, and is service-only", () => {
  const store = new MilStore(undefined, clock);
  const { observation } = report(store);
  const held = call(store, "GET", ["feed", "argus.jsonl"]);
  assert.equal(held.kind, "file");
  if (held.kind === "file") assert.equal(held.body, "");
  store.release(observation.id, "cid:ada");
  const res = call(store, "GET", ["feed", "argus.jsonl"]);
  assert.equal(res.kind, "file");
  if (res.kind !== "file") return;
  assert.equal(res.contentType, "application/x-ndjson; charset=utf-8");
  assert.equal(res.filename, "hrvst-mil-argus.jsonl");
  assert.ok(res.body.endsWith("\n"));
  const lines = res.body.trimEnd().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]!).detection_id, observation.id);
  assert.throws(
    () => call(store, "GET", ["feed", "argus.jsonl"], { caller: { kind: "person", cid: "cid:ada" } }),
    (e: any) => e.status === 403,
  );
});

test("a saved report with a latitude or longitude out of range is refused as damaged", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, { clientRef: "range0001" });
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    for (const [key, bad] of [["lat", 91], ["lon", -181]] as const) {
      const copy = structuredClone(saved);
      copy.observations[0][key] = bad;
      writeFileSync(file, JSON.stringify(copy));
      assert.throws(() => new MilStore(file, clock), /damaged/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved report with out-of-range altitude, speed, heading or confidence reloads clamped", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, { clientRef: "clamp0001" });
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(saved.observations[0], { altM: 1e9, velocityMps: -5, headingDeg: 725, confidence: 7 });
    writeFileSync(file, JSON.stringify(saved));
    const row = new MilStore(file, clock).list()[0];
    assert.equal(row.altM, 20_000);
    assert.equal(row.velocityMps, 0);
    assert.equal(row.headingDeg, 5);
    assert.equal(row.confidence, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reloaded held report carries no releasedAt, and a released one always has a valid one", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, { clientRef: "rel00001" });
    report(store, { clientRef: "rel00002" });
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(saved.observations[0], { status: "held", releasedAt: "2020-01-01T00:00:00.000Z", callsign: 42 });
    Object.assign(saved.observations[1], { status: "released", releasedAt: "garbage" });
    writeFileSync(file, JSON.stringify(saved));
    const rows = new MilStore(file, clock).list();
    const held = rows.find((r) => r.status === "held")!;
    const rel = rows.find((r) => r.status === "released")!;
    assert.equal("releasedAt" in held, false);
    assert.equal("callsign" in held, false);
    assert.ok(Number.isFinite(Date.parse(rel.releasedAt!)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved field log with two reports sharing one id is refused as damaged", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, { clientRef: "dup00001" });
    report(store, { clientRef: "dup00002" });
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[1].id = saved.observations[0].id;
    writeFileSync(file, JSON.stringify(saved));
    assert.throws(() => new MilStore(file, clock), /damaged/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved field log with two reports sharing one owner and clientRef is refused as damaged", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, { clientRef: "ref00001" });
    report(store, { clientRef: "ref00002" });
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[1].clientRef = saved.observations[0].clientRef;
    saved.observations[1].owner = saved.observations[0].owner;
    writeFileSync(file, JSON.stringify(saved));
    assert.throws(() => new MilStore(file, clock), /damaged/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved note longer than the report limit reloads truncated to it", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, { clientRef: "note0001" });
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].note = "x".repeat(100_000);
    writeFileSync(file, JSON.stringify(saved));
    const again = new MilStore(file, clock);
    again.save();
    const after = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(after.observations[0].note.length, 500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved callsign or clientRef that breaks the report format reloads without it", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, { clientRef: "fmt00001" });
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(saved.observations[0], { callsign: "bad callsign!", clientRef: "x" });
    writeFileSync(file, JSON.stringify(saved));
    const again = new MilStore(file, clock);
    const row = again.list()[0] as Record<string, unknown>;
    assert.equal("callsign" in row, false);
    assert.equal("clientRef" in row, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved report with an empty, oversized or platform-reserved owner is refused as damaged", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    for (const owner of ["", "   ", "x".repeat(121), "escrow", "platform"]) {
      const copy = structuredClone(saved);
      copy.observations[0].owner = owner;
      writeFileSync(file, JSON.stringify(copy));
      assert.throws(() => new MilStore(file, clock), /damaged/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved report whose id is not one HRVST issues is refused as damaged", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    for (const id of ["", "obs1", "mil_xyz", "mil_" + "A".repeat(20)]) {
      const copy = structuredClone(saved);
      copy.observations[0].id = id;
      writeFileSync(file, JSON.stringify(copy));
      assert.throws(() => new MilStore(file, clock), /damaged/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved field log holding more reports than the log limit is refused as damaged", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const row = saved.observations[0];
    saved.observations = Array.from({ length: 10_001 }, (_, i) => ({ ...row, id: `mil_${i.toString(16).padStart(20, "0")}` }));
    writeFileSync(file, JSON.stringify(saved));
    assert.throws(() => new MilStore(file, clock), /damaged/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved note is privacy-filtered again when the field log is reloaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].note = "contact ivan@mail.ru at the gate";
    writeFileSync(file, JSON.stringify(saved));
    const [obs] = new MilStore(file, clock).list();
    assert.ok(!obs.note.includes("ivan@mail.ru"));
    assert.ok(obs.redactions.includes("email"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved note is filtered before it is cut, so a cut cannot leave part of an email behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].note = `${"x".repeat(490)} ivan@mail.ru`;
    writeFileSync(file, JSON.stringify(saved));
    const [obs] = new MilStore(file, clock).list();
    assert.ok(!obs.note.includes("ivan"));
    assert.ok(obs.note.length <= 500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved redaction label that is not a short word is dropped when the field log is reloaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].redactions = ["email", "x".repeat(10_000), "<script>alert(1)</script>"];
    writeFileSync(file, JSON.stringify(saved));
    const [obs] = new MilStore(file, clock).list();
    assert.deepEqual(obs.redactions, ["email"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved position is snapped to the report grid when the field log is reloaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].lat = 50.123456789;
    saved.observations[0].lon = -30.987654321;
    writeFileSync(file, JSON.stringify(saved));
    const [obs] = new MilStore(file, clock).list();
    assert.equal(obs.lat, 50.1235);
    assert.equal(obs.lon, -30.9877);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved altitude, speed and confidence are rounded to report precision when the field log is reloaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].altM = 120.456789;
    saved.observations[0].velocityMps = 12.3456;
    saved.observations[0].confidence = 0.123456;
    writeFileSync(file, JSON.stringify(saved));
    const [obs] = new MilStore(file, clock).list();
    assert.equal(obs.altM, 120.5);
    assert.equal(obs.velocityMps, 12.3);
    assert.equal(obs.confidence, 0.12);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved time is reloaded as canonical ISO so released reports sort correctly", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].observedAt = "2026-01-01T03:00:00+03:00";
    saved.observations[0].createdAt = "2026-01-01";
    writeFileSync(file, JSON.stringify(saved));
    const [obs] = new MilStore(file, clock).list();
    assert.equal(obs.observedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(obs.createdAt, "2026-01-01T00:00:00.000Z");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved owner is trimmed on reload so the owner can still act on the report", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    const { observation } = report(store, {});
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].owner = ` ${observation.owner} `;
    writeFileSync(file, JSON.stringify(saved));
    const reloaded = new MilStore(file, clock);
    assert.equal(reloaded.list()[0].owner, observation.owner);
    assert.equal(reloaded.release(observation.id, observation.owner).status, "released");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a released report with an unusable saved releasedAt reloads released at its creation time", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    const { observation } = report(store, {});
    store.release(observation.id);
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].releasedAt = "garbage";
    writeFileSync(file, JSON.stringify(saved));
    const rel = new MilStore(file, clock).list()[0];
    assert.equal(rel.status, "released");
    assert.equal(rel.releasedAt, rel.createdAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a released report whose saved releasedAt precedes its creation reloads released at its creation time", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    const { observation } = report(store, {});
    store.release(observation.id);
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].releasedAt = "1999-01-01T00:00:00.000Z";
    writeFileSync(file, JSON.stringify(saved));
    const rel = new MilStore(file, clock).list()[0];
    assert.equal(rel.releasedAt, rel.createdAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("released() treats a negative limit as zero rather than dropping the last rows", () => {
  const store = new MilStore(undefined, clock);
  for (const ref of ["limitref001", "limitref002", "limitref003"]) {
    const { observation } = report(store, { clientRef: ref });
    store.release(observation.id, "cid:ada");
  }
  assert.equal(store.released(undefined, -1).length, 0);
  assert.equal(store.released(undefined, 2).length, 2);
  assert.equal(store.released(undefined, 2.9).length, 2);
  assert.equal(store.released(undefined, Number.NaN).length, 3);
});

test("a saved callsign and clientRef with stray spaces reload trimmed so retries still dedupe", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    report(store, { callsign: "ALPHA", clientRef: "trimref0001" });
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].callsign = " ALPHA ";
    saved.observations[0].clientRef = " trimref0001 ";
    writeFileSync(file, JSON.stringify(saved));
    const reloaded = new MilStore(file, clock);
    const row = reloaded.list()[0];
    assert.equal(row.callsign, "ALPHA");
    assert.equal(row.clientRef, "trimref0001");
    assert.equal(report(reloaded, { callsign: "ALPHA", clientRef: "trimref0001" }).created, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved observedAt later than the report's creation reloads capped so it cannot pin the feed", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  const file = join(dir, "mil.json");
  try {
    const store = new MilStore(file, clock);
    const { observation } = report(store, { clientRef: "future0001" });
    store.release(observation.id);
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].observedAt = "2999-01-01T00:00:00.000Z";
    writeFileSync(file, JSON.stringify(saved));
    const row = new MilStore(file, clock).released()[0];
    assert.equal(row.observedAt, new Date(NOW + 2 * 60_000).toISOString());

    saved.observations[0].observedAt = new Date(NOW + 60_000).toISOString();
    writeFileSync(file, JSON.stringify(saved));
    assert.equal(new MilStore(file, clock).list()[0].observedAt, saved.observations[0].observedAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports seen at the same instant list newest-created first, whatever the file order", () => {
  let t = NOW;
  const store = new MilStore(undefined, () => t);
  const seen = new Date(NOW - 1000).toISOString();
  const ids: string[] = [];
  for (const ref of ["tiebreak-01", "tiebreak-02", "tiebreak-03"]) {
    t += 1000;
    const { observation } = report(store, { clientRef: ref, observedAt: seen });
    store.release(observation.id);
    ids.push(observation.id);
  }
  assert.deepEqual(store.released().map((o) => o.id), [...ids].reverse());
});

test("a stored note never exceeds the report limit even when filter tokens are longer than the text they replace", () => {
  const store = new MilStore();
  const note = "a@b.co ".repeat(71).slice(0, 500);
  const { observation } = store.record({ owner: "cid:ada", rawClass: "person", note, lat: 1, lon: 2 });
  assert.ok(observation.note.length <= 500);
  assert.ok(observation.note.startsWith("[email] [email]"));
});

test("a note cut to the limit never ends in half of a surrogate pair", () => {
  const store = new MilStore(undefined, clock);
  // The raw note fits, but "[email]" is longer than the address it replaces, so the filtered text runs one past the limit mid-emoji.
  const note = `${"a".repeat(490)} a@b.co 😀`;
  const { observation } = report(store, { note });
  assert.equal(observation.note, `${"a".repeat(490)} [email] `);
  assert.equal(observation.note.isWellFormed(), true);
});

test("a surrogate pair that ends exactly at the limit is kept whole", () => {
  const store = new MilStore(undefined, clock);
  const note = `${"a".repeat(498)}😀`;
  const { observation } = report(store, { note });
  assert.equal(observation.note, note);
  assert.equal(observation.note.length, 500);
});

test("a saved note that a reload cuts mid-pair drops the half pair", () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-mil-"));
  try {
    const file = join(dir, "mil.json");
    const store = new MilStore(file, clock);
    const { observation } = report(store);
    store.save();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    saved.observations[0].note = `${"a".repeat(499)}😀tail`;
    writeFileSync(file, JSON.stringify(saved));
    const loaded = new MilStore(file, clock);
    const note = loaded.list()[0].note;
    assert.equal(loaded.list()[0].id, observation.id);
    assert.equal(note, "a".repeat(499));
    assert.equal(note.isWellFormed(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
