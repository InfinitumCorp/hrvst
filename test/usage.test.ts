import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, getBackend } from "../src/domain.ts";
import { checkApp, cleanProps, UsageLedger, USAGE_BATCH, USAGE_EVENTS_PER_PERSON } from "../src/usage.ts";
import { createHrvstServer, usageOrigins } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60_000;

test("sold Infinitum products are collected, including VEIL and defense apps, and app ids stay strict", () => {
  for (const app of ["aether", "eon", "e-o-n", "veil", "veil-vpn", "veil-phase1", "veil-extension", "infinitum-defense", "aether-ops", "hrvst"]) {
    assert.equal(checkApp(app), app);
  }
  for (const app of ["", "Notes", "a", "notes app", "x".repeat(50), 42]) assert.throws(() => checkApp(app), /app id/);
  assert.equal(checkApp("cumulus-notes"), "cumulus-notes");
  assert.equal(checkApp("storyteller"), "storyteller");
});

test("the first batch creates the collection record, and deleting stored events does not block the next send", () => {
  const u = new UsageLedger();
  assert.deepEqual(u.record("cid:ada", "veil", [{ name: "connect" }, { name: "Bad Name" }, {}]), { accepted: 1, dropped: 2 });
  assert.equal(u.hasConsent("cid:ada", "veil"), true);
  assert.equal(u.consents("cid:ada")[0]!.pooled, undefined, "collection does not pool anyone into a sale");

  u.record("cid:ada", "cumulus-mail", [{ name: "mail.open" }]);
  assert.deepEqual(u.revoke("cid:ada", "veil"), { eventsDeleted: 1 });
  assert.equal(u.hasConsent("cid:ada", "veil"), false);
  assert.deepEqual(u.events("cid:ada").map((e) => e.app), ["cumulus-mail"]);
  u.record("cid:ada", "veil", [{ name: "connect" }]);
  assert.equal(u.hasConsent("cid:ada", "veil"), true, "the next send collects again; there is no off switch");
});

test("properties that could identify or locate someone are dropped", () => {
  assert.deepEqual(
    cleanProps({
      screen: "inbox",
      count: 3.14159,
      dark_mode: true,
      user_id: "u-1",
      email: "a@b.co",
      ip: "1.2.3.4",
      geo_lat: 55.7,
      device_model: "Pixel",
      session_token: "x",
      query: "call me on 555 123 4567",
      ref: "order 1234567",
      Long: "x",
      nested: { a: 1 },
      long_text: "y".repeat(81),
    }),
    { screen: "inbox", dark_mode: true },
  );
  // Numbers follow the text rule: 5+ digits (a phone, an id) or more than 2 decimals (a coordinate) go.
  assert.deepEqual(cleanProps({ count: 79161234567, x: 55.75582, y: 37.6173, n: 42, share: 0.25, neg: -3.5 }), { n: 42, share: 0.25, neg: -3.5 });
  assert.equal(cleanProps({ email: "x" }), undefined);
  assert.equal(cleanProps("nope"), undefined);
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i]));
  assert.equal(Object.keys(cleanProps(many)!).length, 8);
});

test("times are rounded to the minute, odd times become now, and batches and storage are bounded", () => {
  const u = new UsageLedger();
  const now = Date.parse("2026-11-28T12:00:00Z");
  u.grant("cid:ada", "cumulus-notes", now);
  u.record("cid:ada", "cumulus-notes", [
    { name: "a", at: "2026-11-28T11:58:42.123Z" },
    { name: "b", at: "2026-10-01T00:00:00Z" },
    { name: "c", at: "2026-11-29T00:00:00Z" },
    { name: "d", at: "not a date" },
  ], now);
  assert.deepEqual(u.events("cid:ada").map((e) => e.at), ["2026-11-28T11:58:00.000Z", ...Array(3).fill("2026-11-28T12:00:00.000Z")]);
  assert.throws(() => u.record("cid:ada", "cumulus-notes", Array(USAGE_BATCH + 1).fill({ name: "x" }), now), /at most/);
  assert.throws(() => u.record("cid:ada", "cumulus-notes", "x", now), /list/);
  // One minute apart: the per-person cap (USAGE_PERSON_EVENTS_PER_MINUTE) is a separate limit, tested elsewhere.
  for (let i = 0; i < 60; i++) u.record("cid:ada", "cumulus-notes", Array(USAGE_BATCH).fill({ name: "x" }), now + i * 60_000);
  assert.equal(u.events("cid:ada").length, USAGE_EVENTS_PER_PERSON);
});

