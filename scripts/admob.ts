/**
 * Keeps HRVST's AdMob ids in one place: mobile/admob.json.
 *
 *   npm run admob -- check   fails if the Android manifest, the iOS Info.plist or src/app/ads.js
 *                            disagree with mobile/admob.json (also run by the test suite)
 *   npm run admob -- apply   writes mobile/admob.json into those three files
 *
 * mobile/admob.json ships with Google's official TEST ids ("test": true). Replacing them with
 * HRVST's own production ids is a one-file change followed by `apply`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface AdMobPlatformIds { appId: string; banner: string; interstitial: string }
export interface AdMobIds { test: boolean; android: AdMobPlatformIds; ios: AdMobPlatformIds }

const ROOT = new URL("../", import.meta.url);
export const FILES = {
  ids: new URL("mobile/admob.json", ROOT),
  manifest: new URL("mobile/android/app/src/main/AndroidManifest.xml", ROOT),
  plist: new URL("mobile/ios/App/App/Info.plist", ROOT),
  ads: new URL("src/app/ads.js", ROOT),
};

/** Google's published sample ids. They serve test ads only. */
export const GOOGLE_TEST_IDS: AdMobIds = {
  test: true,
  android: {
    appId: "ca-app-pub-3940256099942544~3347511713",
    banner: "ca-app-pub-3940256099942544/6300978111",
    interstitial: "ca-app-pub-3940256099942544/1033173712",
  },
  ios: {
    appId: "ca-app-pub-3940256099942544~1458002511",
    banner: "ca-app-pub-3940256099942544/2934735716",
    interstitial: "ca-app-pub-3940256099942544/4411468910",
  },
};
const GOOGLE_PUBLISHER = "ca-app-pub-3940256099942544";
/** Google's own SKAdNetwork id; AdMob asks every iOS app to list it. */
const GOOGLE_SKADNETWORK = "cstr6suwn9.skadnetwork";

const APP_ID = /^ca-app-pub-\d{16}~\d{10}$/;
const UNIT_ID = /^ca-app-pub-\d{16}\/\d{10}$/;

export function parseIds(text: string): AdMobIds {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw.test !== "boolean") throw new Error("admob.json: \"test\" must be true or false");
  const platform = (name: "android" | "ios"): AdMobPlatformIds => {
    const p = raw[name] as Record<string, unknown> | undefined;
    if (!p || typeof p !== "object") throw new Error(`admob.json: "${name}" is missing`);
    const appId = String(p.appId ?? ""), banner = String(p.banner ?? ""), interstitial = String(p.interstitial ?? "");
    if (!APP_ID.test(appId)) throw new Error(`admob.json: ${name}.appId is not an AdMob app id (ca-app-pub-…~…)`);
    for (const [k, v] of [["banner", banner], ["interstitial", interstitial]] as const) {
      if (!UNIT_ID.test(v)) throw new Error(`admob.json: ${name}.${k} is not an AdMob ad unit id (ca-app-pub-…/…)`);
      if (v.split("/")[0] !== appId.split("~")[0]) throw new Error(`admob.json: ${name}.${k} belongs to another publisher than ${name}.appId`);
    }
    return { appId, banner, interstitial };
  };
  const ids: AdMobIds = { test: raw.test, android: platform("android"), ios: platform("ios") };
  const usesTestIds = [ids.android, ids.ios].some((p) => p.appId.startsWith(GOOGLE_PUBLISHER));
  // Google's sample ids with "test": false would ship test ads as if they were real ones, and real ids
  // with "test": true would mark production traffic as testing.
  if (usesTestIds && !ids.test) throw new Error("admob.json: Google's TEST ids are in use, so \"test\" must stay true");
  if (!usesTestIds && ids.test) throw new Error("admob.json: production ids are in use, so set \"test\" to false");
  return ids;
}

const MANIFEST_META = "com.google.android.gms.ads.APPLICATION_ID";

export function applyManifest(xml: string, ids: AdMobIds): string {
  const tag = `<meta-data android:name="${MANIFEST_META}" android:value="${ids.android.appId}" />`;
  const comment = ids.test ? "<!-- AdMob app id: Google TEST id, replace via mobile/admob.json -->" : "<!-- AdMob app id (mobile/admob.json) -->";
  const existing = /[ \t]*(<!-- AdMob app id[^>]*-->\s*)?<meta-data\s+android:name="com\.google\.android\.gms\.ads\.APPLICATION_ID"[^>]*\/>\n?/;
  const block = `        ${comment}\n        ${tag}\n`;
  if (existing.test(xml)) return xml.replace(existing, block);
  if (!xml.includes("</application>")) throw new Error("AndroidManifest.xml has no <application>");
  return xml.replace(/([ \t]*)<\/application>/, `\n${block}$1</application>`);
}

