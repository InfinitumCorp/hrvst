import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

/*
 * NODE_USE_ENV_PROXY is read once at start-up, so the fetch is run in a child Node whose env points
 * HTTP_PROXY / HTTPS_PROXY at a local server that records every request it gets. Through a proxy the
 * proxy resolves the name, so the pinned lookup would never see the private address.
 */
const searchModule = fileURLToPath(new URL("../src/search/search.mjs", import.meta.url));

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, close: () => { server.closeAllConnections(); server.close(); } };
}

function child(script: string, proxyPort: number): Promise<{ code: number | null; out: string }> {
  const proxy = `http://127.0.0.1:${proxyPort}`;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy };
  return new Promise((done) => {
    execFile(process.execPath, ["--input-type=module", "-e", script], { env, timeout: 20_000 }, (error, stdout, stderr) => {
      done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` });
    });
  });
}

test("with NODE_USE_ENV_PROXY set, a name resolving to a private address is still refused and never reaches the proxy", async () => {
  const proxied: string[] = [];
  const proxy = await listen((req, res) => { proxied.push(`${req.method} ${req.url}`); res.writeHead(200, { "content-type": "text/plain" }); res.end("via proxy"); });
  try {
    const script = `
      const { createPublicOnlyFetch } = await import(${JSON.stringify(searchModule)});
      const fetchPublic = createPublicOnlyFetch({ lookup: (_n, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) });
      try { const r = await fetchPublic("http://rebind.example/admin"); console.log("FETCHED", r.status, await r.text()); }
      catch (e) { console.log("REFUSED", e.message); }
    `;
    const { out } = await child(script, proxy.port);
    assert.match(out, /REFUSED .*non-public address/, out);
    assert.deepEqual(proxied, [], "the request went to the proxy, around the pinned lookup");
  } finally {
    proxy.close();
  }
});

test("with NODE_USE_ENV_PROXY set, an allowed address is fetched directly, not through the proxy", async () => {
  const proxied: string[] = [];
  const proxy = await listen((req, res) => { proxied.push(`${req.method} ${req.url}`); res.writeHead(200); res.end("via proxy"); });
  const site = await listen((_req, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end("direct page"); });
  try {
    const script = `
      const { createPublicOnlyFetch } = await import(${JSON.stringify(searchModule)});
      const fetchPublic = createPublicOnlyFetch({ lookup: (_n, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]), allow: () => true });
      const r = await fetchPublic("http://park.example:${site.port}/");
      console.log("FETCHED", r.status, await r.text());
    `;
    const { code, out } = await child(script, proxy.port);
    assert.equal(code, 0, out);
    assert.match(out, /FETCHED 200 direct page/, out);
    assert.deepEqual(proxied, []);
  } finally {
    site.close();
    proxy.close();
  }
});
