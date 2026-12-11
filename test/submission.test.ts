import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { HrvstBackend, getBackend } from "../src/domain.ts";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";

function submitted(s: HrvstBackend) {
  s.credit("cid:buyer", 500, "top up");
  const m = s.postMission({ buyer: "cid:buyer", title: "Ramps", brief: "", rewardCredits: 40, placeClass: "street" });
  s.claimMission(m.id, "cid:field");
  const cap = s.capture({ owner: "cid:field", note: "Kerb ramp missing at the north crossing.", placeLabel: "North crossing", placeClass: "street" });
  const packet = s.refine(cap.id).packet!;
  s.decide(packet.id, "keep");
  s.submitMission(m.id, packet.id, "cid:field");
  return { m, packet };
}

test("the buyer previews a submission without seeing the observation", () => {
  const s = new HrvstBackend();
  const { m, packet } = submitted(s);
  const preview = s.submissionPreview(m.id, "cid:buyer");
  assert.deepEqual(preview, {
    missionId: m.id,
    placeLabel: "North crossing",
    quality: packet.quality,
    permittedUses: ["inspection", "research"],
    createdAt: packet.createdAt,
    rejectedBefore: 0,
    answered: 0,
    questions: 0,
  });
  assert.equal(JSON.stringify(preview).includes("Kerb ramp"), false);
  assert.throws(() => s.submissionPreview(m.id, "cid:field"), /buyer/);
  assert.throws(() => s.submissionPreview(m.id, "cid:stranger"), /buyer/);

  s.rejectMission(m.id, "cid:buyer");
  assert.throws(() => s.submissionPreview(m.id, "cid:buyer"), /no submission/);
});

test("GET /v1/missions/:id/submission answers only the buyer", async () => {
  const people: Record<string, string> = { "t-buyer": "cid:buyer", "t-field": "cid:field" };
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = people[token];
    return new Response(JSON.stringify(cid ? { cid, username: cid } : {}), { status: cid ? 200 : 401 });
  });
  const { m } = submitted(getBackend());
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const get = (token: string) => fetch(`${base}/v1/missions/${m.id}/submission`, { headers: { authorization: `Bearer ${token}` } });
    const ok = await get("t-buyer");
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).placeLabel, "North crossing");
    assert.equal((await get("t-field")).status, 403);

    // Replies to mission actions name nobody else either.
    const other = getBackend().postMission({ buyer: "cid:buyer", title: "Benches", brief: "", rewardCredits: 10, placeClass: "street" });
    const claim = await fetch(`${base}/v1/missions/${other.id}/claim`, { method: "POST", headers: { authorization: "Bearer t-field", "content-type": "application/json" }, body: "{}" });
    assert.equal(claim.status, 200);
    const claimed = await claim.json();
    assert.deepEqual([claimed.buyer, claimed.claimer], ["anonymous", "cid:field"]);
    const svc = await fetch(`${base}/v1/missions/${other.id}/release`, { method: "POST", headers: { authorization: "Bearer svc", "content-type": "application/json" }, body: "{}" });
    assert.equal((await svc.json()).buyer, "cid:buyer", "a service still sees everything");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

function escrowed(s: HrvstBackend) {
  s.credit("cid:buyer", 500, "top up");
  const m = s.postMission({ buyer: "cid:buyer", title: "Signal", brief: "", rewardCredits: 60, placeClass: "street" });
  s.claimMission(m.id, "cid:field");
  const cap = s.capture({ owner: "cid:field", note: "District line down, three trains held.", placeLabel: "Junction", placeClass: "street" });
  const packet = s.refine(cap.id).packet!;
  s.decide(packet.id, "keep");
  s.submitMission(m.id, packet.id, "cid:field");
  return { m, packet };
}

test("accept refrains after the contributor deletes the submitted packet", () => {
  const s = new HrvstBackend();
  const { m, packet } = escrowed(s);
  const escrowBefore = s.balance("escrow");
  const workerBefore = s.balance("cid:field");
  s.decide(packet.id, "delete");
  assert.equal(packet.status, "retired");
  assert.equal(packet.observation, "", "delete wipes the words");
  assert.throws(() => s.acceptMission(m.id, "cid:buyer"), /deleted or expired/);
  assert.equal(s.grants.some((g) => g.terms === `mission:${m.id}`), false, "no grant for an erased delivery");
  assert.equal(s.balance("escrow"), escrowBefore, "escrow is untouched");
  assert.equal(s.balance("cid:field"), workerBefore, "the contributor is not paid");
  // The buyer still holds the reward and can reopen the mission with a fresh submission.
  const reopened = s.rejectMission(m.id, "cid:buyer");
  assert.equal(reopened.status, "open");
  assert.equal(s.balance("escrow"), escrowBefore, "reward stays in escrow through rejection");
});

