import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
// The market list, from its search counter to the end of renderMarket (just before renderMissions).
const MARKET = APP.slice(APP.indexOf("  let marketSeq = 0;"), APP.indexOf("  function renderMissions("));

test("a slow earlier market search cannot overwrite the list from a newer one", async () => {
  const shown: string[][] = [];
  const replies: Array<(v: unknown) => void> = [];
  const api = () => new Promise((resolve) => replies.push(resolve));
  const filter = { q: "" };
  const el = { replaceChildren() {}, hidden: false };
  const make = new Function(
    "$", "FormData", "api", "fill", "h", "chip", "detailChips", "t", "when", "status", "act", "confirm", "roughPosition", "board", "me", "marketThread",
    `${MARKET}\nreturn { renderMarket };`,
  );
  const { renderMarket } = make(
    () => el,
    class { get(k: string) { return k === "q" ? filter.q : null; } },
    api,
    (_list: unknown, items: string[]) => shown.push(items),
    (_tag: string, _attrs: unknown, ...children: unknown[]) => String(children[0]),
    (x: unknown) => x,
    () => [],
    (s: string) => s,
    (s: string) => s,
    () => {},
    () => {},
    () => true,
    async () => ({ lat: 0, lon: 0 }),
    { packets: [], grants: [] },
    "cid:me",
    null,
  ) as { renderMarket: () => Promise<void> };
  const listing = (placeLabel: string) => ({ id: placeLabel, placeLabel, quality: 0.9, permittedUses: ["research"], priceCredits: 5, expiresAt: "2027-01-01T00:00:00Z", threadSize: 1 });

  filter.q = "old";
  const first = renderMarket();
  filter.q = "new";
  const second = renderMarket();
  replies[1]!([listing("Newer")]);
  await second;
  replies[0]!([listing("Older")]);
  await first;
  assert.deepEqual(shown, [["Newer"]], "the older answer, arriving last, is dropped");
});
