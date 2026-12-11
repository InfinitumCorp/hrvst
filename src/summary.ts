import { CHECKLISTS, type FactKind } from "./checklists.ts";
import type { Category, Packet } from "./types.ts";

/**
 * Checklist summaries: figures over many listed packets of one category, never any single packet's
 * answers. A buyer gets medians, yes-shares and option counts; free text and barcodes are left out.
 */
export const SUMMARY_MIN_PACKETS = 5;
export const SUMMARY_MIN_PEOPLE = 3;
export const SUMMARY_PRICE_PER_PACKET = 4;
/** The newest this many packets count; older ones are left out of a summary. */
export const SUMMARY_MAX_PACKETS = 500;

export interface FieldSummary {
  key: string;
  kind: FactKind;
  /** How many packets answered this field (price: in the figures' currency). Figures appear only when at least SUMMARY_MIN_PACKETS did, from at least SUMMARY_MIN_PEOPLE people. */
  answered: number;
  median?: number;
  min?: number;
  max?: number;
  /** yesno: the share that said yes, 0 to 1, two decimals. */
  yesShare?: number;
  /** choice: how many picked each option. */
  options?: Record<string, number>;
  /** price: the currency the figures are in. Prices in other currencies are left out of them. */
  currency?: string;
}

export interface FactSummary {
  category: Category;
  packets: number;
  contributors: number;
  /** The oldest and newest observation in it (when seen if known, else when packaged). */
  from: string;
  to: string;
  fields: FieldSummary[];
}

const SUMMED: ReadonlySet<FactKind> = new Set(["number", "yesno", "choice"]);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const m = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(m * 100) / 100;
}

/** Currencies a price median can be stated in; "other" could be any of many, so it never is. */
const PRICE_CURRENCIES = ["RUB", "USD", "EUR"];

/**
 * Prices in different currencies cannot share one median. When priced packets name a currency, the
 * figures use only the most common one (ties go to the earlier in PRICE_CURRENCIES). With none named,
 * only prices that give no currency count: "other" prices may each be a different currency, so they
 * never join a median.
 */
function priceGroup(packets: Packet[]): { currency?: string; packets: Packet[] } {
  const priced = packets.filter((p) => p.facts?.price !== undefined);
  let best: { currency?: string; packets: Packet[] } = { packets: priced.filter((p) => p.facts?.currency === undefined) };
  let bestCount = 0;
  for (const c of PRICE_CURRENCIES) {
    const group = priced.filter((p) => p.facts?.currency === c);
    if (group.length > bestCount) {
      best = { currency: c, packets: group };
      bestCount = group.length;
    }
  }
  return best;
}

export function summarise(category: Category, packets: Packet[]): FactSummary {
  const fields = (CHECKLISTS[category] ?? []).filter((f) => SUMMED.has(f.kind));
  const seen = packets.map((p) => p.observedAt ?? p.createdAt).sort();
  return {
    category,
    packets: packets.length,
    contributors: new Set(packets.map((p) => p.owner)).size,
    from: seen[0] ?? "",
    to: seen[seen.length - 1] ?? "",
    fields: fields.map((f) => {
      const price = category === "price" && f.key === "price" ? priceGroup(packets) : undefined;
      const answering = (price?.packets ?? packets).filter((p) => p.facts?.[f.key] !== undefined);
      const values = answering.map((p) => p.facts![f.key]!);
      const out: FieldSummary = { key: f.key, kind: f.kind, answered: values.length, ...(price?.currency ? { currency: price.currency } : {}) };
      // Figures need enough answers and enough people behind them, so no field shows one person's values.
      if (values.length < SUMMARY_MIN_PACKETS || new Set(answering.map((p) => p.owner)).size < SUMMARY_MIN_PEOPLE) return out;
      if (f.kind === "number") {
        const nums = values as number[];
        return { ...out, median: median(nums), min: Math.min(...nums), max: Math.max(...nums) };
      }
      if (f.kind === "yesno") return { ...out, yesShare: Math.round((values.filter((v) => v === true).length / values.length) * 100) / 100 };
      const options: Record<string, number> = {};
      for (const o of f.options ?? []) options[o] = 0;
      for (const v of values) options[String(v)] = (options[String(v)] ?? 0) + 1;
      return { ...out, options };
    }),
  };
}
