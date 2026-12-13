// Plans and billing for [HRVST], paid through Stripe via Infinitum's central revenue Worker.
// HRVST never holds a Stripe key. It forwards the signed-in person's Cumulus ID token to the
// revenue Worker, which answers with a Stripe Checkout or customer-portal URL for the product to open.
// REVENUE_URL makes the Worker configurable (for example a mirror that loads in Russia).
// Billing is off when HRVST_BILLING=off; set that on any MIL or defense deployment.

import { HrvstError } from "./domain.ts";
import { checkSecureBase } from "./cid.ts";
import { readJsonCapped } from "./ai/read-capped.mjs";

export const DEFAULT_REVENUE_URL = "https://infinitum-revenue.infinitumcorp.workers.dev";
export const PRODUCT = "hrvst";
export const BUYER_PLAN = "hrvst_buyer";
/** Largest revenue Worker reply read (plans, checkout/portal link, errors); past this the reply counts as empty. */
export const MAX_REVENUE_REPLY_BYTES = 256 * 1024;

export interface Plan {
  id: string;
  product: string;
  name: string;
  channel: "self_serve" | "sales_assisted" | "contract";
  priceCents: number;
  interval: "month" | "year";
  perSeat?: boolean;
  features?: string[];
  trialDays?: number;
}

export interface Entitlement {
  product: string;
  plan: string;
  status: string;
}

/** What a product shows for one plan: its price and the one button it offers. */
export interface PlanRow {
  id: string;
  name: string;
  price: string;
  features: string[];
  current: boolean;
  /** subscribe = Checkout; business = switch to a business org, then Checkout once Infinitum approves it. */
  action: "current" | "included" | "subscribe" | "business";
  note?: string;
}

export interface PlanCard {
  title: string;
  current: { plan: string; name: string; status: string } | null;
  plans: PlanRow[];
  manageBilling: boolean;
  notice?: string;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export const BUYER_NOTE =
  "Buyer Access is for organisations. HRVST switches your account to a business first. Checkout opens after Infinitum approves the organisation.";

export function formatPrice(p: Pick<Plan, "priceCents" | "interval" | "perSeat">): string {
  if (p.priceCents === 0) return "Free";
  const dollars = (p.priceCents / 100).toLocaleString("en-US", { minimumFractionDigits: p.priceCents % 100 ? 2 : 0 });
  return `$${dollars} / ${p.interval}${p.perSeat ? " per seat" : ""}`;
}

/** The note for a return from Stripe Checkout (`?billing=success|cancelled`). */
export function returnNotice(billing: string | null | undefined): string | undefined {
  if (billing === "success") return "Payment complete. Your plan is active.";
  if (billing === "cancelled") return "Checkout cancelled. No charge was made.";
  return undefined;
}

/** The plan card: HRVST plans from the catalog, with the person's current plan marked. */
export function planCard(catalog: Plan[], current: Entitlement | null, notice?: string): PlanCard {
  const plans = catalog.filter((p) => p.product === PRODUCT && p.channel !== "contract");
  const currentPlan = current ? plans.find((p) => p.id === current.plan) : undefined;
  return {
    title: "Plan and billing",
    current: current ? { plan: current.plan, name: currentPlan?.name ?? current.plan, status: current.status } : null,
    plans: plans.map((p) => {
      const isCurrent = current?.plan === p.id;
      const row: PlanRow = {
        id: p.id,
        name: p.name,
        price: formatPrice(p),
        features: p.features ?? [],
        current: isCurrent,
        action: isCurrent ? "current" : p.priceCents === 0 ? "included" : p.channel === "sales_assisted" ? "business" : "subscribe",
      };
      if (p.channel === "sales_assisted") row.note = BUYER_NOTE;
      return row;
    }),
    manageBilling: !!current && current.status !== "free",
    ...(notice ? { notice } : {}),
  };
}

export class RevenueError extends HrvstError {
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message, status);
    this.code = code;
  }
}

export interface RevenueClient {
  readonly base: string;
  catalog(): Promise<Plan[]>;
  entitlement(token: string): Promise<Entitlement | null>;
  checkout(token: string, planId: string, returnUrl: string, quantity?: number): Promise<{ url: string }>;
  portal(token: string, returnUrl: string): Promise<{ url: string }>;
  becomeBusiness(token: string, name?: string): Promise<unknown>;
}

/**
 * REVENUE_URL as a base. Every call carries the person's Cumulus ID token, so it must be https (plain
 * http only on this machine, for development) and carry no credentials of its own.
 */
export function checkRevenueUrl(raw: string): string {
  return checkSecureBase(raw, "REVENUE_URL");
}

