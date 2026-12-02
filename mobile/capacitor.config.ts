import type { CapacitorConfig } from "@capacitor/cli";

/*
 * The HRVST app on Android and iOS is the HRVST web app, loaded from the HRVST server.
 *
 * HRVST_MOBILE_URL is that server's public https address. It is read when you run `cap sync`
 * and baked into the native projects; nothing here invents a host. Without it the app opens
 * www/index.html, which only says the address is missing.
 *
 * CID_ISSUER is the Cumulus ID issuer (default https://id.cumuluscloud.app, or a mirror that
 * loads in Russia). Sign-in navigates there and back, so it must stay inside the app.
 */
const serverUrl = (process.env.HRVST_MOBILE_URL || "").trim().replace(/\/+$/, "");
const issuer = (process.env.CID_ISSUER || "https://id.cumuluscloud.app").trim();

function host(url: string): string {
  try { return new URL(url).host; } catch { return ""; }
}

if (serverUrl && !/^https:\/\//.test(serverUrl) && !/^http:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/.test(serverUrl)) {
  throw new Error("HRVST_MOBILE_URL must be https (http only for localhost or the Android emulator's 10.0.2.2)");
}

const config: CapacitorConfig = {
  appId: "com.infinitumcorp.hrvst",
  appName: "HRVST",
  webDir: "www",
  server: serverUrl
    ? {
        url: serverUrl,
        cleartext: serverUrl.startsWith("http://"),
        allowNavigation: [host(serverUrl), host(issuer)].filter(Boolean),
      }
    : undefined,
  android: { allowMixedContent: false },
};

export default config;
