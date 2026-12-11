import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, OBSERVED_MAX_AGE_MS } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";

const base = { owner: "cid:a", note: "Bin overflowing by the gate.", placeLabel: "Park gate", placeClass: "street" as const };

test("the same clientRef twice gives back the first capture, per owner", () => {
  const s = new HrvstBackend();
  const first = s.submitCapture({ ...base, clientRef: "dev-0001-abcd" });
  const again = s.submitCapture({ ...base, note: "A retry with different words.", clientRef: "dev-0001-abcd" });
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.capture.id, first.capture.id);
  assert.equal(s.captures.size, 1);
  assert.equal(s.submitCapture({ ...base, owner: "cid:b", clientRef: "dev-0001-abcd" }).created, true, "another person's ref is theirs");
  assert.equal(s.submitCapture(base).created, true, "no ref, no check");
  for (const bad of ["short", "has space here", "x".repeat(65), 42 as never]) assert.throws(() => s.submitCapture({ ...base, clientRef: bad }), /clientRef must be/);
});

test("a retry is found without scanning every capture, still after a restart, and not once the capture was erased", () => {
  const s = new HrvstBackend();
  for (let i = 0; i < 20_000; i++) s.submitCapture({ ...base, note: `Note ${i}`, clientRef: `dev-${String(i).padStart(8, "0")}` });
  let scans = 0;
  const values = s.captures.values.bind(s.captures);
  s.captures.values = () => (scans++, values());
  for (let i = 0; i < 2_000; i++) assert.equal(s.submitCapture({ ...base, clientRef: `dev-${String(i * 10).padStart(8, "0")}` }).created, false);
  assert.equal(scans, 0, "2,000 retries over 20,000 captures walk none of them");
  assert.equal(s.captures.size, 20_000);

  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  const first = back.submitCapture({ ...base, clientRef: "dev-00000007" });
  assert.equal(first.created, false, "the index is rebuilt from the saved captures");
  back.eraseAccount("cid:a");
  assert.equal(back.submitCapture({ ...base, clientRef: "dev-00000007" }).created, true, "an erased capture is not handed back");
});

test("observedAt: kept to the minute, at most 7 days back, not in the future; it travels to the listing", () => {
  const s = new HrvstBackend();
  const now = Date.parse("2026-11-28T16:00:00Z");
  const { capture } = s.submitCapture({ ...base, observedAt: "2026-11-27T09:41:37.512Z" }, now);
  assert.equal(capture.observedAt, "2026-11-27T09:41:00.000Z");
  assert.throws(() => s.submitCapture({ ...base, observedAt: "2026-11-28T16:10:00Z" }, now), /in the future/);
  const skewed = s.submitCapture({ ...base, observedAt: "2026-11-28T16:04:00Z" }, now);
  assert.equal(skewed.capture.observedAt, undefined, "a few minutes of clock skew is fine, and the time adds nothing");
  assert.equal(s.submitCapture({ ...base, observedAt: "2026-11-28T15:59:10Z" }, now).capture.observedAt, undefined, "sent at once: capturedAt says it");
  assert.throws(() => s.submitCapture({ ...base, observedAt: new Date(now - OBSERVED_MAX_AGE_MS - 60_000).toISOString() }, now), /more than 7 days/);
  assert.throws(() => s.submitCapture({ ...base, observedAt: "yesterday-ish" }, now), /date and time/);

  const packet = s.refine(capture.id).packet!;
  s.decide(packet.id, "list", 10);
  assert.equal(packet.observedAt, "2026-11-27T09:41:00.000Z");
  assert.equal(s.market().find((l) => l.id === packet.id)!.observedAt, "2026-11-27T09:41:00.000Z");
  assert.ok(s.verifyChain().ok, "the time is not part of the proof");
});

test("erasing drops the clientRef; a restart keeps both fields", () => {
  const s = new HrvstBackend();
  const { capture } = s.submitCapture({ ...base, clientRef: "dev-0002-abcd", observedAt: new Date(Date.now() - 3_600_000).toISOString() });
  const back = HrvstBackend.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
  assert.equal(back.captures.get(capture.id)!.clientRef, "dev-0002-abcd");
  assert.ok(back.captures.get(capture.id)!.observedAt);
  s.eraseAccount("cid:a");
  assert.equal(s.captures.get(capture.id)!.clientRef, undefined);
});

test("POST /v1/captures: 201 the first time, 200 with the same capture on a resend", async () => {
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/captures`;
  const send = (body: unknown) => fetch(url, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const body = { ...base, owner: "cid:offline", clientRef: "ab12cd34ef56", observedAt: new Date(Date.now() - 3_600_000).toISOString() };
    const one = await send(body);
    const two = await send(body);
    assert.deepEqual([one.status, two.status], [201, 200]);
    assert.equal((await one.json()).id, (await two.json()).id);
    assert.equal((await send({ ...body, clientRef: "nope" })).status, 400);
    assert.equal((await send({ ...body, clientRef: "zz12cd34ef56", observedAt: "2001-01-01T00:00:00Z" })).status, 400);
    // null is "not given", as for area, not a bad clientRef or time.
    const plain = await send({ ...base, owner: "cid:offline", note: "Bench broken by the pond.", clientRef: null, observedAt: null, area: null });
    assert.equal(plain.status, 201);
    const got = await plain.json();
    assert.equal(got.clientRef, undefined);
    assert.equal(got.observedAt, undefined);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