function isPlan(p: unknown): p is Plan {
  if (!p || typeof p !== "object") return false;
  const plan = p as Record<string, unknown>;
  return typeof plan.id === "string" && typeof plan.product === "string" && typeof plan.name === "string" &&
    ["self_serve", "sales_assisted", "contract"].includes(plan.channel as string) &&
    Number.isSafeInteger(plan.priceCents) && (plan.priceCents as number) >= 0 &&
    (plan.interval === "month" || plan.interval === "year") &&
    (plan.features === undefined || (Array.isArray(plan.features) && plan.features.every((f) => typeof f === "string")));
}

export function createRevenueClient(base = process.env.REVENUE_URL || DEFAULT_REVENUE_URL, fetchImpl: Fetch = fetch): RevenueClient {
  const root = checkRevenueUrl(base);
  async function call<T>(path: string, token: string | null, body?: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`${root}${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          accept: "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // Never follow a redirect: the call carries the person's token, and a Worker (or something in front of it)
        // answering 3xx must not be able to point this server at another address. A 3xx is answered below as a 502.
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new RevenueError("billing is unreachable right now", 502);
    }
    // A body that is not a JSON object (null, a list, a bare string) is read as empty, so it cannot crash HRVST.
    // Read with a size cap: an oversized or cut-off reply counts as empty instead of being buffered whole.
    const parsed: unknown = await readJsonCapped(res, MAX_REVENUE_REPLY_BYTES);
    const data = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as {
      error?: { message?: unknown; code?: unknown } | string;
    };
    if (!res.ok) {
      const err = data.error && typeof data.error === "object" ? data.error : { message: data.error };
      const message = typeof err.message === "string" && err.message ? err.message.slice(0, 300) : `billing request failed (${res.status})`;
      // Only a client error passes through as is; anything else (a redirect, an odd code, an outage) is a 502.
      // HRVST already accepted the person's sign-in; a 401 from the Worker is the Worker's problem, and passing
      // it on would make a product end the session.
      const status = res.status >= 400 && res.status < 500 && res.status !== 401 ? res.status : 502;
      throw new RevenueError(message, status, typeof err.code === "string" ? err.code : undefined);
    }
    return data as T;
  }
  /**
   * Checkout and the portal must answer with a web address to open; anything else is the Worker's fault, not the person's.
   * The parsed, canonical form is handed on, never the raw text, so a tab, newline or backslash in the reply cannot make
   * the browser open something other than the http(s) address checked here.
   */
  async function link(path: string, token: string, body: Record<string, unknown>): Promise<{ url: string }> {
    const { url } = await call<{ url?: unknown }>(path, token, body);
    let parsed: URL | undefined;
    try {
      parsed = typeof url === "string" ? new URL(url) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!parsed || !["https:", "http:"].includes(parsed.protocol)) throw new RevenueError("billing did not return a page to open", 502);
    return { url: parsed.href };
  }
  return {
    base: root,
    async catalog() {
      const c = await call<{ plans?: Plan[] }>("/v1/catalog", null);
      // Only well-formed plans are shown: a damaged entry from the Worker is left out instead of breaking the whole card.
      return (Array.isArray(c.plans) ? c.plans : []).filter(isPlan);
    },
    async entitlement(token) {
      const e = await call<{ products?: Entitlement[] }>("/v1/me/entitlements", token);
      const found = (Array.isArray(e.products) ? e.products : []).find((p) => p && typeof p === "object" && p.product === PRODUCT);
      return found && typeof found.plan === "string" && typeof found.status === "string" ? found : null;
    },
    checkout: (token, planId, returnUrl, quantity) =>
      link("/v1/subscriptions/checkout", token, { planId, returnUrl, ...(quantity ? { quantity } : {}) }),
    portal: (token, returnUrl) => link("/v1/billing/portal", token, { returnUrl }),
    becomeBusiness: (token, name) => call<unknown>("/v1/me/org", token, { kind: "business", ...(name ? { name } : {}) }),
  };
}

/**
 * True unless this deployment turned billing off.
 * `HRVST_BILLING=off` hides it on a defense deployment of the commercial product.
 * `HRVST_EDITION=mil` hides it as well: the MIL edition has no plan card.
 * Spaces around either value still count.
 */
export function billingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.HRVST_EDITION ?? "").trim().toLowerCase() === "mil") return false;
  return (env.HRVST_BILLING ?? "").trim().toLowerCase() !== "off";
}

/** Buyer Access: switch to a business org, then try Checkout. Before approval this is a pending answer, not an error. */
export async function startBuyerAccess(
  client: RevenueClient,
  token: string,
  returnUrl: string,
  orgName?: string,
): Promise<{ status: "checkout"; url: string } | { status: "pending_approval"; message: string }> {
  await client.becomeBusiness(token, orgName);
  try {
    const { url } = await client.checkout(token, BUYER_PLAN, returnUrl);
    return { status: "checkout", url };
  } catch (error) {
    if (error instanceof RevenueError && error.code === "approval_required") {
      return {
        status: "pending_approval",
        message: "Your account is now a business. Buyer Access opens after Infinitum approves the organisation. You will be able to subscribe here then.",
      };
    }
    throw error;
  }
}
