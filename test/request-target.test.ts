import assert from "node:assert/strict";
import test from "node:test";
import { connect, type AddressInfo } from "node:net";
import { createHrvstServer, requestUrl } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";

/** Send one raw HTTP/1.1 request and read the status line of the reply (or "" if the socket closed). */
function rawStatus(port: number, target: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let data = "";
    socket.on("data", (chunk) => (data += String(chunk)));
    socket.on("close", () => resolve(data.split("\r\n")[0] ?? ""));
    socket.on("error", () => resolve(""));
  });
}

test("requestUrl parses ordinary targets and returns null for ones that are not URLs", () => {
  assert.equal(requestUrl("/v1/board?x=1")?.pathname, "/v1/board");
  assert.equal(requestUrl(undefined)?.pathname, "/");
  assert.equal(requestUrl("")?.pathname, "/");
  assert.equal(requestUrl("//["), null);
  assert.equal(requestUrl("http://["), null);
});

test("a request target that is not a URL gets a 400 and the server keeps running", async () => {
  const verify = createCidVerifier("https://id.example", async () => new Response("{}", { status: 401 }));
  const server = createHrvstServer("svc", verify, null, { geo: null, accessLog: null });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    for (const target of ["//[", "//[::1", "http://[", "//a:b@[x]/v1/board", "//:99999/"]) {
      const status = await rawStatus(port, target);
      if (status) assert.match(status, /^HTTP\/1\.1 (400|404) /, `${target} → ${status}`);
    }
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200, "the server still answers after the bad targets");
    assert.equal(await rawStatus(port, "//["), "HTTP/1.1 400 Bad Request");
  } finally {
    await new Promise((r) => server.close(r));
  }
});
