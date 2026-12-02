# [HRVST] for Android and iOS

A Capacitor shell around the HRVST web app, with Google AdMob. The app loads the web app from
the HRVST server, so features and sign-in (Cumulus ID) are the same as in a browser.

## Build

```sh
cd mobile
npm ci
HRVST_MOBILE_URL=https://<your HRVST server> npx cap sync   # CID_ISSUER too, for a mirror
cd android && ./gradlew assembleDebug                         # Android (needs the Android SDK)
npx cap open ios                                              # iOS (Xcode on a Mac)
```

`HRVST_MOBILE_URL` must be https (http only for `localhost` or the emulator's `10.0.2.2`). Without
it the app shows a page saying the address is missing. Register the app's origin with the
Cumulus ID issuer like any other HRVST site.

## AdMob

**The ids in `admob.json` are Google's official TEST ids** (`"test": true`). They show test ads and
earn nothing. Before a store release:

1. Create HRVST's own app and ad units (banner, interstitial) for Android and iOS in AdMob.
2. Put them in `admob.json` and set `"test": false`.
3. `npm run admob -- apply` (from the repository root) writes them into `AndroidManifest.xml`,
   `ios/App/App/Info.plist` and `src/app/ads.js`; `npm run admob -- check` (and the test suite)
   fails if those ever disagree.

Never reuse another product's ad units.

What the app does (`src/app/ads.js`): Google's consent form (UMP) where the law requires it, and
no ads when consent says ads may not be requested; an adaptive banner at the bottom (the page is
padded by its height); an interstitial after an action finishes, at most once every four minutes
and never in the first minute. In a browser the script does nothing and the web app's
Content-Security-Policy is unchanged.
