import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../src/app/app.js", import.meta.url), "utf8");
const between = (from: string, to: string) => APP.slice(APP.indexOf(from), APP.indexOf(to, APP.indexOf(from)));
const FACT_FORM = between("  function factForm(", "  /** What changed since");
const REUSE = between("  function reuseCapture(", "  async function load(");

type Input = { value: string; checked?: boolean; focus?: () => void };

/** The app's reuseCapture() and factForm() on a fake capture form. */
function harness(typed: string, agrees = true) {
  const names = ["note", "placeLabel", "placeClass", "category", "severity", "tags", "shareArea"];
  const elements: Record<string, Input> = Object.fromEntries(names.map((n) => [n, { value: "", focus: () => {} }]));
  elements.note.value = typed;
  elements.shareArea.checked = true;
  const h = (tag: string) => ({ tag, value: "" });
  const checklists = { price: [{ key: "item", kind: "text" }, { key: "price", kind: "number" }, { key: "inStock", kind: "yesno" }] };
  const make = new Function(
    "$", "confirm", "t", "status", "h", "checklists", "factLabel", "scanButton", "meterButton", "FACT_OPTION",
    `${FACT_FORM}
    let captureFacts;
    const showCaptureFacts = () => { captureFacts = factForm($("capture-form").elements.category.value); };
    ${REUSE}
    return { reuseCapture, facts: () => captureFacts && captureFacts.read() };`,
  );
  const app = make(() => ({ elements }), () => agrees, (s: string) => s, () => {}, h, checklists, (s: string) => s, () => null, () => null, {}) as {
    reuseCapture: (body: unknown) => void;
    facts: () => Record<string, unknown> | undefined;
  };
  return { ...app, elements };
}

const body = {
  note: "Milk is dearer", placeLabel: "Corner shop", placeClass: "shop", category: "price", severity: 2,
  tags: ["milk", "dairy"], facts: { item: "Milk", price: 99.5, inStock: false },
  area: { lat: 55.75, lon: 37.62 }, clientRef: "abcdefgh1234", observedAt: "2026-12-01T10:00:00.000Z",
};

test("a refused capture goes back into the form with its checklist answers, without the area", () => {
  const h = harness("");
  h.reuseCapture(body);
  const value = (n: string) => h.elements[n].value;
  assert.deepEqual(
    ["note", "placeLabel", "placeClass", "category", "tags"].map(value),
    ["Milk is dearer", "Corner shop", "shop", "price", "milk, dairy"],
  );
  assert.equal(String(value("severity")), "2");
  assert.equal(h.elements.shareArea.checked, false);
  assert.deepEqual(h.facts(), body.facts);
});

test("a note already typed in the form is replaced only if the person agrees", () => {
  const h = harness("half a note", false);
  h.reuseCapture(body);
  assert.equal(h.elements.note.value, "half a note");
  assert.equal(h.elements.placeLabel.value, "");
});
