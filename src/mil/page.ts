import { readFileSync } from "node:fs";

const DIR = new URL(".", import.meta.url);

const TYPES: Record<string, string> = {
  "/mil": "text/html; charset=utf-8",
  "/mil/": "text/html; charset=utf-8",
  "/mil/field.js": "text/javascript; charset=utf-8",
  "/mil/field.css": "text/css; charset=utf-8",
};

const FILES: Record<string, string> = {
  "/mil": "field.html",
  "/mil/": "field.html",
  "/mil/field.js": "field.js",
  "/mil/field.css": "field.css",
};

/** Static field page. Served only when the MIL edition is on. */
export function milAsset(pathname: string): { type: string; body: Buffer } | null {
  const name = FILES[pathname];
  if (!name) return null;
  return { type: TYPES[pathname]!, body: readFileSync(new URL(name, DIR)) };
}

export const MIL_PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
