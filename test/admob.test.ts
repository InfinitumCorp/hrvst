import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { AddressInfo } from "node:net";
import { FILES, GOOGLE_TEST_IDS, applyAds, applyManifest, applyPlist, parseIds, problems, readManifest, readPlist } from "../scripts/admob.ts";
import { createHrvstServer } from "../src/server.ts";
import { APP_CSP } from "../src/web-app.ts";

const ADS = readFileSync(FILES.ads, "utf8");

test("the repo ships Google's TEST AdMob ids, marked test, and every copy agrees", () => {
  const ids = parseIds(readFileSync(FILES.ids, "utf8"));
  assert.deepEqual(ids, GOOGLE_TEST_IDS);
  assert.deepEqual(problems(ids, { manifest: readFileSync(FILES.manifest, "utf8"), plist: readFileSync(FILES.plist, "utf8"), ads: ADS }), []);
});

test("admob.json is checked: shape, publisher, and the test flag must match the ids", () => {
  const good = JSON.stringify(GOOGLE_TEST_IDS);
  assert.throws(() => parseIds(good.replace('"test":true', '"test":false')), /TEST ids are in use/);
  assert.throws(() => parseIds(good.replace("~3347511713", "~1")), /app id/);
  assert.throws(() => parseIds(good.replace("/6300978111", "/12")), /ad unit id/);
  const prod = { test: true, android: { appId: "ca-app-pub-1111111111111111~2222222222", banner: "ca-app-pub-1111111111111111/3333333333", interstitial: "ca-app-pub-1111111111111111/4444444444" }, ios: GOOGLE_TEST_IDS.ios };
  assert.throws(() => parseIds(JSON.stringify({ ...prod, ios: prod.android })), /production ids are in use/);
  assert.throws(() => parseIds(JSON.stringify({ ...prod, test: false, ios: { ...prod.android, banner: "ca-app-pub-9999999999999999/3333333333" } })), /another publisher/);
  assert.equal(parseIds(JSON.stringify({ ...prod, test: false, ios: prod.android })).test, false);
});

test("apply writes the Android and iOS app ids once, and again replaces rather than duplicates", () => {
  const manifest = '<manifest>\n    <application>\n        <activity />\n    </application>\n</manifest>\n';
  const plist = "<plist>\n<dict>\n\t<key>A</key>\n\t<true/>\n</dict>\n</plist>\n";
  const m1 = applyManifest(manifest, GOOGLE_TEST_IDS);
  assert.equal(readManifest(m1), GOOGLE_TEST_IDS.android.appId);
  assert.match(m1, /TEST id/);
  assert.equal(applyManifest(m1, GOOGLE_TEST_IDS), m1);
  const p1 = applyPlist(plist, GOOGLE_TEST_IDS);
  assert.equal(readPlist(p1), GOOGLE_TEST_IDS.ios.appId);
  assert.equal(applyPlist(p1, GOOGLE_TEST_IDS), p1);
  assert.equal((p1.match(/cstr6suwn9/g) ?? []).length, 1);
  assert.equal(applyAds(ADS, GOOGLE_TEST_IDS), ADS);
});

type Call = [string, unknown];
/** Run ads.js in a stand-in tab; `native` gives it a Capacitor bridge with a fake AdMob plugin. */
async function runAds(opts: { native?: "android" | "ios"; canRequestAds?: boolean; consent?: "REQUIRED" | "OBTAINED"; viaBridge?: boolean; tracking?: string; now?: () => number }) {
  const calls: Call[] = [];
  const push = (name: string, o: unknown) => calls.push([name, o == null ? o : JSON.parse(JSON.stringify(o))]);
  const listeners = new Map<string, (x: unknown) => void>();
  const admob = {
    initialize: async (o: unknown) => void push("initialize", o),
    requestConsentInfo: async () => { calls.push(["requestConsentInfo", null]); return { status: opts.consent ?? "OBTAINED", isConsentFormAvailable: true, canRequestAds: opts.consent === "REQUIRED" ? false : opts.canRequestAds ?? true }; },
    showConsentForm: async () => { calls.push(["showConsentForm", null]); return { status: "OBTAINED", canRequestAds: opts.canRequestAds ?? true }; },
    trackingAuthorizationStatus: async () => { calls.push(["trackingAuthorizationStatus", null]); return { status: opts.tracking ?? "notDetermined" }; },
    requestTrackingAuthorization: async () => void calls.push(["requestTrackingAuthorization", null]),
    showBanner: async (o: unknown) => void push("showBanner", o),
    prepareInterstitial: async (o: unknown) => { push("prepareInterstitial", o); return {}; },
    showInterstitial: async () => void calls.push(["showInterstitial", null]),
    addListener: async (e: string, fn: (x: unknown) => void) => { listeners.set(e, fn); return { remove() {} }; },
  };
  const capacitor = opts.native ? {
    isNativePlatform: () => true,
    getPlatform: () => opts.native,
    Plugins: opts.viaBridge ? {} : { AdMob: admob },
    nativePromise: (_p: string, m: string, o: unknown) => (admob as unknown as Record<string, (o: unknown) => Promise<unknown>>)[m](o),
    addListener: (_p: string, e: string, fn: (x: unknown) => void) => { listeners.set(e, fn); return { remove() {} }; },
  } : undefined;
  const body = { style: { paddingBottom: "" } };
  const window: Record<string, unknown> = { Capacitor: capacitor };
  runInNewContext(ADS, {
    window, document: { readyState: "complete", body, addEventListener() {} },
    Date: { now: opts.now ?? Date.now }, Promise, Math, Number, JSON,
  });
  const ads = window.HRVSTAds as { ready: Promise<boolean>; breakpoint(): boolean };
  const shown = await ads.ready;
  return { ads, shown, calls, listeners, body };
}