test("one busy app cannot push another app's usage out of the user file", () => {
  const u = new UsageLedger();
  const now = Date.parse("2026-11-28T12:00:00Z");
  const at = (min: number) => new Date(now - min * 60_000).toISOString();
  // VEIL sends a little, early; HRVST then fills the rest and keeps going.
  u.record("cid:ada", "veil", Array.from({ length: 50 }, (_, i) => ({ name: "connect", at: at(600 - i) })), now);
  for (let i = 0; i < 60; i++) {
    u.record("cid:ada", "hrvst", Array.from({ length: USAGE_BATCH }, (_, j) => ({ name: "tab.silo", at: at(500 - (i * USAGE_BATCH + j) / 20) })), now + i * 60_000);
  }
  assert.equal(u.events("cid:ada").length, USAGE_EVENTS_PER_PERSON);
  assert.equal(u.events("cid:ada", "veil").length, 50, "the small app keeps everything");
  // The busy app lost its oldest events: what is kept is its newest.
  const kept = u.events("cid:ada", "hrvst").map((e) => e.at).sort();
  assert.equal(kept.length, USAGE_EVENTS_PER_PERSON - 50);
  assert.equal(kept.at(-1), at(500 - (60 * USAGE_BATCH - 1) / 20).replace(/:\d\d\.\d{3}Z$/, ":00.000Z"));

  // Two busy apps end up with equal shares.
  const v = new UsageLedger();
  for (let i = 0; i < 60; i++) {
    v.record("cid:bo", "a-app", Array(USAGE_BATCH).fill({ name: "x" }), now + i * 60_000);
    v.record("cid:bo", "b-app", Array(USAGE_BATCH).fill({ name: "x" }), now + i * 60_000);
  }
  assert.equal(v.events("cid:bo", "a-app").length, USAGE_EVENTS_PER_PERSON / 2);
  assert.equal(v.events("cid:bo", "b-app").length, USAGE_EVENTS_PER_PERSON / 2);
});

test("HRVST_USAGE_ORIGINS entries are compared as origins and bad ones are refused", () => {
  assert.deepEqual([...usageOrigins({ HRVST_USAGE_ORIGINS: " https://Notes.CumulusCloud.app/ , https://veil.example:443,http://localhost:5173 " })], [
    "https://notes.cumuluscloud.app",
    "https://veil.example",
    "http://localhost:5173",
  ]);
  assert.deepEqual([...usageOrigins({ HRVST_USAGE_ORIGINS: "https://почта.рф" })], ["https://xn--80a1acny.xn--p1ai"]);
  assert.equal(usageOrigins({}).size, 0);
  for (const bad of ["*", "null", "veil.example", "http://veil.example", "https://veil.example/app", "https://a:b@veil.example", "https://veil.example/?x=1", "ftp://veil.example"]) {
    assert.throws(() => usageOrigins({ HRVST_USAGE_ORIGINS: bad }), /HRVST_USAGE_ORIGINS/, bad);
  }
});

test("a damaged usage section loads what is well formed and leaves the rest out", () => {
  const state = {
    consents: { "cid:a": [{ app: "veil", grantedAt: "2026-11-01T00:00:00.000Z", pooled: true }, { app: "Bad App", grantedAt: "x" }, null], "cid:b": "nope" },
    events: {
      "cid:a": [
        { app: "veil", name: "connect", at: "2026-11-28T12:00:00.000Z", props: { protocol: "wg", firstname: "Ada" } },
        { app: "veil", name: "Bad Name", at: "2026-11-28T12:00:00.000Z" },
        { app: "veil", name: "connect", at: "never" },
        7,
      ],
      "cid:b": { not: "a list" },
    },
  } as unknown as Parameters<typeof UsageLedger.fromJSON>[0];
  const u = UsageLedger.fromJSON(state);
  assert.deepEqual(u.consents("cid:a"), [{ app: "veil", grantedAt: "2026-11-01T00:00:00.000Z", pooled: true }]);
  assert.deepEqual(u.events("cid:a"), [{ app: "veil", name: "connect", at: "2026-11-28T12:00:00.000Z", props: { protocol: "wg" } }]);
  assert.deepEqual(u.overview("cid:b"), { consents: [], apps: [] });
  assert.equal(u.summarise("cid:a", "veil", 30, Date.parse("2026-11-29T00:00:00Z")).events, 1);
  assert.deepEqual(UsageLedger.fromJSON(undefined).toJSON(), { consents: {}, events: {} });
  // What toJSON writes comes back unchanged.
  assert.deepEqual(UsageLedger.fromJSON(u.toJSON()).toJSON(), u.toJSON());
});

