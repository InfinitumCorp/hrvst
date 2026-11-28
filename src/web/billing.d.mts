export interface Plan {
  id: string;
  product: string;
  name: string;
  channel: "self_serve" | "sales_assisted" | "contract";
  priceCents: number;
  interval: "month" | "year";
  perSeat?: boolean;
  included?: Record<string, number>;
  features?: string[];
  trialDays?: number;
  allowedKinds?: string[];
}

export interface Entitlement {
  product: string;
  plan: string;
  status: string;
  seats?: number;
}

export const PRODUCT: "hrvst";
export const APPROVAL_MESSAGE: string;
export function formatPrice(p: Pick<Plan, "priceCents" | "interval" | "perSeat">): string;
export function visiblePlans(catalog: { plans?: Plan[] } | null | undefined): Plan[];
export function businessOnly(plan: Pick<Plan, "allowedKinds">): boolean;
export function billingNotice(search: string): string | null;

export class BillingError extends Error {
  constructor(message: string, code?: string, status?: number);
  code?: string;
  status?: number;
}

export function createBillingClient(options: {
  revenueUrl: string;
  token: () => string | null;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}): {
  plans(): Promise<Plan[]>;
  current(): Promise<Entitlement | null>;
  checkout(plan: Plan, returnUrl: string, orgName?: string): Promise<string>;
  portal(returnUrl: string): Promise<string>;
};

export function mountBilling(root: HTMLElement): void;
