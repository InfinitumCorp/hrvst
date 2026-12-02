// People call HRVST with their Cumulus ID token (from "Sign in with Cumulus ID" in a product).
// The token is checked at the issuer's /api/id/userinfo, and a good answer is cached briefly.
// CID_ISSUER can point at a Cumulus ID mirror that loads in Russia.

export const DEFAULT_ISSUER = "https://id.cumuluscloud.app";
const CACHE_MS = 60_000;
const MAX_CACHE = 1000;

export interface CidProfile {
  cid: string;
  username?: string;
  email?: string;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export function createCidVerifier(issuer = process.env.CID_ISSUER || DEFAULT_ISSUER, fetchImpl: Fetch = fetch) {
  const base = issuer.replace(/\/+$/, "");
  const cache = new Map<string, { profile: CidProfile; until: number }>();
  /** The profile behind a Cumulus ID token, or null when the issuer does not accept it. */
  return async function verify(token: string): Promise<CidProfile | null> {
    if (!token || token.length > 8000) return null;
    const hit = cache.get(token);
    if (hit && hit.until > Date.now()) return hit.profile;
    let res: Response;
    try {
      res = await fetchImpl(`${base}/api/id/userinfo`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return null;
    }
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as Partial<CidProfile> | null;
    if (!body || typeof body.cid !== "string" || !body.cid) return null;
    const profile: CidProfile = { cid: body.cid, username: body.username, email: body.email };
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(token, { profile, until: Date.now() + CACHE_MS });
    return profile;
  };
}

/**
 * Admins for every Infinitum product ("forever admin" capability: always admitted, may act for any
 * owner, may call service-only routes). No admin identity is written in source. The allow-list is
 * read from the deployment's env / secret store, so it can be rotated without a code change:
 *   INFINITUM_ADMIN_EMAILS  shared allow-list across Infinitum products (comma separated)
 *   HRVST_ADMINS            optional HRVST-only extras (comma separated)
 * With neither variable set there are no admins.
 */
export const ADMIN_ENV_VARS = ["INFINITUM_ADMIN_EMAILS", "HRVST_ADMINS"] as const;

/** The admin addresses named in env (lowercased; entries that are not an address are ignored). */
export function adminAddresses(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>();
  for (const name of ADMIN_ENV_VARS) {
    for (const raw of (env[name] ?? "").split(",")) {
      const address = raw.trim().toLowerCase();
      if (/^[^@\s]+@[^@\s]+$/.test(address) && address.length <= 254) out.add(address);
    }
  }
  return out;
}

/** The identifiers on a profile that can name an admin: email, and username or cid if they are an address. */
function profileAddresses(profile: CidProfile | null | undefined): string[] {
  if (!profile) return [];
  return [profile.email, profile.username, profile.cid]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .map((v) => v.trim().toLowerCase());
}

/** True when the verified profile matches an address in `admins` (see adminAddresses), case-insensitively. */
export function isAdmin(profile: CidProfile | null | undefined, admins: Set<string> = adminAddresses()): boolean {
  if (admins.size === 0) return false;
  return profileAddresses(profile).some((a) => admins.has(a));
}