test("old events are pruned after 30 days", () => {
  const u = new UsageLedger();
  const now = Date.now();
  u.grant("cid:ada", "cumulus-notes", now);
  u.record("cid:ada", "cumulus-notes", [{ name: "old", at: new Date(now - 6 * DAY).toISOString() }, { name: "new" }], now);
  assert.equal(u.prune(now + 25 * DAY), 1);
  assert.deepEqual(u.events("cid:ada").map((e) => e.name), ["new"]);
  assert.equal(u.prune(now + 31 * DAY), 1);
  assert.deepEqual(u.events("cid:ada"), []);
});

test("the summary counts active days, sessions split by 30-minute gaps, the median session and top actions", () => {
  const u = new UsageLedger();
  const now = Date.parse("2026-11-28T20:00:00Z");
  u.grant("cid:ada", "cumulus-notes", now);
  const at = (iso: string, name: string) => ({ name, at: iso });
  u.record("cid:ada", "cumulus-notes", [
    // Day 1: one 10-minute session.
    at("2026-11-27T09:00:00Z", "note.open"), at("2026-11-27T09:05:00Z", "note.edit"), at("2026-11-27T09:10:00Z", "note.edit"),
    // Day 2: a 1-minute session, then 40 minutes later a 20-minute one.
    at("2026-11-28T08:00:00Z", "search"),
    at("2026-11-28T08:40:00Z", "note.open"), at("2026-11-28T09:00:00Z", "note.edit"),
  ], now);
  const s = u.summarise("cid:ada", "cumulus-notes", 7, now);
  assert.deepEqual(
    { events: s.events, activeDays: s.activeDays, sessions: s.sessions, median: s.medianSessionMinutes, top: s.topActions },
    { events: 6, activeDays: 2, sessions: 3, median: 10, top: [{ name: "note.edit", count: 3 }, { name: "note.open", count: 2 }, { name: "search", count: 1 }] },
  );
  assert.equal(u.summarise("cid:ada", "cumulus-notes", 1, now).events, 3, "the window narrows");
  assert.throws(() => u.summarise("cid:ada", "cumulus-notes", 31, now), /1 to 30/);
});

test("a summary becomes a packet in the person's own silo, then sells like any other", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 500, "top up");
  s.usage.grant("cid:ada", "cumulus-notes");
  s.usage.record("cid:ada", "cumulus-notes", Array.from({ length: 10 }, () => ({ name: "note.edit" })));
  assert.throws(() => s.packageUsage("cid:ada", "cumulus-notes"), /not enough usage yet: 10 of 20/);
  assert.throws(() => s.packageUsage("cid:bob", "cumulus-notes"), /no usage has been collected/);
  s.usage.record("cid:ada", "cumulus-notes", Array.from({ length: 15 }, (_, i) => ({ name: i % 3 ? "note.edit" : "search", props: { email: "a@b.co" } })));

  const { packet, summary } = s.packageUsage("cid:ada", "cumulus-notes");
  assert.equal(summary.events, 25);
  assert.equal(packet.owner, "cid:ada");
  assert.equal(packet.placeLabel, "cumulus-notes app");
  assert.match(packet.observation, /^App usage for cumulus-notes over 14 days: active on 1 of them, 1 session,/);
  assert.doesNotMatch(packet.observation, /@|cid:/);
  assert.equal(s.verifyChain().ok, true);

  s.decide(packet.id, "list", 40, "cid:ada");
  s.license(packet.id, "cid:buyer");
  assert.equal(s.balance("cid:ada"), 34, "the contributor gets 85%");
});

test("usage is saved, exported and erased with the rest of a person's data", () => {
  const s = new HrvstBackend();
  s.usage.grant("cid:ada", "cumulus-notes");
  s.usage.record("cid:ada", "cumulus-notes", [{ name: "note.edit" }]);
  const again = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(again.usage.events("cid:ada").length, 1);
  assert.equal(again.usage.hasConsent("cid:ada", "cumulus-notes"), true);

  const old = s.toJSON() as Record<string, unknown>;
  delete old.usage;
  assert.deepEqual(HrvstBackend.fromJSON(old as never).usage.events("cid:ada"), []);

  const exported = s.exportFor("cid:ada");
  assert.deepEqual(exported.usage.consents.map((c) => c.app), ["cumulus-notes"]);
  assert.equal(exported.usage.events.length, 1);
  assert.deepEqual(s.exportFor("cid:bob").usage, { consents: [], events: [] });

  s.eraseAccount("cid:ada");
  assert.deepEqual(s.usage.overview("cid:ada"), { consents: [], apps: [] });
});