export function readManifest(xml: string): string | null {
  const m = xml.match(/android:name="com\.google\.android\.gms\.ads\.APPLICATION_ID"\s+android:value="([^"]*)"/);
  return m ? m[1] : null;
}

export function applyPlist(plist: string, ids: AdMobIds): string {
  let out = plist;
  const key = /\t<key>GADApplicationIdentifier<\/key>\s*<string>[^<]*<\/string>\n/;
  const entry = `\t<key>GADApplicationIdentifier</key>\n\t<string>${ids.ios.appId}</string>\n`;
  out = key.test(out) ? out.replace(key, entry) : out.replace(/<\/dict>\s*<\/plist>\s*$/, `${entry}</dict>\n</plist>\n`);
  if (!out.includes("<key>SKAdNetworkItems</key>")) {
    out = out.replace(/<\/dict>\s*<\/plist>\s*$/, `\t<key>SKAdNetworkItems</key>\n\t<array>\n\t\t<dict>\n\t\t\t<key>SKAdNetworkIdentifier</key>\n\t\t\t<string>${GOOGLE_SKADNETWORK}</string>\n\t\t</dict>\n\t</array>\n</dict>\n</plist>\n`);
  }
  return out;
}

export function readPlist(plist: string): string | null {
  const m = plist.match(/<key>GADApplicationIdentifier<\/key>\s*<string>([^<]*)<\/string>/);
  return m ? m[1] : null;
}

const ADS_BLOCK = /(\/\/ BEGIN ADMOB IDS[^\n]*\n)[\s\S]*?(\s*\/\/ END ADMOB IDS)/;

export function applyAds(js: string, ids: AdMobIds): string {
  if (!ADS_BLOCK.test(js)) throw new Error("ads.js has no ADMOB IDS block");
  const body = [
    "  const ADMOB = {",
    `    test: ${ids.test},`,
    `    android: { banner: ${JSON.stringify(ids.android.banner)}, interstitial: ${JSON.stringify(ids.android.interstitial)} },`,
    `    ios: { banner: ${JSON.stringify(ids.ios.banner)}, interstitial: ${JSON.stringify(ids.ios.interstitial)} },`,
    "  };",
  ].join("\n");
  return js.replace(ADS_BLOCK, (_m, begin: string, end: string) => `${begin}${body}${end}`);
}

/** Every place the ids live, compared with admob.json. Empty when all agree. */
export function problems(ids: AdMobIds, files: { manifest: string; plist: string; ads: string }): string[] {
  const out: string[] = [];
  if (readManifest(files.manifest) !== ids.android.appId) out.push("AndroidManifest.xml: AdMob app id differs from mobile/admob.json");
  if (readPlist(files.plist) !== ids.ios.appId) out.push("Info.plist: GADApplicationIdentifier differs from mobile/admob.json");
  if (!files.plist.includes(GOOGLE_SKADNETWORK)) out.push("Info.plist: Google's SKAdNetwork id is missing");
  if (applyAds(files.ads, ids) !== files.ads) out.push("src/app/ads.js: ad unit ids differ from mobile/admob.json");
  return out;
}

function main(command: string | undefined): number {
  const ids = parseIds(readFileSync(FILES.ids, "utf8"));
  const read = () => ({ manifest: readFileSync(FILES.manifest, "utf8"), plist: readFileSync(FILES.plist, "utf8"), ads: readFileSync(FILES.ads, "utf8") });
  if (command === "apply") {
    const f = read();
    writeFileSync(FILES.manifest, applyManifest(f.manifest, ids));
    writeFileSync(FILES.plist, applyPlist(f.plist, ids));
    writeFileSync(FILES.ads, applyAds(f.ads, ids));
  } else if (command !== "check") {
    console.error("usage: admob.ts check|apply");
    return 2;
  }
  const found = problems(ids, read());
  for (const p of found) console.error(p);
  if (!found.length) console.log(`AdMob ids agree (${ids.test ? "Google TEST ids: replace before a store release" : "production ids"}).`);
  return found.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv[2]);
