// People call HRVST with their Cumulus ID token (from "Sign in with Cumulus ID" in a product).
// The token is checked at the issuer's /api/id/userinfo, and a good answer is cached briefly.
// CID_ISSUER can point at a Cumulus ID mirror that loads in Russia.

export const DEFAULT_ISSUER = "https://id.cumuluscloud.app";
const CACHE_MS = 60_000;
const MAX_CACHE = 1000;
/** A token the issuer turned down (401/403) is not asked about again for this long. */
const REJECT_MS = 15_000;

export interface CidProfile {
  cid: string;
  username?: string;
  email?: string;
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

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function createCidVerifier(issuer = process.env.CID_ISSUER?.trim() || DEFAULT_ISSUER, fetchImpl: Fetch = fetch, now: () => number = Date.now) {
  const base = issuer.trim().replace(/\/+$/, "");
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
  return function verify(token: string): Promise<CidProfile | null> {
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

  async function ask(token: string): Promise<CidProfile | null> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}/api/id/userinfo`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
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
      if (res.status >= 500 || res.status === 404 || res.status === 405 || res.status === 408 || res.status === 429) throw new CidUnavailableError();
      return null;
    }
    let body: Partial<CidProfile> | null;
    try {
      body = (await res.json()) as Partial<CidProfile> | null;
    } catch {
      // A page that is not JSON (a broken mirror, a captive portal) says nothing about the token.
      throw new CidUnavailableError();
    }
    if (!body || typeof body !== "object" || typeof body.cid !== "string" || !body.cid) return null;
    // Only text is taken from the issuer's answer, so an odd username or email cannot reach the rest of HRVST as an object.
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    const profile: CidProfile = { cid: body.cid, username: text(body.username), email: text(body.email) };
    remember(token, profile, CACHE_MS);
    return profile;
  }
}