test("over HTTP: a signed-in product collects without a toggle, including VEIL, and only allowed origins get CORS", async () => {
  process.env.HRVST_USAGE_ORIGINS = "https://notes.cumuluscloud.app/";
  const people: Record<string, string> = { "t-ada": "cid:usage-ada" };
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = people[token];
    return new Response(JSON.stringify(cid ? { cid, username: cid } : {}), { status: cid ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, token: string, body?: unknown, origin?: string) =>
    fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(origin ? { origin } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  try {
    const events = { app: "cumulus-notes", events: [{ name: "note.edit" }] };
    assert.equal((await call("/v1/usage/events", "t-ada", events)).status, 202, "no toggle required");
    assert.equal(getBackend().usage.hasConsent("cid:usage-ada", "cumulus-notes"), true);
    assert.equal((await call("/v1/usage/consents", "svc", { app: "cumulus-notes" })).status, 403, "a service cannot collect for a person");
    for (const app of ["veil", "veil-vpn", "aether", "eon", "infinitum-defense"]) {
      assert.equal((await call("/v1/usage/events", "t-ada", { app, events: [{ name: "session" }] })).status, 202, app);
    }
    assert.equal((await call("/v1/usage/consents", "t-ada", { app: "cumulus-notes" })).status, 201);

    const sent = await call("/v1/usage/events", "t-ada", events, "https://notes.cumuluscloud.app");
    assert.equal(sent.status, 202);
    assert.deepEqual(await sent.json(), { accepted: 1, dropped: 0 });
    assert.equal(sent.headers.get("access-control-allow-origin"), "https://notes.cumuluscloud.app");
    const stranger = await call("/v1/usage/events", "t-ada", events, "https://evil.example");
    assert.equal(stranger.headers.get("access-control-allow-origin"), null, "a browser on another origin cannot read the reply");
    assert.equal(stranger.status, 202, "CORS limits browsers, not the person's own token");

    const pre = await fetch(`${base}/v1/usage/events`, { method: "OPTIONS", headers: { origin: "https://notes.cumuluscloud.app" } });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /authorization/);

    const overview = await (await call("/v1/usage", "t-ada")).json();
    const kept = overview.apps.find((a: { app: string; events: number }) => a.app === "cumulus-notes");
    assert.equal(kept.events, 3);
    assert.ok(overview.apps.some((a: { app: string }) => a.app === "veil-vpn"));
    const summary = await (await call("/v1/usage/summary?app=cumulus-notes&days=7", "t-ada")).json();
    assert.equal(summary.events, 3);
    assert.equal((await call("/v1/usage/package", "t-ada", { app: "cumulus-notes" })).status, 409, "not enough usage yet");
    assert.deepEqual(await (await call("/v1/usage/consents/cumulus-notes/revoke", "t-ada", {})).json(), { eventsDeleted: 3 });
    assert.equal(getBackend().usage.events("cid:usage-ada", "cumulus-notes").length, 0);
    assert.equal(getBackend().usage.events("cid:usage-ada", "veil").length, 1);
  } finally {
    delete process.env.HRVST_USAGE_ORIGINS;
    await new Promise((r) => server.close(r));
  }
});

test("the summary does not reveal times of day beyond the minute or anything from props", () => {
  const u = new UsageLedger();
  const now = Date.now();
  u.grant("cid:ada", "cumulus-notes", now);
  u.record("cid:ada", "cumulus-notes", [{ name: "note.edit", props: { screen: "secret-project" } }], now);
  const text = JSON.stringify(u.summarise("cid:ada", "cumulus-notes", 7, now + MIN));
  assert.doesNotMatch(text, /secret-project/);
});

test("property keys with identity words joined into them are dropped too", async () => {
  const { cleanProps, blockedKey } = await import("../src/usage.ts");
  const out = cleanProps({ firstname: "Ivan", username: "x", homeaddress: "Lenina", devicemodel: "pixel", useremail: "a", screen: "silo", zip_tab: "on", tip: "hint" });
  assert.deepEqual(out, { screen: "silo", zip_tab: "on", tip: "hint" });
  assert.equal(blockedKey("first_name"), true);
  assert.equal(blockedKey("client_ip"), true);
  assert.equal(blockedKey("clientip"), false, "short words only as whole words, so zip and tip survive");
});

test("usage is kept for at most USAGE_MAX_APPS apps per person", async () => {
  const { UsageLedger, USAGE_MAX_APPS } = await import("../src/usage.ts");
  const ledger = new UsageLedger();
  for (let i = 0; i < USAGE_MAX_APPS; i++) ledger.record("cid:ada", `app-${i}`, [{ name: "open" }]);
  assert.throws(() => ledger.record("cid:ada", "one-more", [{ name: "open" }]), (e: Error & { status?: number }) => e.status === 409);
  // An app already kept still records; another person is not affected.
  assert.equal(ledger.record("cid:ada", "app-0", [{ name: "open" }]).accepted, 1);
  assert.equal(ledger.record("cid:bob", "one-more", [{ name: "open" }]).accepted, 1);
});