test("accept refrains after the submitted packet lapsed past expiry", () => {
  const s = new HrvstBackend();
  const { m, packet } = escrowed(s);
  packet.expiresAt = new Date(Date.now() - 1000).toISOString();
  s.sweep();
  assert.equal(packet.status, "retired");
  const escrowBefore = s.balance("escrow");
  const buyerBefore = s.balance("cid:buyer");
  assert.throws(() => s.acceptMission(m.id, "cid:buyer"), /deleted or expired/);
  assert.equal(s.grants.some((g) => g.terms === `mission:${m.id}`), false);
  assert.equal(s.balance("escrow"), escrowBefore);
  assert.equal(s.balance("cid:buyer"), buyerBefore);
  // The buyer can reopen the mission with another packet instead; the escrow stays safe.
  const reopened = s.rejectMission(m.id, "cid:buyer");
  assert.equal(reopened.status, "open");
  assert.equal(s.balance("escrow"), escrowBefore, "reward stays in escrow through rejection");
  // Or withdraw entirely: reject comes first (a submitted mission must be reopened), then cancel.
  s.cancelMission(m.id, "cid:buyer");
  assert.equal(s.balance("escrow"), escrowBefore - 60, "reward refunded on cancellation");
  assert.equal(s.balance("cid:buyer"), buyerBefore + 60);
});

test("an expired packet cannot be accepted even before the sweep retires it", () => {
  const s = new HrvstBackend();
  const { m, packet } = escrowed(s);
  // Cross the expiry but do NOT run the sweep: in that window the packet is still "private",
  // so the older retired-only check would have let the stale sale through.
  packet.expiresAt = new Date(Date.now() - 1000).toISOString();
  const escrowBefore = s.balance("escrow");
  const buyerBefore = s.balance("cid:buyer");
  assert.throws(() => s.acceptMission(m.id, "cid:buyer"), /deleted or expired/);
  assert.equal(packet.status, "private", "refused, not sold; the sweep retires it and tells the owner");
  assert.equal(s.grants.some((g) => g.terms === `mission:${m.id}`), false, "no grant for an expired delivery");
  assert.equal(s.balance("escrow"), escrowBefore, "escrow is untouched");
  assert.equal(s.balance("cid:buyer"), buyerBefore, "the buyer is not charged");
});

test("an already-expired packet cannot start a submission", () => {
  const s = new HrvstBackend();
  s.credit("cid:buyer", 500, "top up");
  const m = s.postMission({ buyer: "cid:buyer", title: "Signal", brief: "", rewardCredits: 60, placeClass: "street" });
  s.claimMission(m.id, "cid:field");
  const cap = s.capture({ owner: "cid:field", note: "District line down.", placeLabel: "Junction", placeClass: "street" });
  const packet = s.refine(cap.id).packet!;
  s.decide(packet.id, "keep");
  packet.expiresAt = new Date(Date.now() - 1000).toISOString(); // no sweep: still "private"
  assert.throws(() => s.submitMission(m.id, packet.id, "cid:field"), /sale window/);
  assert.equal(m.status, "claimed", "the mission is left claimed, nothing paid");
  assert.equal(packet.status, "private", "the packet is not altered by a refused submit");
});

test("GET /v1/missions accepting a deleted observation is refused over the wire", async () => {
  const people: Record<string, string> = { "t-buyer": "cid:buyer", "t-field": "cid:field" };
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = people[token];
    return new Response(JSON.stringify(cid ? { cid, username: cid } : {}), { status: cid ? 200 : 401 });
  });
  const s = getBackend();
  const { m, packet } = escrowed(s);
  s.decide(packet.id, "delete");
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const accept = await fetch(`${base}/v1/missions/${m.id}/accept`, { method: "POST", headers: { authorization: "Bearer t-buyer", "content-type": "application/json" }, body: "{}" });
    assert.equal(accept.status, 409);
    assert.match(await accept.text(), /deleted or expired/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
