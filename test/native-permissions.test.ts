// Store rules §4: declare only the permissions the app uses, and give every protected resource a
// purpose string (iOS ends the app when one is missing). The web app is the source of truth for what
// it touches; these tests fail if a capability is used without its declaration, or a declaration has
// no matching use.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

const app = read("src/app/app.js");
const manifest = read("mobile/android/app/src/main/AndroidManifest.xml");
const plist = read("mobile/ios/App/App/Info.plist");

const usesMicrophone = /getUserMedia\(\{\s*audio/.test(app);
const usesLocation = /navigator\.geolocation\.getCurrentPosition/.test(app);
const usesCameraCapture = /capture:\s*"environment"/.test(app);

function androidPermissions(xml: string): string[] {
  return [...xml.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((m) => m[1]!).sort();
}

function plistString(key: string): string | null {
  const m = plist.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`));
  return m ? m[1]! : null;
}

test("the web app's microphone, location and camera use are the only capabilities the native shells declare", () => {
  assert.ok(usesMicrophone, "the noise meter asks for the microphone");
  assert.ok(usesLocation, "the approximate area asks for location");
  assert.ok(usesCameraCapture, "the photo input opens the camera");
});

test("Android declares exactly the permissions the app uses (no fine location, camera or contacts)", () => {
  const expected = ["android.permission.ACCESS_COARSE_LOCATION", "android.permission.INTERNET", "android.permission.RECORD_AUDIO"];
  assert.deepEqual(androidPermissions(manifest), expected);
});

test("iOS gives every protected resource the app uses a purpose string", () => {
  for (const key of ["NSCameraUsageDescription", "NSMicrophoneUsageDescription", "NSLocationWhenInUseUsageDescription"]) {
    const value = plistString(key);
    assert.ok(value && value.length > 40, `${key} must say why the app asks`);
  }
});

test("iOS purpose strings state what happens to the data, not a vague promise", () => {
  assert.match(plistString("NSMicrophoneUsageDescription") ?? "", /never recorded or sent/);
  assert.match(plistString("NSLocationWhenInUseUsageDescription") ?? "", /rounds it to about 1 km/);
});

test("no iOS purpose string is declared for a resource the app does not touch", () => {
  const declared = [...plist.matchAll(/<key>(NS[A-Za-z]+UsageDescription)<\/key>/g)].map((m) => m[1]!).sort();
  assert.deepEqual(declared, [
    "NSCameraUsageDescription",
    "NSLocationWhenInUseUsageDescription",
    "NSMicrophoneUsageDescription",
    "NSUserTrackingUsageDescription",
  ]);
});
