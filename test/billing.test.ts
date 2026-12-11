import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { billingReturnUrl, createHrvstServer } from "../src/server.ts";
import { billingEnabled, createRevenueClient, formatPrice, planCard, type Plan } from "../src/billing.ts";

const PLANS: Plan[] = [
  { id: "hrvst_free", product: "hrvst", name: "[HRVST] Free", channel: "self_serve", priceCents: 0, interval: "month" },
  { id: "hrvst_pro", product: "hrvst", name: "[HRVST] Pro Contributor", channel: "self_serve", priceCents: 999, interval: "month", features: ["priority_missions"] },
  { id: "hrvst_buyer", product: "hrvst", name: "[HRVST] Buyer Access", channel: "sales_assisted", priceCents: 49900, interval: "month" },
  { id: "eidetic_pro", product: "eidetic", name: "Eidetic Pro", channel: "self_serve", priceCents: 2000, interval: "month" },
];

/** A stand-in for the revenue Worker: records each call and answers like PR infinitum-revenue#23. */
function fakeRevenue(opts: { approved?: boolean } = {}) {
  const calls: { method: string; path: string; auth?: string; body?: Record<string, unknown> }[] = [];
  let kind = "individual";
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", path, auth: headers.authorization, body });
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (path === "/v1/catalog") return ok({ plans: PLANS });
    if (headers.authorization !== "Bearer cid-token-ada") return new Response(JSON.stringify({ error: { code: "unauthorized", message: "bad token" } }), { status: 401 });
    if (path === "/v1/me/entitlements") return ok({ products: [{ product: "hrvst", plan: "hrvst_free", status: "free" }] });
    if (path === "/v1/me/org") return (kind = String(body.kind)), ok({ id: "org_1", kind });
    if (path === "/v1/billing/portal") return ok({ url: "https://billing.stripe.test/p/1" });
    if (path === "/v1/subscriptions/checkout") {
      if (body.planId === "hrvst_buyer" && (kind !== "business" || !opts.approved)) {
        return new Response(JSON.stringify({ error: { code: "approval_required", message: "needs approval" } }), { status: 403 });
      }
      return ok({ url: `https://checkout.stripe.test/${body.planId}` });
    }
    return new Response("{}", { status: 404 });
  };
  return { calls, client: createRevenueClient("https://revenue.example/", fetchImpl) };
}

const verify = async (t: string) => (t === "cid-token-ada" ? { cid: "cid:ada" } : null);

async function withServer(revenue: ReturnType<typeof fakeRevenue>["client"] | null, run: (base: string) => Promise<void>) {
  const server = createHrvstServer("svc", verify, revenue);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const ada = { authorization: "Bearer cid-token-ada", "content-type": "application/json" };
const post = (base: string, path: string, body: unknown, headers: Record<string, string> = ada) =>
  fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });

test("the plan card lists HRVST plans only and marks the current one", () => {
  const card = planCard(PLANS, { product: "hrvst", plan: "hrvst_free", status: "free" });
  assert.deepEqual(card.plans.map((p) => [p.id, p.action, p.price]), [
    ["hrvst_free", "current", "Free"],
    ["hrvst_pro", "subscribe", "$9.99 / month"],
    ["hrvst_buyer", "business", "$499 / month"],
  ]);
  assert.equal(card.current?.name, "[HRVST] Free");
  assert.equal(card.manageBilling, false);
  assert.match(card.plans[2].note ?? "", /after Infinitum approves the organisation/);
  assert.equal(planCard(PLANS, { product: "hrvst", plan: "hrvst_pro", status: "active" }).manageBilling, true);
  assert.equal(formatPrice({ priceCents: 1000, interval: "year", perSeat: true }), "$10 / year per seat");
});

test("billing turns off for MIL and defense deployments", () => {
  assert.equal(billingEnabled({}), true);
  assert.equal(billingEnabled({ HRVST_BILLING: "off" }), false);
  assert.equal(billingEnabled({ HRVST_BILLING: " OFF \r\n" }), false);
  assert.equal(billingEnabled({ HRVST_BILLING: "on" }), true);
});

test("a person sees the plan card, with their Cumulus ID token sent to the revenue Worker", async () => {
  const rev = fakeRevenue();
  await withServer(rev.client, async (base) => {
    const card = await (await fetch(`${base}/v1/account/plan?billing=success`, { headers: ada })).json();
    assert.equal(card.current.plan, "hrvst_free");
    assert.equal(card.plans.length, 3);
    assert.equal(card.notice, "Payment complete. Your plan is active.");
    const ent = rev.calls.find((c) => c.path === "/v1/me/entitlements");
    assert.equal(ent?.auth, "Bearer cid-token-ada");
    assert.equal(rev.calls.find((c) => c.path === "/v1/catalog")?.auth, undefined);
    // Services and strangers do not get a plan card.
    assert.equal((await fetch(`${base}/v1/account/plan`, { headers: { authorization: "Bearer svc" } })).status, 403);
    assert.equal((await fetch(`${base}/v1/account/plan`, { headers: { authorization: "Bearer nope" } })).status, 401);
  });
});

