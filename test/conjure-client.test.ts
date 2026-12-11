import assert from "node:assert/strict";
import test from "node:test";
import { conjureRoutesFromEnv, createConjure, createConjureRoutes, formatForecast, parseConjureMention } from "../src/conjure/conjure.mjs";

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

test("CONJURE_URL must be https (http only on this machine) and carry no credentials, since the key goes with every call", () => {
  assert.throws(() => createConjure({ url: "http://conjure.example", key: "k" }), /https/);
  assert.throws(() => createConjure({ url: "https://u:p@conjure.example", key: "k" }), /CONJURE_PRODUCT_KEY/);
  assert.throws(() => createConjure({ url: "nope", key: "k" }), /valid URL/);
  assert.throws(() => createConjure({ url: "https://conjure.example", key: "" }), /key/);
  assert.ok(createConjure({ url: "http://127.0.0.1:8787/", key: "k" }));
});

test("a bad CONJURE_URL turns @conjure off (503) instead of stopping the server", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const routes = conjureRoutesFromEnv({ CONJURE_URL: "http://conjure.example", CONJURE_PRODUCT_KEY: "k" });
    const res = await routes(new Request("http://h/api/conjure", { method: "POST", body: "{}" }), { user: "ann" });
    assert.equal(res!.status, 503);
  } finally {
    console.warn = warn;
  }
});

test("wait polls until the forecast ends, reporting each new round once, and times out with a 504", async () => {
  const states = [{ status: "running", round: 1 }, { status: "running", round: 1 }, { status: "running", round: 2 }, { status: "done", round: 3, id: "p1" }];
  let i = 0;
  const conjure = createConjure({ url: "https://conjure.example", key: "k", pollMs: 1, fetch: async () => json(states[Math.min(i++, states.length - 1)]) });
  const seen: number[] = [];
  const done = await conjure.wait("p1", { onProgress: (p: any) => seen.push(p.round) });
  assert.equal(done.status, "done");
  assert.deepEqual(seen, [1, 2, 3]);
  const stuck = createConjure({ url: "https://conjure.example", key: "k", pollMs: 1, fetch: async () => json({ status: "running", round: 1 }) });
  await assert.rejects(stuck.wait("p1", { timeoutMs: 20 }), (e: any) => e.status === 504);
});

test("upstream errors keep their status and a short message; a non-JSON error body is kept as text", async () => {
  const conjure = createConjure({ url: "https://conjure.example", key: "k", fetch: async () => new Response("<html>gateway</html>", { status: 503 }) });
  await assert.rejects(conjure.health(), (e: any) => e.status === 503 && /gateway/.test(e.message));
});

test("mentions: the question after @conjure, or before it with no context; empty mention asks for a question", () => {
  assert.deepEqual(parseConjureMention("Notes here. @conjure: will it rain?"), { question: "will it rain?", context: "Notes here." });
  assert.deepEqual(parseConjureMention("Will we close Acme by March? @conjure"), { question: "Will we close Acme by March?", context: "" });
  assert.deepEqual(parseConjureMention("@conjure"), { question: "", context: "" });
  assert.equal(parseConjureMention("nothing"), null);
});

test("formatForecast: running, failed and finished forecasts read as plain text", () => {
  assert.match(formatForecast({ status: "running", question: "Q", round: 2, rounds: 5 }), /round 2 of 5/);
  assert.match(formatForecast({ status: "failed", error: "boom" }), /couldn't finish.*boom/);
  const text = formatForecast({ agents: 12, rounds: 5, poles: { for: "it closes" }, report: { outcome: "Likely", probability: 0.734, confidence: "medium", drivers: ["a", "b", "c", "d"], signals: ["s"] } } as any);
  assert.match(text, /73% likely that it closes \(medium confidence, 12 agents over 5 rounds\)/);
  assert.match(text, /Drivers: a; b; c\./);
  assert.match(text, /Watch: s\./);
});

test("routes: a ticket is bound to the person; another person or a forged ticket gets 404", async () => {
  const conjure = createConjure({
    url: "https://conjure.example",
    key: "k",
    fetch: async (url: any, init?: RequestInit) => (init?.method === "POST" ? json({ id: "p1", status: "running", round: 0, rounds: 3, question: "q" }) : json({ id: "p1", status: "running", round: 1, rounds: 3, question: "q" })),
  });
  const routes = createConjureRoutes({ conjure, secret: "s" });
  const started = await routes(new Request("http://h/api/conjure", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "@conjure will it work?" }) }), { user: "ann" });
  const body = await started!.json();
  assert.equal(body.mention, true);
  assert.match(body.ticket, /^p1\./);
  assert.equal((await routes(new Request(`http://h/api/conjure/${body.ticket}`), { user: "ann" }))!.status, 200);
  assert.equal((await routes(new Request(`http://h/api/conjure/${body.ticket}`), { user: "bob" }))!.status, 404);
  assert.equal((await routes(new Request("http://h/api/conjure/p1.forged"), { user: "ann" }))!.status, 404);
  assert.equal((await routes(new Request(`http://h/api/conjure/${body.ticket}`), {}))!.status, 401);
  assert.equal(await routes(new Request("http://h/api/elsewhere"), { user: "ann" }), null);
});
