// People call HRVST with their Cumulus ID token (from "Sign in with Cumulus ID" in a product).
// The token is checked at the issuer's /api/id/userinfo, and a good answer is cached briefly.
// CID_ISSUER can point at a Cumulus ID mirror that loads in Russia.

export const DEFAULT_ISSUER = "https://id.cumuluscloud.app";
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
/** A token the issuer turned down is not asked about again for this long. */
const REJECT_MS = 30_000;
const MAX_CACHE = 1000;

export interface CidProfile {
  cid: string;
  username?: string;
  email?: string;
  /** True only when the issuer says the email address was confirmed (`email_verified: true`). */
  emailVerified?: boolean;
}

/**
 * The issuer could not answer (unreachable, timed out, a server error or a reply without a CID). Not the
 * token's fault: the caller should hear "try again", not "sign in again".
 */
export class CidUnavailableError extends Error {
  constructor(reason: string) {
    super(`Cumulus ID could not be reached (${reason})`);
    this.name = "CidUnavailableError";
  }
}

/** Checks a token; `known` says, without asking the issuer, whether it was accepted a moment ago. */
export type CidVerifier = ((token: string) => Promise<CidProfile | null>) & { known?: (token: string) => boolean };

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A small cache whose oldest entry goes first once it is full. */
function boundedCache<V>(max: number) {
  const map = new Map<string, { value: V; until: number }>();
  return {
    get(key: string): V | undefined {
      const hit = map.get(key);
      if (!hit) return undefined;
      if (hit.until > Date.now()) return hit.value;
      map.delete(key);
      return undefined;
    },
    set(key: string, value: V, ms: number) {
      map.delete(key);
      if (map.size >= max) map.delete(map.keys().next().value!);
      map.set(key, { value, until: Date.now() + ms });
    },
  };
}

export function createCidVerifier(issuer = process.env.CID_ISSUER || DEFAULT_ISSUER, fetchImpl: Fetch = fetch): CidVerifier {
  const base = checkSecureBase(issuer, "CID_ISSUER");
  const accepted = boundedCache<CidProfile>(MAX_CACHE);
  const rejected = boundedCache<true>(MAX_CACHE);
  /** Several requests with the same token at once share one question to the issuer. */
  const inFlight = new Map<string, Promise<CidProfile | null>>();

  async function ask(token: string): Promise<CidProfile | null> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}/api/id/userinfo`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // The issuer could not be reached: not the token's fault, so it is not remembered as rejected.
      throw new CidUnavailableError("no answer");
    }
    if (res.status === 401 || res.status === 403) {
      rejected.set(token, true, REJECT_MS);
      return null;
    }
    if (res.status >= 500 || res.status === 429) throw new CidUnavailableError(`status ${res.status}`);
    // Any other refusal (a malformed token) is the token's.
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as (Partial<CidProfile> & { email_verified?: unknown }) | null;
    if (!body || typeof body.cid !== "string" || !body.cid) throw new CidUnavailableError("a reply without a CID");
    const profile: CidProfile = { cid: body.cid, username: body.username, email: body.email, ...(body.email_verified === true ? { emailVerified: true } : {}) };
    accepted.set(token, profile, CACHE_MS);
    return profile;
  }

  /**
   * The profile behind a Cumulus ID token, or null when the issuer does not accept it. Throws
   * CidUnavailableError when the issuer cannot say.
   */
  const verify: CidVerifier = async function verify(token: string): Promise<CidProfile | null> {
    if (!token || token.length > 8000) return null;
    const hit = accepted.get(token);
    if (hit) return hit;
    if (rejected.get(token)) return null;
    const pending = inFlight.get(token);
    if (pending) return pending;
    const asking = ask(token).finally(() => inFlight.delete(token));
    inFlight.set(token, asking);
    return asking;
  };
  verify.known = (token: string) => accepted.get(token) !== undefined;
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

/**
 * The providers the issuer offers right now, restricted to SIGN_IN_PROVIDERS. Asked from
 * `<issuer origin>/api/auth/providers`; any failure answers "none" (the screen then names no provider).
 * Cached for a few minutes, so the sign-in page costs the issuer almost nothing.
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
  let value: SignInProvider[] = [];
  let ttl = PROVIDERS_FAIL_MS;
  try {
    const res = await fetchImpl(`${origin}/api/auth/providers`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
    if (res.ok) {
      const list = (await res.json()) as unknown;
      const ids = Array.isArray(list) ? list.map((p) => (p && typeof p === "object" ? (p as { id?: unknown }).id : undefined)) : [];
      value = SIGN_IN_PROVIDERS.filter((id) => ids.includes(id));
      ttl = PROVIDERS_MS;
    }
  } catch {
    value = [];
  }
  if (providersCache.size >= 20) providersCache.clear();
  providersCache.set(origin, { value, until: Date.now() + ttl });
  return value;
}
