import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { createHrvstServer } from "../src/server.ts";
import { createCidVerifier } from "../src/cid.ts";
import { USAGE_RETENTION_DAYS, USAGE_EVENTS_PER_PERSON, USAGE_APP_DAILY_EVENTS, USAGE_PERSON_EVENTS_PER_MINUTE, USAGE_BATCH } from "../src/usage.ts";
import { DAILY_KEEP_DAYS, DAILY_MIN_PEOPLE } from "../src/harvest-daily.ts";
import { REPORT_MIN_PEOPLE } from "../src/harvest.ts";

test("over HTTP: /v1/harvest/policy is service-only and states the thresholds the server enforces", async () => {
  const verify = createCidVerifier("https://id.example", async (_url, init) => {
    const token = String(new Headers(init?.headers).get("authorization")).replace(/^Bearer /, "");
    const cid = token.startsWith("t-") ? `cid:${token.slice(2)}` : "";
    return new Response(JSON.stringify(cid ? { cid, username: cid } : {}), { status: cid ? 200 : 401 });
  });
  const server = createHrvstServer("svc", verify);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (token: string) => fetch(`${base}/v1/harvest/policy`, { headers: { authorization: `Bearer ${token}` } });
  try {
    assert.equal((await get("t-someone")).status, 403, "a person cannot read the policy numbers as a report");
    const res = await get("svc");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      rawEventKeepDays: USAGE_RETENTION_DAYS,
      dailyRollupKeepDays: DAILY_KEEP_DAYS,
      eventsPerPersonCap: USAGE_EVENTS_PER_PERSON,
      appDailyEventLimit: USAGE_APP_DAILY_EVENTS,
      personEventsPerMinute: USAGE_PERSON_EVENTS_PER_MINUTE,
      batchMax: USAGE_BATCH,
      minPeopleInReports: REPORT_MIN_PEOPLE,
      minPeopleInDaily: DAILY_MIN_PEOPLE,
      minPeopleInCohorts: 10,
    });
    assert.equal(body.rawEventKeepDays, 30, "raw events are kept 30 days, as the brief and the privacy page say");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
