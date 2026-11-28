// © Infinitum Corporation®. All rights reserved.
//
// [HRVST] plan and billing, paid through Stripe via the Infinitum revenue API (infinitum-revenue).
// HRVST never holds a Stripe key: the page sends the signed-in person's Cumulus ID token to the
// revenue API, which returns a Stripe Checkout or customer-portal URL to open.
//
// Buyer Access is for organisations only and is sales-assisted: the account is switched to a
// business first, and checkout opens once Infinitum approves the organisation.

export const PRODUCT = "hrvst";

/** "$9.99 / month", "$499 / month", "Free". */
export const formatPrice = (p) =>
  p.priceCents === 0
    ? "Free"
    : `$${(p.priceCents / 100).toLocaleString("en-US", { minimumFractionDigits: p.priceCents % 100 ? 2 : 0 })} / ${p.interval}${p.perSeat ? " per seat" : ""}`;

/** HRVST plans a person can see here: contract plans are sold by Infinitum directly. */
export const visiblePlans = (catalog) =>
  ((catalog && catalog.plans) || []).filter((p) => p.product === PRODUCT && p.channel !== "contract");

/** A plan only organisations can hold (its allowedKinds leave out "individual"). */
export const businessOnly = (plan) =>
  Array.isArray(plan.allowedKinds) && plan.allowedKinds.length > 0 && !plan.allowedKinds.includes("individual");

/** The one-line notice after Stripe Checkout sends the person back with ?billing=. */
export function billingNotice(search) {
  const state = new URLSearchParams(search).get("billing");
  if (state === "success") return "Payment complete. Your plan is active.";
  if (state === "cancelled") return "Checkout cancelled. No charge was made.";
  return null;
}

export const APPROVAL_MESSAGE =
  "Your account is now a business account. Buyer Access opens checkout after Infinitum approves your organisation (KYB and purpose review).";

export class BillingError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Calls to the revenue API, as the person whose Cumulus ID token `token()` returns. */
export function createBillingClient({ revenueUrl, token, fetch: fetchImpl = globalThis.fetch }) {
  const base = String(revenueUrl).replace(/\/+$/, "");

  async function call(path, payload) {
    const response = await fetchImpl(`${base}${path}`, {
      method: payload ? "POST" : "GET",
      headers: { authorization: `Bearer ${token() || ""}`, ...(payload ? { "content-type": "application/json" } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = (body && body.error) || {};
      throw new BillingError(err.message || `Billing request failed (${response.status})`, err.code, response.status);
    }
    return body;
  }

  return {
    async plans() {
      const response = await fetchImpl(`${base}/v1/catalog`);
      if (!response.ok) throw new BillingError("Plans could not be loaded.", undefined, response.status);
      return visiblePlans(await response.json());
    },
    async current() {
      const e = await call("/v1/me/entitlements");
      return ((e && e.products) || []).find((p) => p.product === PRODUCT) || null;
    },
    /** Opens Stripe Checkout for `plan`. A business-only plan switches the account to a business first. */
    async checkout(plan, returnUrl, orgName) {
      if (businessOnly(plan)) {
        const name = String(orgName || "").trim();
        await call("/v1/me/org", { kind: "business", ...(name ? { name } : {}) });
      }
      try {
        return (await call("/v1/subscriptions/checkout", { planId: plan.id, returnUrl })).url;
      } catch (e) {
        if (e instanceof BillingError && e.code === "approval_required") throw new BillingError(APPROVAL_MESSAGE, e.code, e.status);
        throw e;
      }
    },
    async portal(returnUrl) {
      return (await call("/v1/billing/portal", { returnUrl })).url;
    },
  };
}

// ------------------------------------------------------------------ the card on /account

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "disabled") node.disabled = Boolean(v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

export function mountBilling(root) {
  const cid = () => window.CumulusID;
  const signedIn = () => Boolean(cid() && cid().token());
  const client = createBillingClient({ revenueUrl: root.dataset.revenue, token: () => (cid() ? cid().token() : null) });
  const returnUrl = () => `${location.origin}${location.pathname}`;
  const state = { plans: [], current: null, busy: null, error: null, notice: billingNotice(location.search), orgName: "" };

  async function go(key, open) {
    state.busy = key;
    state.error = null;
    render();
    try {
      location.assign(await open());
    } catch (e) {
      state.error = e.message;
      state.busy = null;
      render();
    }
  }

  function planRow(plan) {
    const isCurrent = state.current && state.current.plan === plan.id;
    const free = plan.priceCents === 0;
    const sales = plan.channel === "sales_assisted";
    const orgOnly = businessOnly(plan);
    const label = isCurrent
      ? "Current plan"
      : state.busy === plan.id
        ? "Opening checkout…"
        : orgOnly
          ? "Switch to business and continue"
          : "Subscribe";
    return el(
      "li",
      { class: "plan" },
      el("div", { class: "plan-head" }, el("strong", {}, plan.name), " ", el("span", { class: "muted" }, formatPrice(plan)),
        sales ? el("span", { class: "badge" }, "Approved organisations") : null),
      free
        ? el("p", { class: "muted" }, isCurrent ? "Current plan." : "Free to contribute. No checkout needed.")
        : el("div", {},
            orgOnly && !isCurrent
              ? el("label", { class: "org" }, "Organisation name ",
                  el("input", { type: "text", maxlength: "200", autocomplete: "organization", value: state.orgName, oninput: (ev) => { state.orgName = ev.currentTarget.value; } }))
              : null,
            el("button", {
              type: "button",
              disabled: !signedIn() || state.busy !== null || isCurrent,
              onclick: () => go(plan.id, () => client.checkout(plan, returnUrl(), state.orgName)),
            }, label),
            orgOnly
              ? el("p", { class: "muted" },
                  "Buyer Access is for organisations. This first switches your account to a business. Checkout opens after Infinitum approves your organisation (KYB and purpose review).")
              : null),
    );
  }

  function render() {
    const current = state.current && (state.plans.find((p) => p.id === state.current.plan) || { name: state.current.plan });
    root.replaceChildren(
      el("h2", { id: "billing-title" }, "Plan and billing"),
      state.notice ? el("p", { role: "status" }, state.notice) : null,
      current ? el("p", {}, "Current plan: ", el("strong", {}, current.name), " ", el("span", { class: "badge" }, state.current.status)) : null,
      el("ul", { class: "plans" }, ...state.plans.map(planRow)),
      el("button", { type: "button", class: "secondary", disabled: !signedIn() || state.busy !== null, onclick: () => go("portal", () => client.portal(returnUrl())) },
        state.busy === "portal" ? "Opening billing…" : "Manage billing"),
      signedIn() ? null : el("p", { class: "muted" }, "Sign in with Cumulus ID to subscribe."),
      state.error ? el("p", { class: "error", role: "alert" }, state.error) : null,
    );
  }

  async function loadCurrent() {
    if (!signedIn()) {
      state.current = null;
      return render();
    }
    try {
      state.current = await client.current();
    } catch (e) {
      state.error = e.message;
    }
    render();
  }

  client.plans().then((plans) => { state.plans = plans; render(); }, (e) => { state.error = e.message; render(); });
  window.addEventListener("cumulus-id", loadCurrent);
  loadCurrent();
}

if (typeof document !== "undefined") {
  const root = document.getElementById("billing");
  if (root) mountBilling(root);
}
