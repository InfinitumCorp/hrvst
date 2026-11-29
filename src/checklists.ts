import type { Category } from "./types.ts";

/**
 * A short checklist per category: the few facts a buyer most often wants about that kind of
 * observation, as typed values instead of free text. Every field is optional; the contributor fills
 * what they saw. "other" has no checklist.
 */
export type FactKind = "yesno" | "number" | "choice" | "text" | "gtin";

export interface FactField {
  key: string;
  kind: FactKind;
  /** choice: the allowed values. */
  options?: readonly string[];
  /** number: inclusive bounds, and whether only whole numbers are allowed. */
  min?: number;
  max?: number;
  whole?: boolean;
  /* gtin: a product barcode (EAN-8, UPC-A, EAN-13 or GTIN-14) with a valid check digit. Not personal
   * data, so it is kept as digits and not run through the privacy filter. */
  /** text: at most this many characters (after trimming). Text goes through the privacy filter. */
  maxLength?: number;
}

export const CHECKLISTS: Readonly<Partial<Record<Category, readonly FactField[]>>> = {
  hazard: [
    { key: "kind", kind: "choice", options: ["trip", "slip", "sharp", "electrical", "traffic", "falling", "other"] },
    { key: "fencedOff", kind: "yesno" },
  ],
  accessibility: [
    { key: "stepFree", kind: "yesno" },
    { key: "steps", kind: "number", min: 0, max: 200, whole: true },
    { key: "ramp", kind: "yesno" },
    { key: "doorWidthCm", kind: "number", min: 30, max: 400, whole: true },
    { key: "accessibleToilet", kind: "yesno" },
  ],
  maintenance: [
    { key: "kind", kind: "choice", options: ["lighting", "pavement", "road", "sign", "bench", "drain", "playground", "other"] },
    { key: "stillUsable", kind: "yesno" },
  ],
  cleanliness: [
    { key: "kind", kind: "choice", options: ["litter", "graffiti", "dumping", "spill", "overflow", "other"] },
    { key: "amount", kind: "choice", options: ["little", "some", "lots"] },
  ],
  price: [
    { key: "item", kind: "text", maxLength: 60 },
    { key: "barcode", kind: "gtin" },
    { key: "price", kind: "number", min: 0, max: 10_000_000 },
    { key: "currency", kind: "choice", options: ["RUB", "USD", "EUR", "other"] },
    { key: "unit", kind: "text", maxLength: 20 },
  ],
  availability: [
    { key: "item", kind: "text", maxLength: 60 },
    { key: "barcode", kind: "gtin" },
    { key: "inStock", kind: "yesno" },
    { key: "onShelf", kind: "number", min: 0, max: 10_000, whole: true },
  ],
  queue: [
    { key: "people", kind: "number", min: 0, max: 1000, whole: true },
    { key: "openCounters", kind: "number", min: 0, max: 200, whole: true },
    { key: "waitMinutes", kind: "number", min: 0, max: 600, whole: true },
  ],
  environment: [
    { key: "kind", kind: "choice", options: ["noise", "smell", "smoke", "water", "light", "other"] },
    { key: "level", kind: "choice", options: ["low", "medium", "high"] },
    // Measured by the phone's microphone on the device (only the number is sent); approximate.
    { key: "loudnessDb", kind: "number", min: 20, max: 130, whole: true },
  ],
};

/** Every key used by any checklist; a market search can ask for packets that have one filled. */
export const FACT_KEYS: ReadonlySet<string> = new Set(Object.values(CHECKLISTS).flatMap((fields) => fields!.map((f) => f.key)));
