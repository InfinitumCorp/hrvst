import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
// The photo cache, from its size to the end of loadPhoto (just before photoImg).
const CACHE = APP.slice(APP.indexOf("  const PHOTO_CACHE = 30;"), APP.indexOf("  /** An <img> that fills in once the photo has loaded. */"));

/** Runs the app's photo cache with a fake fetch; `fail` makes a path answer 500. */
function harness(fail = new Set<string>()) {
  const fetched: string[] = [];
  const fetch = async (path: string) => {
    fetched.push(path);
    await new Promise((r) => setTimeout(r, 1));
    return fail.has(path) ? { ok: false, status: 500 } : { ok: true, blob: async () => path };
  };
  class FileReader {
    result = "";
    onload: () => void = () => {};
    onerror: () => void = () => {};
    readAsDataURL(blob: string) {
      this.result = `data:image/jpeg;base64,${blob}`;
      queueMicrotask(() => this.onload());
    }
  }
  const make = new Function("fetch", "FileReader", "window", "t", `${CACHE}\nreturn { photoData, photoCache };`);
  const out = make(fetch, FileReader, { CumulusID: { token: () => "tok" } }, (s: string) => s) as {
    photoData: (path: string, digest: string) => Promise<string>;
    photoCache: Map<string, unknown>;
  };
  return { ...out, fetched, fail };
}

test("a photo shown twice while loading is fetched once", async () => {
  const h = harness();
  const [a, b] = await Promise.all([h.photoData("/p/1", "d1"), h.photoData("/p/1", "d1")]);
  assert.equal(a, "data:image/jpeg;base64,/p/1");
  assert.equal(b, a);
  assert.deepEqual(h.fetched, ["/p/1"]);
});

test("the cache keeps at most 30 photos, dropping the least recently shown", async () => {
  const h = harness();
  for (let i = 0; i < 30; i++) await h.photoData(`/p/${i}`, "d");
  await h.photoData("/p/0", "d"); // shown again: now the newest
  await h.photoData("/p/30", "d");
  assert.equal(h.photoCache.size, 30);
  const before = h.fetched.length;
  await h.photoData("/p/0", "d");
  assert.equal(h.fetched.length, before, "/p/0 was kept");
  await h.photoData("/p/1", "d");
  assert.equal(h.fetched.length, before + 1, "/p/1 was the one dropped");
});

test("a failed load is forgotten, so the next redraw tries again", async () => {
  const h = harness(new Set(["/p/x"]));
  await assert.rejects(h.photoData("/p/x", "d"));
  h.fail.clear();
  assert.equal(await h.photoData("/p/x", "d"), "data:image/jpeg;base64,/p/x");
  assert.deepEqual(h.fetched, ["/p/x", "/p/x"]);
});
