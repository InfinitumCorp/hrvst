import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPublicOnlyFetch } from "../src/search/search.mjs";

async function page(body: string, type = "text/html; charset=utf-8") {
  const seen: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    seen.push(req.headers["accept-encoding"] as string | undefined);
    if (req.url === "/robots.txt") return void (res.writeHead(404), res.end());
    res.writeHead(200, { "content-type": type, "set-cookie": ["a=1", "b=2"] });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, seen, close: () => { server.closeAllConnections(); server.close(); } };
}

type Lookup = Parameters<typeof createPublicOnlyFetch>[0] extends infer O ? O extends { lookup?: infer L } ? L : never : never;
/** A name server that answers every name with `ip` (what a rebinding attacker's would do on the second ask). */
const answering = (ip: string): Lookup => (_name, _options, callback) => callback(null, [{ address: ip, family: 4 }]);

test("a name that resolves to a private address at connect time is refused, whatever an earlier check saw", async () => {
  const site = await page("<title>inside</title>");
  try {
    const fetchPublic = createPublicOnlyFetch({ lookup: answering("127.0.0.1") });
    await assert.rejects(fetchPublic(`http://rebind.example:${site.port}/`), /non-public address/);
    assert.equal(site.seen.length, 0, "nothing reached the private server");
  } finally {
    site.close();
  }
});

test("private IP literals are refused before connecting", async () => {
  const fetchPublic = createPublicOnlyFetch();
  for (const url of ["http://127.0.0.1/", "http://10.0.0.5/", "http://169.254.169.254/latest/meta-data", "http://[::1]/"]) {
    await assert.rejects(fetchPublic(url), /not a public address/, url);
  }
});

test("an allowed address is fetched as a web Response, uncompressed, headers kept", async () => {
  const site = await page("<html><head><title>Bench report</title></head><body><p>Broken slat by the gate.</p></body></html>");
  try {
    const fetchPublic = createPublicOnlyFetch({ lookup: answering("127.0.0.1"), allow: () => true });
    const res = await fetchPublic(`http://park.example:${site.port}/report`, { headers: { "user-agent": "t" } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /text\/html/);
    assert.match(await res.text(), /Broken slat/);
    assert.equal(site.seen[0], "identity");
  } finally {
    site.close();
  }
});

test("a lookup error is a refusal, not a crash", async () => {
  const fetchPublic = createPublicOnlyFetch({ lookup: (_n, _o, cb) => cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []) });
  await assert.rejects(fetchPublic("http://nowhere.example/"), /ENOTFOUND/);
});
