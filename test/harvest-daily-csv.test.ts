import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";
import { dailyCsv } from "../src/harvest-daily.ts";

// The daily rollups as a spreadsheet: one line per day, counts only, for a service.

test("over HTTP: daily.csv is a service report, a CSV attachment, and refuses bad days and people", async () => {
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = token.startsWith("t-") ? `cid:${token.slice(2)}` : "";
    return new Response(JSON.stringify(cid ? { cid, username: cid } : {}), { status: cid ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, token: string) =>
    fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  try {
    const csv = await call("/v1/harvest/daily.csv?app=daily-csv-app&days=7", "svc");
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type") ?? "", /^text\/csv/);
    assert.match(csv.headers.get("content-disposition") ?? "", /hrvst-daily-csv-app-daily\.csv/);
    const body = await csv.text();
    assert.equal(body.split("\r\n")[0], "day,people,events,sessions,suppressed");
    assert.doesNotMatch(body, /cid:/, "no person named");

    assert.equal((await call("/v1/harvest/daily.csv?app=daily-csv-app&days=0", "svc")).status, 400);
    assert.equal((await call("/v1/harvest/daily.csv?app=daily-csv-app&days=7", "t-daily-csv-0")).status, 403, "a person cannot read the service report");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("the CSV has one line per day, oldest first, with suppressed days marked and no name column", () => {
  const csv = dailyCsv([
    { day: "2026-12-03", people: 6, events: 40, sessions: 9, names: {} },
    { day: "2026-12-04", people: 0, events: 0, sessions: 0, suppressed: true, names: {} },
  ]);
  assert.equal(csv, "day,people,events,sessions,suppressed\r\n2026-12-03,6,40,9,no\r\n2026-12-04,0,0,0,yes\r\n");
  assert.equal(dailyCsv([]), "day,people,events,sessions,suppressed\r\n");
});
