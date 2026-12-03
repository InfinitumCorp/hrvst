/*
 * Google AdMob in the HRVST Android and iOS apps (mobile/, Capacitor).
 *
 * In a browser this file does nothing: no ad script, no request, no change to the page or its
 * Content-Security-Policy. Inside the native app it drives the AdMob plugin
 * (@capacitor-community/admob), whose ads are native views drawn over the web view:
 *   - a banner at the bottom of the screen; the page gets bottom padding the height of the
 *     banner so nothing is hidden under it;
 *   - an interstitial at a natural break (after an action finishes), at most once every
 *     INTERSTITIAL_GAP_MS and never in the first minute.
 * Before any ad, Google's consent (UMP) form is shown where the law requires it, and no ad is
 * requested when consent says ads may not be requested. On iOS the App Tracking Transparency
 * prompt comes first; without a yes only non-personalised ads are served.
 *
 * The ad unit ids below are written by `npm run admob -- apply` from mobile/admob.json.
 */
(() => {
  // BEGIN ADMOB IDS (generated from mobile/admob.json; edit that file, not this block)
  const ADMOB = {
    test: true,
    android: { banner: "ca-app-pub-3940256099942544/6300978111", interstitial: "ca-app-pub-3940256099942544/1033173712" },
    ios: { banner: "ca-app-pub-3940256099942544/2934735716", interstitial: "ca-app-pub-3940256099942544/4411468910" },
  };
  // END ADMOB IDS

  const INTERSTITIAL_GAP_MS = 4 * 60_000;
  const FIRST_INTERSTITIAL_AFTER_MS = 60_000;

  const noop = { ready: Promise.resolve(false), breakpoint() { return false; } };
  const cap = window.Capacitor;
  const native = !!(cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform());
  const platform = native && typeof cap.getPlatform === "function" ? cap.getPlatform() : "web";
  const ids = ADMOB[platform];
  const AdMob = native && ids ? plugin() : null;
  if (!AdMob) { window.HRVSTAds = noop; return; }

  /**
   * The page is loaded from the HRVST server, not bundled, so @capacitor/core is not on it. The
   * native bridge exports each plugin as Capacitor.Plugins.<id>; failing that, call it through
   * the bridge's own nativePromise / addListener.
   */
  function plugin() {
    if (cap.Plugins && cap.Plugins.AdMob && typeof cap.Plugins.AdMob.initialize === "function") return cap.Plugins.AdMob;
    if (typeof cap.nativePromise !== "function" || typeof cap.addListener !== "function") return null;
    const call = (name) => (options) => cap.nativePromise("AdMob", name, options || {});
    return {
      initialize: call("initialize"),
      requestConsentInfo: call("requestConsentInfo"),
      showConsentForm: call("showConsentForm"),
      trackingAuthorizationStatus: call("trackingAuthorizationStatus"),
      requestTrackingAuthorization: call("requestTrackingAuthorization"),
      showBanner: call("showBanner"),
      prepareInterstitial: call("prepareInterstitial"),
      showInterstitial: call("showInterstitial"),
      addListener: (event, fn) => Promise.resolve(cap.addListener("AdMob", event, fn)),
    };
  }

  const started = Date.now();
  let lastInterstitial = 0;
  let showing = false;
  let allowed = false;

  function pad(height) {
    const px = Math.max(0, Math.round(Number(height) || 0));
    if (document.body) document.body.style.paddingBottom = px ? `${px}px` : "";
  }

  /**
   * iOS App Tracking Transparency: ask once, before any ad, so personalised ads need a yes. Whatever the
   * answer, ads still run; with "no" Google serves only non-personalised ads (no advertising identifier).
   */
  async function askTracking() {
    if (platform !== "ios" || typeof AdMob.requestTrackingAuthorization !== "function") return;
    try {
      const info = typeof AdMob.trackingAuthorizationStatus === "function" ? await AdMob.trackingAuthorizationStatus() : null;
      if (!info || info.status === "notDetermined") await AdMob.requestTrackingAuthorization();
    } catch { /* no prompt possible: Google then serves non-personalised ads */ }
  }

  async function consent() {
    try {
      await askTracking();
      let info = await AdMob.requestConsentInfo();
      // Status "REQUIRED": the person has not answered yet where an answer is needed (EEA, UK...).
      if (info && info.isConsentFormAvailable && info.status === "REQUIRED") info = await AdMob.showConsentForm();
      return !!(info && info.canRequestAds);
    } catch {
      // No consent answer (offline, or the form failed): request no ads this session.
      return false;
    }
  }

  async function start() {
    try {
      await AdMob.initialize({ initializeForTesting: ADMOB.test });
      allowed = await consent();
      if (!allowed) return false;
      await AdMob.addListener("bannerAdSizeChanged", (size) => pad(size && size.height));
      await AdMob.addListener("bannerAdFailedToLoad", () => pad(0));
      await AdMob.showBanner({ adId: ids.banner, adSize: "ADAPTIVE_BANNER", position: "BOTTOM_CENTER", margin: 0, isTesting: ADMOB.test });
      return true;
    } catch {
      pad(0);
      return false;
    }
  }

  const ready = new Promise((resolve) => {
    const go = () => start().then(resolve, () => resolve(false));
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go); else go();
  });

  /** A natural break in the app (an action just finished). Shows an interstitial when one is due. */
  function breakpoint() {
    const now = Date.now();
    if (!allowed || showing || now - started < FIRST_INTERSTITIAL_AFTER_MS || now - lastInterstitial < INTERSTITIAL_GAP_MS) return false;
    showing = true;
    lastInterstitial = now;
    AdMob.prepareInterstitial({ adId: ids.interstitial, isTesting: ADMOB.test })
      .then(() => AdMob.showInterstitial())
      .catch(() => { /* no fill or failed to show: try again at a later break */ })
      .finally(() => { showing = false; });
    return true;
  }

  window.HRVSTAds = { ready, breakpoint };
})();