test("Subscribe opens Checkout and Manage billing opens the portal", async () => {
  const rev = fakeRevenue();
  await withServer(rev.client, async (base) => {
    const returnUrl = "https://hrvst.example/account";
    const co = await (await post(base, "/v1/account/plan/checkout", { planId: "hrvst_pro", returnUrl })).json();
    assert.deepEqual(co, { status: "checkout", url: "https://checkout.stripe.test/hrvst_pro" });
    assert.deepEqual(rev.calls.at(-1)?.body, { planId: "hrvst_pro", returnUrl });
    const portal = await (await post(base, "/v1/account/plan/portal", { returnUrl })).json();
    assert.equal(portal.url, "https://billing.stripe.test/p/1");
    assert.equal((await post(base, "/v1/account/plan/checkout", { planId: "hrvst_pro" })).status, 400);
  });
});

test("Buyer Access switches to business first and waits for Infinitum's approval", async () => {
  const pending = fakeRevenue();
  await withServer(pending.client, async (base) => {
    const res = await post(base, "/v1/account/plan/checkout", { planId: "hrvst_buyer", returnUrl: "https://hrvst.example/a", orgName: "Ada Ltd" });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.status, "pending_approval");
    assert.match(out.message, /after Infinitum approves the organisation/);
    const paths = pending.calls.map((c) => c.path).filter((p) => p !== "/v1/catalog");
    assert.deepEqual(paths, ["/v1/me/org", "/v1/subscriptions/checkout"]);
    assert.deepEqual(pending.calls[0].body, { kind: "business", name: "Ada Ltd" });
    const before = pending.calls.length;
    for (const orgName of [{ admin: true }, ["Ada"], 42, "x".repeat(121)]) {
      const bad = await post(base, "/v1/account/plan/checkout", { planId: "hrvst_buyer", returnUrl: "https://hrvst.example/a", orgName });
      assert.equal(bad.status, 400, JSON.stringify(orgName).slice(0, 20));
    }
    assert.equal(pending.calls.filter((c) => c.path === "/v1/me/org").length, pending.calls.slice(0, before).filter((c) => c.path === "/v1/me/org").length, "nothing reaches the revenue Worker");
  });
  const approved = fakeRevenue({ approved: true });
  await withServer(approved.client, async (base) => {
    const out = await (await post(base, "/v1/account/plan/checkout", { planId: "hrvst_buyer", returnUrl: "https://hrvst.example/a" })).json();
    assert.deepEqual(out, { status: "checkout", url: "https://checkout.stripe.test/hrvst_buyer" });
  });
});

test("with billing off the account plan routes do not exist", async () => {
  await withServer(null, async (base) => {
    assert.equal((await fetch(`${base}/v1/account/plan`, { headers: ada })).status, 404);
  });
});

test("the return address after checkout is an http(s) URL, on HRVST_RETURN_URL's origin once that is set", () => {
  assert.equal(billingReturnUrl("https://evil.example/x", undefined), "https://evil.example/x", "no configured origin: any http(s) URL");
  assert.equal(billingReturnUrl(undefined, "https://hrvst.example/account"), "https://hrvst.example/account");
  assert.equal(billingReturnUrl("https://hrvst.example/a?b=1", "https://hrvst.example/account"), "https://hrvst.example/a?b=1");
  assert.throws(() => billingReturnUrl("https://evil.example/account", "https://hrvst.example/account"), /must be on https:\/\/hrvst.example/);
  assert.throws(() => billingReturnUrl("https://hrvst.example.evil.example/", "https://hrvst.example/"), /must be on/);
  for (const bad of ["javascript:alert(1)", "ftp://hrvst.example/", "hrvst.example/account", "", undefined]) {
    assert.throws(() => billingReturnUrl(bad, undefined), /returnUrl is required/, String(bad));
  }
  // The canonical form goes on, so Stripe and the Worker read the same address this check approved.
  assert.equal(billingReturnUrl("https://hrvst.example\\@evil.example/", "https://hrvst.example/"), "https://hrvst.example/@evil.example/");
  assert.equal(billingReturnUrl("https://hrvst.ex\nample/a\tb", "https://hrvst.example/"), "https://hrvst.example/ab");
  assert.equal(billingReturnUrl(" https://HRVST.example/a ", "https://hrvst.example/"), "https://hrvst.example/a");
  assert.throws(() => billingReturnUrl("https://hrvst.example/" + "a".repeat(2100), "https://hrvst.example/"), /at most 2048/);
});