test("in a browser the ad hook does nothing", async () => {
  const { ads, shown, calls } = await runAds({});
  assert.equal(shown, false);
  assert.equal(ads.breakpoint(), false);
  assert.deepEqual(calls, []);
});

for (const platform of ["android", "ios"] as const) {
  test(`on ${platform}: test-mode init, consent, then an adaptive banner with the ${platform} TEST unit; the page is padded`, async () => {
    const { shown, calls, listeners, body } = await runAds({ native: platform });
    assert.equal(shown, true);
    const att = platform === "ios" ? ["trackingAuthorizationStatus", "requestTrackingAuthorization"] : [];
    assert.deepEqual(calls.map((c) => c[0]), ["initialize", ...att, "requestConsentInfo", "showBanner"]);
    assert.deepEqual(calls[0][1], { initializeForTesting: true });
    assert.deepEqual(calls[calls.length - 1][1], { adId: GOOGLE_TEST_IDS[platform].banner, adSize: "ADAPTIVE_BANNER", position: "BOTTOM_CENTER", margin: 0, isTesting: true });
    listeners.get("bannerAdSizeChanged")!({ width: 320, height: 50 });
    assert.equal(body.style.paddingBottom, "50px");
    listeners.get("bannerAdFailedToLoad")!({});
    assert.equal(body.style.paddingBottom, "");
  });
}

test("iOS asks for tracking permission once; an answered prompt is not repeated, and ads run either way", async () => {
  const asked = await runAds({ native: "ios", tracking: "denied" });
  assert.equal(asked.shown, true);
  assert.ok(!asked.calls.some((c) => c[0] === "requestTrackingAuthorization"));
  assert.ok(asked.calls.some((c) => c[0] === "showBanner"));
});

test("the plugin is reached through the bridge when Capacitor.Plugins has no AdMob", async () => {
  const { shown, calls } = await runAds({ native: "android", viaBridge: true });
  assert.equal(shown, true);
  assert.ok(calls.some((c) => c[0] === "showBanner"));
});

test("no ads without consent: the form is shown where required, and a refusal means no banner", async () => {
  const refused = await runAds({ native: "android", consent: "REQUIRED", canRequestAds: false });
  assert.equal(refused.shown, false);
  assert.deepEqual(refused.calls.map((c) => c[0]), ["initialize", "requestConsentInfo", "showConsentForm"]);
  assert.equal(refused.ads.breakpoint(), false);
  const given = await runAds({ native: "ios", consent: "REQUIRED", canRequestAds: true });
  assert.equal(given.shown, true);
});

test("interstitials: none in the first minute, then at most one every four minutes", async () => {
  let now = 1_000_000;
  const { ads, calls } = await runAds({ native: "android", now: () => now });
  assert.equal(ads.breakpoint(), false, "first minute");
  now += 61_000;
  assert.equal(ads.breakpoint(), true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls.filter((c) => c[0] === "prepareInterstitial")[0][1], { adId: GOOGLE_TEST_IDS.android.interstitial, isTesting: true });
  assert.ok(calls.some((c) => c[0] === "showInterstitial"));
  now += 60_000;
  assert.equal(ads.breakpoint(), false, "too soon");
  now += 4 * 60_000;
  assert.equal(ads.breakpoint(), true);
});

test("ads.js is served, the page loads it before app.js, and the CSP is unchanged", async () => {
  assert.equal(APP_CSP, "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  const server = createHrvstServer("svc", async () => null);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${base}/app/ads.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /javascript/);
    const html = await (await fetch(`${base}/`)).text();
    assert.ok(html.indexOf("/app/ads.js") > 0 && html.indexOf("/app/ads.js") < html.indexOf("/app/app.js"));
  } finally {
    await new Promise((r) => server.close(r));
  }
});
