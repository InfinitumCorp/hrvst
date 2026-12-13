// People call HRVST with their Cumulus ID token (from "Sign in with Cumulus ID" in a product).
// The token is checked at the issuer's /api/id/userinfo, and a good answer is cached briefly.
// CID_ISSUER can point at a Cumulus ID mirror that loads in Russia.

import { readBytesCapped } from "./ai/read-capped.mjs";

export const DEFAULT_ISSUER = "https://id.cumuluscloud.app";
/** Largest issuer reply read (userinfo, provider list); a real one is well under 1 KB. */
export const MAX_ISSUER_REPLY_BYTES = 64 * 1024;
const CACHE_MS = 60_000;

/**
 * A service base URL that people's tokens are sent to: https only (plain http only on this machine,
 * for development), no user name or password in it. Returns it without a trailing slash.
 */
export function checkSecureBase(raw: string, name: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new Error(`${name} must use https`);
  if (u.username || u.password) throw new Error(`${name} must not contain a user name or password`);
  return u.origin + u.pathname.replace(/\/+$/, "");
}
const MAX_CACHE = 1000;
/** A token the issuer turned down (401/403) is not asked about again for this long. */
const REJECT_MS = 15_000;

export interface CidProfile {
  cid: string;
  username?: string;
  email?: string;
  /** True only when the issuer says the email address was confirmed (`email_verified: true`). */
  emailVerified?: boolean;
}

/**
 * The issuer could not give an answer (unreachable, timed out, busy, a 5xx, or a reply that is not JSON).
 * It says nothing about the token, so the caller is told to try again (503), not to sign in again (401):
 * a 401 makes the app sign the person out, and an issuer blip must not sign everyone out.
 */
export class CidUnavailableError extends Error {
  constructor() {
    super("Cumulus ID could not be reached");
    this.name = "CidUnavailableError";
  }
}

