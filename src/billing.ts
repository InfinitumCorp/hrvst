import { HrvstError } from "./domain.ts";

export const DEFAULT_REVENUE_URL = "https://infinitum-revenue.infinitumcorp.workers.dev";
export const PRODUCT = "hrvst";
export const BUYER_PLAN = "hrvst_buyer";

// Plans and billing for [HRVST], paid through Stripe via Infinitum's central revenue Worker.
// HRVST never holds a Stripe key. It forwards the signed-in person's Cumulus ID token to the
// revenue Worker, which answers with a Stripe Checkout or customer-portal URL for the product to open.
// REVENUE_URL makes the Worker configurable (for example a mirror that loads in Russia).
// Billing is off when HRVST_BILLING=off; set that on any MIL or defense deployment.