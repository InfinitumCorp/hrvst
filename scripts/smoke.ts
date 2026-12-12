// End-to-end smoke test of the real server process: start it with a throwaway token and data file,
// run one sale through the API, restart it, and check that everything came back.
//   npm run smoke            (uses a free port and a temporary folder; leaves nothing behind)
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkDataFile, listBackups } from "../src/backup.ts";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const TOKEN = `smoke-${process.pid}-${Date.now()}`;
/** A person's Cumulus ID token, accepted by the stand-in issuer below. */
const PERSON_TOKEN = `person-${process.pid}-${Date.now()}`;
const PERSON = "cid:smoke-person";

/** A stand-in Cumulus ID issuer on this machine (http is allowed for localhost only). */
function startIssuer(): Promise<{ server: Server; url: string }> {
  const server = createHttpServer((req, res) => {
    const ok = req.url === "/api/id/userinfo" && req.headers.authorization === `Bearer ${PERSON_TOKEN}`;
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { cid: PERSON, username: "smoke" } : { error: "unknown token" }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
  }));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function check(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`smoke failed: ${what}`);
}

let issuerUrl = "";

async function start(port: number, dataFile: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--experimental-strip-types", SERVER], {
    env: { ...process.env, CID_ISSUER: issuerUrl, HRVST_USAGE_ENDPOINT: "", HRVST_API_TOKEN: TOKEN, HRVST_DATA_FILE: dataFile, PORT: String(port), HRVST_ALLOW_OPEN: "", HRVST_BACKUP_DIR: join(dirname(dataFile), "backups") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout!.on("data", (d) => (log += d));
  child.stderr!.on("data", (d) => (log += d));
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${log}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  throw new Error(`server did not come up:\n${log}`);
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null) return;
  const done = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await done;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-smoke-"));
  const dataFile = join(dir, "hrvst.json");
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const issuer = await startIssuer();
  issuerUrl = issuer.url;
  const api = async (method: string, path: string, body?: unknown, auth: boolean | string = true) => {
    const bearer = auth === true ? TOKEN : auth;
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      // CSV and HTML stay text
    }
    return { status: res.status, data };
  };
  let server = await start(port, dataFile);
  try {
    check((await api("GET", "/", undefined, false)).status === 200, "web app is served");
    check((await api("GET", "/v1/board", undefined, false)).status === 401, "the API needs a token");
    check((await api("POST", "/v1/credits", { account: "cid:smoke-buyer", credits: 200, reason: "smoke" })).status === 200, "top up");
    const cap = await api("POST", "/v1/captures", {
      owner: "cid:smoke-seller",
      note: "Queue of 12 at till 3, call me on 8 912 345 67 89",
      placeLabel: "Smoke shop",
      placeClass: "retail",
      category: "queue",
      facts: { people: 12 },
    });
    check(cap.status === 201, `capture (${cap.status})`);
    const refined = await api("POST", `/v1/captures/${cap.data.id}/refine`, {});
    check(refined.status === 200 && /\[phone\]/.test(refined.data.packet.observation), "the phone number is filtered out");
    // Refining again (a double tap, a retry after a lost reply) hands back the same packet; it never makes a second one.
    const again = await api("POST", `/v1/captures/${cap.data.id}/refine`, {});
    check(again.status === 200 && again.data.packet?.id === refined.data.packet.id, "a capture is refined once: a second refine returns the same packet");
    const packetId = refined.data.packet.id;
    check((await api("POST", `/v1/packets/${packetId}/decide`, { action: "list", priceCredits: 50 })).status === 200, "list");
    check((await api("GET", "/v1/market")).data.some((l: { id: string; owner?: string }) => l.id === packetId && !l.owner), "listed without its owner");
    const grant = await api("POST", `/v1/packets/${packetId}/license`, { licensee: "cid:smoke-buyer" });
    check(grant.status === 201, `license (${grant.status})`);

    // Usage collection: HRVST's own app (app "hrvst") and another product send events as a signed-in person.
    const page = await api("GET", "/", undefined, false);
    check(/hrvst-usage\.js" data-endpoint=""/.test(String(page.data)), "the page embeds the collector");
    const collector = await api("GET", "/app/hrvst-usage.js", undefined, false);
    check(collector.status === 200 && String(collector.data).includes("HRVSTUsage"), "the collector is served");
    const sent = await api("POST", "/v1/usage/events", {
      app: "hrvst",
      events: [{ name: "app.open", props: { platform: "web" } }, { name: "tab.market" }, { name: "do.captures", props: { ok: true, status: 201, firstname: "Ada" } }],
    }, PERSON_TOKEN);
    check(sent.status === 202 && sent.data.accepted === 3, `usage events accepted (${sent.status})`);
    check((await api("POST", "/v1/usage/events", { app: "veil", events: [{ name: "connect" }] }, PERSON_TOKEN)).status === 202, "another product collects too");
    check((await api("POST", "/v1/usage/events", { app: "hrvst", events: [{ name: "x" }] })).status === 403, "a service cannot collect for a person");
    check((await api("POST", "/v1/usage/events", { app: "hrvst", events: [] }, "not-a-person")).status === 401, "an unknown token is refused");

    await stop(server);
    server = await start(port, dataFile);

    const delivery = await api("GET", `/v1/grants/${grant.data.id}`);
    check(delivery.status === 200 && delivery.data.check === "verified", "the licence survives a restart, with a verified proof");
    const csv = await api("GET", "/v1/grants/export.csv?licensee=cid:smoke-buyer");
    check(csv.status === 200 && String(csv.data).includes("Smoke shop"), "purchases as CSV");
    check((await api("GET", "/v1/proof")).data.ok === true, "the proof chain holds");
    const board = await api("GET", "/v1/board");
    const balances = board.data.balances as Record<string, number>;
    const total = Object.values(balances).reduce((a, b) => a + b, 0);
    check(total === 200, `credits conserved (total ${total})`);
    check(balances["cid:smoke-seller"]! + balances.platform! === 50 && balances["cid:smoke-seller"]! >= 42, "the contributor got about 85%");
    check(existsSync(dataFile), "the data file was written");
    const stats = await api("GET", "/v1/stats");
    check(stats.status === 200 && stats.data.ledgerOk === true && stats.data.grants === 1, "service stats");
    const backups = listBackups(join(dir, "backups"));
    check(backups.length === 2, `a backup at each start (${backups.length})`);
    const report = checkDataFile(join(dir, "backups", backups[1]!, "hrvst.json"));
    check(report.ok && report.grants === 1, `the backup checks clean (${report.problems.join("; ")})`);
    check(checkDataFile(dataFile).ok, "the data file checks clean");

    const overview = await api("GET", "/v1/usage", undefined, PERSON_TOKEN);
    const own = overview.data.apps?.find((a: { app: string }) => a.app === "hrvst");
    check(own && own.events === 3, "usage survives a restart");
    const exported = await api("GET", "/v1/me/export", undefined, PERSON_TOKEN);
    const events = exported.data.usage?.events as Array<{ name: string; props?: Record<string, unknown> }>;
    check(events?.length === 4, "usage is in the person's export");
    check(!events.some((e) => e.props && "firstname" in e.props), "identity keys were dropped");
    const summary = await api("GET", "/v1/usage/summary?app=hrvst&days=7", undefined, PERSON_TOKEN);
    check(summary.status === 200 && summary.data.events === 3, "usage summary");
    const erased = await api("POST", "/v1/me/erase", { confirm: "erase" }, PERSON_TOKEN);
    check(erased.status === 200, `erase (${erased.status})`);
    const after = await api("GET", "/v1/usage", undefined, PERSON_TOKEN);
    check(after.data.apps?.length === 0 && after.data.consents?.length === 0, "erase removes all usage");
    console.log(`HRVST smoke passed on port ${port}`);
  } finally {
    await stop(server);
    await new Promise((r) => issuer.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