/** Checks a token; `known` says, without asking the issuer, whether it was accepted a moment ago. */
export type CidVerifier = ((token: string) => Promise<CidProfile | null>) & { known?: (token: string) => boolean };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function createCidVerifier(issuer = process.env.CID_ISSUER || DEFAULT_ISSUER, fetchImpl: Fetch = fetch, now: () => number = Date.now): CidVerifier {
  const base = checkSecureBase(issuer, "CID_ISSUER");
  const cache = new Map<string, { profile: CidProfile | null; until: number }>();
  // The same token arriving several times at once (a page loading in parallel) asks the issuer once.
  const pending = new Map<string, Promise<CidProfile | null>>();
  // When full, expired answers go first, then the least recently used: a flood of made-up tokens pushes out only
  // the oldest entries instead of emptying the cache and sending every signed-in person back to the issuer.
  const remember = (token: string, profile: CidProfile | null, ms: number) => {
    cache.delete(token);
    if (cache.size >= MAX_CACHE) {
      const t = now();
      for (const [key, entry] of cache) if (entry.until <= t) cache.delete(key);
      while (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value!);
    }
    cache.set(token, { profile, until: now() + ms });
  };
  /** The profile behind a Cumulus ID token, or null when the issuer does not accept it; CidUnavailableError when it cannot say. */
  const verify: CidVerifier = function verify(token: string): Promise<CidProfile | null> {
    if (!token || token.length > 8000) return Promise.resolve(null);
    const hit = cache.get(token);
    if (hit && hit.until > now()) {
      // Used again: it moves to the newest end, so people who keep using HRVST are the last pushed out.
      cache.delete(token);
      cache.set(token, hit);
      return Promise.resolve(hit.profile);
    }
    const inFlight = pending.get(token);
    if (inFlight) return inFlight;
    const asked = ask(token).finally(() => pending.delete(token));
    pending.set(token, asked);
    return asked;
  };
  verify.known = (token: string) => {
    const hit = cache.get(token);
    return !!hit && hit.profile !== null && hit.until > now();
  };

  async function ask(token: string): Promise<CidProfile | null> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}/api/id/userinfo`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        // Never follow a redirect: the call carries the person's token, and an issuer address that answers 3xx
        // (a mirror set up wrong, a captive portal, a hijacked host) must not steer this server elsewhere.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new CidUnavailableError();
    }
    if (!res.ok) {
      // The reply's body is not read: cancel it so the connection is freed now, not at garbage collection.
      await res.body?.cancel().catch(() => {});
      // A clear "no" is remembered briefly so a bad token cannot make every request call the issuer;
      // an issuer outage (5xx, busy) is not, so people get back in as soon as it recovers.
      if (res.status === 401 || res.status === 403) remember(token, null, REJECT_MS);
      // A 404/405 means the address has no userinfo endpoint (a mirror set up wrong, a proxy page), not that the token is bad.
      // A redirect is likewise the address's problem, not the token's.
      if ((res.status >= 300 && res.status < 400) || res.status >= 500 || res.status === 404 || res.status === 405 || res.status === 408 || res.status === 429) throw new CidUnavailableError();
      return null;
    }
    let body: (Partial<CidProfile> & { email_verified?: unknown }) | null;
    // Read with a size cap, so a broken or hostile issuer cannot make HRVST buffer an unbounded reply.
    const bytes = await readBytesCapped(res, MAX_ISSUER_REPLY_BYTES);
    // Too large or cut off says nothing about the token.
    if (!bytes) throw new CidUnavailableError();
    try {
      body = JSON.parse(new TextDecoder().decode(bytes)) as (Partial<CidProfile> & { email_verified?: unknown }) | null;
    } catch {
      // A page that is not JSON (a broken mirror, a captive portal) says nothing about the token.
      throw new CidUnavailableError();
    }
    if (!body || typeof body !== "object" || typeof body.cid !== "string" || !body.cid) return null;
    // Only text is taken from the issuer's answer, so an odd username or email cannot reach the rest of HRVST as an object.
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    const profile: CidProfile = { cid: body.cid, username: text(body.username), email: text(body.email), ...(body.email_verified === true ? { emailVerified: true } : {}) };
    remember(token, profile, CACHE_MS);
    return profile;
  }

  return verify;
}

/**
 * Admins for every Infinitum product ("forever admin": may act for any owner and call service-only
 * routes). No admin identity is written in source: the allow-lists come from the deployment's env,
 *   INFINITUM_ADMIN_CIDS / HRVST_ADMIN_CIDS     Cumulus IDs (comma separated): the firmest match
 *   INFINITUM_ADMIN_EMAILS / HRVST_ADMINS       email addresses, matched only when the issuer says the
 *                                               address was confirmed (`email_verified: true`)
 * With none set there are no admins. A username is chosen by the person and never matches.
 */
export const ADMIN_ENV_VARS = ["INFINITUM_ADMIN_EMAILS", "HRVST_ADMINS"] as const;
export const ADMIN_CID_ENV_VARS = ["INFINITUM_ADMIN_CIDS", "HRVST_ADMIN_CIDS"] as const;

export interface Admins {
  emails: Set<string>;
  cids: Set<string>;
}

/** The admins named in env; entries that are not an address (or a plausible CID) are ignored. */
export function adminAddresses(env: NodeJS.ProcessEnv = process.env): Admins {
  const emails = new Set<string>();
  const cids = new Set<string>();
  for (const name of ADMIN_ENV_VARS) {
    for (const raw of (env[name] ?? "").split(",")) {
      const address = raw.trim().toLowerCase();
      if (address.length <= 254 && /^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/.test(address)) emails.add(address);
    }
  }
  for (const name of ADMIN_CID_ENV_VARS) {
    for (const raw of (env[name] ?? "").split(",")) {
      const cid = raw.trim();
      if (cid.length >= 3 && cid.length <= 200 && !/[\s,]/.test(cid)) cids.add(cid);
    }
  }
  return { emails, cids };
}

/** True when the profile's CID is listed, or its issuer-confirmed email is (case ignored). */
export function isAdmin(profile: CidProfile | null | undefined, admins: Admins): boolean {
  if (!profile) return false;
  if (admins.cids.has(profile.cid)) return true;
  return profile.emailVerified === true && typeof profile.email === "string" && admins.emails.has(profile.email.trim().toLowerCase());
}

/**
 * Social sign-in providers that may be named on the sign-in screen. Every other provider the issuer lists
 * is left out, including the retired Amazon sign-in (STORE-LAUNCH-RULES §0), even while the issuer still lists it.
 */
export const SIGN_IN_PROVIDERS = ["google", "apple"] as const;
export type SignInProvider = (typeof SIGN_IN_PROVIDERS)[number];
const PROVIDERS_MS = 5 * 60_000;
const PROVIDERS_FAIL_MS = 30_000;
const providersCache = new Map<string, { value: SignInProvider[]; until: number }>();
const providersPending = new Map<string, Promise<SignInProvider[]>>();

/**
 * The providers the issuer offers right now, restricted to SIGN_IN_PROVIDERS. Asked from
 * `<issuer origin>/api/auth/providers`; any failure answers "none" (the screen then names no provider).
 * Cached for a few minutes, and calls made while the issuer is being asked share that one question, so the
 * sign-in page (public, no token) costs the issuer almost nothing however many people load it at once.
 */
export async function signInProviders(issuer = process.env.CID_ISSUER || DEFAULT_ISSUER, fetchImpl: Fetch = fetch): Promise<SignInProvider[]> {
  let origin: string;
  try {
    origin = new URL(checkSecureBase(issuer, "CID_ISSUER")).origin;
  } catch {
    return [];
  }
  const hit = providersCache.get(origin);
  if (hit && hit.until > Date.now()) return hit.value;
  let asked = providersPending.get(origin);
  if (!asked) {
    asked = askProviders(origin, fetchImpl).finally(() => providersPending.delete(origin));
    providersPending.set(origin, asked);
  }
  return asked;
}

async function askProviders(origin: string, fetchImpl: Fetch): Promise<SignInProvider[]> {
  let value: SignInProvider[] = [];
  let ttl = PROVIDERS_FAIL_MS;
  try {
    const res = await fetchImpl(`${origin}/api/auth/providers`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
    if (res.ok) {
      const bytes = await readBytesCapped(res, MAX_ISSUER_REPLY_BYTES);
      if (!bytes) throw new Error("issuer reply too large");
      const list = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      const ids = Array.isArray(list) ? list.map((p) => (p && typeof p === "object" ? (p as { id?: unknown }).id : undefined)) : [];
      value = SIGN_IN_PROVIDERS.filter((id) => ids.includes(id));
      ttl = PROVIDERS_MS;
    } else {
      await res.body?.cancel().catch(() => {});
    }
  } catch {
    value = [];
  }
  if (providersCache.size >= 20) providersCache.clear();
  providersCache.set(origin, { value, until: Date.now() + ttl });
  return value;
}
