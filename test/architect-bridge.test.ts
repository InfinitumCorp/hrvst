import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { deliverFault, deliverPending } from "../examples/architect-signal.ts";

async function fakeArchitect(answer: (headers: IncomingHttpHeaders) => void | "hang" | string) {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    req.resume();
    req.on("end", () => {
      const what = answer(req.headers);
      if (what === "hang") return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(typeof what === "string" ? what : JSON.stringify({ runId: "run_1" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

const fault = { hrvstUrl: "http://unused", signalId: "sig_1", goal: "Fix the slab", packetId: "pkt_1" };

test("the fault's id goes to Architect as the idempotency key", async () => {
  const arch = await fakeArchitect(() => undefined);
  try {
    assert.deepEqual(await deliverFault({ ...fault, architectUrl: arch.url, architectToken: "at" }), { runId: "run_1" });
    assert.equal(arch.seen[0]!["idempotency-key"], "sig_1");
    assert.equal(arch.seen[0]!.authorization, "Bearer at");
  } finally {
    arch.close();
  }
});

test("a stalled Architect does not hang the run", async () => {
  const arch = await fakeArchitect(() => "hang");
  try {
    const t0 = Date.now();
    await assert.rejects(deliverFault({ ...fault, architectUrl: arch.url, timeoutMs: 200 }), /timeout|aborted/i);
    assert.ok(Date.now() - t0 < 5_000);
  } finally {
    arch.close();
  }
});

test("an answer that is not JSON or has no run id still counts as delivered, without a run id", async () => {
  const arch = await fakeArchitect(() => "ok");
  try {
    assert.deepEqual(await deliverFault({ ...fault, architectUrl: arch.url }), {});
  } finally {
    arch.close();
  }
});

test("a stalled HRVST does not hang the run either", async () => {
  const hrvst = await fakeArchitect(() => "hang");
  try {
    await assert.rejects(deliverPending({ hrvstUrl: hrvst.url, architectUrl: "http://unused", timeoutMs: 200 }), /timeout|aborted/i);
  } finally {
    hrvst.close();
  }
});

test("the command refuses to run without the two addresses or with a bad interval", () => {
  const run = (env: Record<string, string>, ...args: string[]) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "examples/architect-signal.ts", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
  assert.equal(run({}).status, 2);
  assert.equal(run({ HRVST_URL: "http://127.0.0.1:9", ARCHITECT_URL: "http://127.0.0.1:9" }, "--every", "0").status, 2);
  // Nothing listening: the one run fails and says so.
  const failed = run({ HRVST_URL: "http://127.0.0.1:9", ARCHITECT_URL: "http://127.0.0.1:9" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /delivery failed/);
});