test("a malformed HRVST_RETURN_URL refuses checkout returns instead of allowing any origin", () => {
  for (const configured of ["hrvst.example/account", "ftp://hrvst.example/", "not a url"]) {
    assert.throws(() => billingReturnUrl("https://evil.example/x", configured), (e: unknown) => (e as { status?: number }).status === 503, configured);
    assert.throws(() => billingReturnUrl(undefined, configured), (e: unknown) => (e as { status?: number }).status === 503, configured);
  }
  // Blank or whitespace is the same as not set.
  assert.equal(billingReturnUrl("https://evil.example/x", "   "), "https://evil.example/x");
  assert.equal(billingReturnUrl(undefined, " https://hrvst.example/account "), "https://hrvst.example/account");
});

test("an odd answer from the revenue Worker is a clear 502, never a crash or a page without an address", async () => {
  const answers: Record<string, Response> = {};
  const fetchImpl = async (url: string) => answers[new URL(url).pathname] ?? new Response("{}", { status: 404 });
  const client = createRevenueClient("https://revenue.example", fetchImpl);
  const failsWith = async (run: () => Promise<unknown>, status: number) => {
    await assert.rejects(run, (e: unknown) => (e as { status?: number }).status === status && e instanceof Error && !(e instanceof TypeError));
  };
  // A failing answer whose body is JSON null, a list or a bare string.
  for (const body of ["null", "[1]", '"down"']) {
    answers["/v1/billing/portal"] = new Response(body, { status: 503 });
    await failsWith(() => client.portal("t", "https://hrvst.example/"), 502);
  }
  // A 4xx keeps its status and only a text message is taken.
  answers["/v1/billing/portal"] = new Response(JSON.stringify({ error: { message: { html: 1 }, code: 7 } }), { status: 409 });
  await assert.rejects(() => client.portal("t", "https://hrvst.example/"), (e: { status?: number; message?: string; code?: unknown }) =>
    e.status === 409 && e.message === "billing request failed (409)" && e.code === undefined);
  // A 200 without a usable web address.
  for (const body of ["null", "{}", JSON.stringify({ url: 5 }), JSON.stringify({ url: "javascript:alert(1)" }), JSON.stringify({ url: "not a url" })]) {
    answers["/v1/subscriptions/checkout"] = new Response(body, { status: 200 });
    await failsWith(() => client.checkout("t", "hrvst_pro", "https://hrvst.example/"), 502);
  }
  answers["/v1/subscriptions/checkout"] = new Response(JSON.stringify({ url: "https://checkout.stripe.test/x", status: "paid" }), { status: 200 });
  assert.deepEqual(await client.checkout("t", "hrvst_pro", "https://hrvst.example/"), { url: "https://checkout.stripe.test/x" });
  // The canonical form goes on, so the browser opens the same address that was checked.
  answers["/v1/subscriptions/checkout"] = new Response(JSON.stringify({ url: " https://checkout.stripe.test\\pay/a\tb\n" }), { status: 200 });
  assert.deepEqual(await client.checkout("t", "hrvst_pro", "https://hrvst.example/"), { url: "https://checkout.stripe.test/pay/ab" });
});

test("a damaged plan in the Worker's catalog is left out instead of breaking the plan card", async () => {
  const good = PLANS[1]!;
  const fetchImpl = async () => new Response(JSON.stringify({ plans: [null, 7, { ...good, priceCents: "9.99" }, { ...good, interval: "week" }, { ...good, features: [{}] }, good] }), { status: 200 });
  const plans = await createRevenueClient("https://revenue.example", fetchImpl).catalog();
  assert.deepEqual(plans, [good]);
  assert.equal(planCard(plans, null).plans[0]!.price, "$9.99 / month");
});

test("an entitlement answer that is not a list of products reads as no plan", async () => {
  for (const body of [{ products: "hrvst" }, { products: [null, { product: "hrvst", plan: 3, status: "active" }] }]) {
    const fetchImpl = async () => new Response(JSON.stringify(body), { status: 200 });
    assert.equal(await createRevenueClient("https://revenue.example", fetchImpl).entitlement("t"), null);
  }
});

test("a revenue Worker address with stray spaces is called at the right URL", async () => {
  const asked: string[] = [];
  const client = createRevenueClient(" https://revenue.example/ \n", async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify({ url: "https://billing.example/p" }), { status: 200 });
  });
  await client.portal("t", "https://hrvst.example/");
  assert.deepEqual(asked, ["https://revenue.example/v1/billing/portal"]);
});
