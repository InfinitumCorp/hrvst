import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { checkSecureBase } from "./cid.ts";

/** The web app's files, read once at start. Only these names are served; nothing else on disk is reachable. */
const DIR = new URL("./app/", import.meta.url);
const ASSETS: Record<string, string> = {
  "app.js": "text/javascript; charset=utf-8",
  "ads.js": "text/javascript; charset=utf-8",
  "cumulus-id.js": "text/javascript; charset=utf-8",
  "i18n.js": "text/javascript; charset=utf-8",
  "hrvst-usage.js": "text/javascript; charset=utf-8",
  "style.css": "text/css; charset=utf-8",
};

/** Public pages the stores require (privacy policy, account deletion). They load only the app's own stylesheet. */
const PAGES: Record<string, string> = {
  "/privacy": "privacy.html",
  "/account/delete": "account-delete.html",
};
const PAGE_CSP = "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The page may load only its own scripts and styles and call only this server; the Cumulus ID
 * button leaves the page by navigation, which no fetch rule governs.
 */
export function appCsp(usageOrigin?: string): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    usageOrigin ? `connect-src 'self' ${usageOrigin}` : "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** The policy when HRVST's own usage goes to this server (the default). */
export const APP_CSP = appCsp();

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export interface WebAppConfig {
  /** Client id registered for HRVST at the Cumulus ID issuer. */
  cidClient: string;
  /** The issuer the button sends people to; can be a mirror that loads in Russia. Must match CID_ISSUER. */
  cidIssuer: string;
  /**
   * Where HRVST's own web and mobile app sends its usage (the collector's endpoint, ending in /v1/usage).
   * Empty: this server's own /v1/usage. Set HRVST_USAGE_ENDPOINT only to point the app at another HRVST
   * server; that server must list this page's origin in its HRVST_USAGE_ORIGINS.
   */
  usageEndpoint: string;
}

/**
 * HRVST_USAGE_ENDPOINT, checked: https (http only on this machine), no user name or password, and a
 * path ending in /v1/usage. The page sends the person's Cumulus ID token there, so a bad value stops
 * the server at start rather than leaking tokens or silently collecting nothing.
 */
export function checkUsageEndpoint(raw: string | undefined): string {
  if (!raw || !raw.trim()) return "";
  const base = checkSecureBase(raw.trim(), "HRVST_USAGE_ENDPOINT");
  if (!/\/v1\/usage$/.test(new URL(base).pathname)) throw new Error("HRVST_USAGE_ENDPOINT must end in /v1/usage");
  return base;
}

export function webAppConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WebAppConfig {
  return {
    cidClient: env.HRVST_CID_CLIENT || "hrvst",
    cidIssuer: (env.CID_ISSUER || "https://id.cumuluscloud.app").replace(/\/+$/, ""),
    usageEndpoint: checkUsageEndpoint(env.HRVST_USAGE_ENDPOINT),
  };
}

/** HRVST's version (package.json), sent as app_version on app.open for device/app-version telemetry. */
const APP_VERSION: string = (() => {
  try {
    const v = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    return typeof v === "string" && /^\d{1,4}(\.\d{1,4}){0,3}$/.test(v) ? v : "";
  } catch {
    return "";
  }
})();

export function createWebApp(config: WebAppConfig = webAppConfigFromEnv()) {
  const page = readFileSync(new URL("index.html", DIR), "utf8")
    // A function replacement, so a "$&", "$'" or "$`" in a configured value is inserted as text, not expanded
    // into the matched placeholder or the rest of the page.
    .replace("{{CID_CLIENT}}", () => escapeAttr(config.cidClient))
    .replace("{{CID_ISSUER}}", () => escapeAttr(config.cidIssuer))
    .replace("{{USAGE_ENDPOINT}}", () => escapeAttr(config.usageEndpoint))
    .replace("{{APP_VERSION}}", () => escapeAttr(APP_VERSION));
  const usageOrigin = config.usageEndpoint ? new URL(config.usageEndpoint).origin : "";
  const csp = appCsp(usageOrigin);
  const pages = new Map(Object.entries(PAGES).map(([path, name]) => [path, readFileSync(new URL(name, DIR))]));
  const files = new Map(Object.keys(ASSETS).map((name) => [
    name,
    readFileSync(name === "hrvst-usage.js" ? new URL("./collector/hrvst-usage.js", import.meta.url) : new URL(name, DIR)),
  ]));

  const headers = (type: string) => ({
    "content-type": type,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-cache",
  });

  /** Answers GET / and GET /app/<file>; returns false for anything else. */
  return function serve(method: string, pathname: string, res: ServerResponse): boolean {
    if (method !== "GET" && method !== "HEAD") return false;
    if (pathname === "/" || pathname === "/index.html") {
      res.writeHead(200, { ...headers("text/html; charset=utf-8"), "content-security-policy": csp });
      res.end(method === "HEAD" ? undefined : page);
      return true;
    }
    const staticPage = pages.get(pathname);
    if (staticPage) {
      res.writeHead(200, { ...headers("text/html; charset=utf-8"), "content-security-policy": PAGE_CSP });
      res.end(method === "HEAD" ? undefined : staticPage);
      return true;
    }
    if (pathname.startsWith("/app/")) {
      const name = pathname.slice("/app/".length);
      const body = Object.prototype.hasOwnProperty.call(ASSETS, name) ? files.get(name) : undefined;
      if (!body) return false;
      res.writeHead(200, headers(ASSETS[name]!));
      res.end(method === "HEAD" ? undefined : body);
      return true;
    }
    return false;
  };
}
