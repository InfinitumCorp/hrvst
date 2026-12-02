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
  /**
   * How many packets answered this field. Figures appear only when at least SUMMARY_MIN_PACKETS did, from
   * at least SUMMARY_MIN_PEOPLE different people, so a field's figures are never one person's answers.
   */
  answered: number;
  median?: number;
  /** The lowest value at least two people reached (their answer or one below it), so no lone outlier shows. */
  min?: number;
  /** The highest value at least two people reached. */
  max?: number;
  /** yesno: the share that said yes, 0 to 1, two decimals. */
  yesShare?: number;
  /** choice: how many picked each option. */
  options?: Record<string, number>;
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

/**
 * Walking from the lowest value up (dir 1) or the highest down (dir -1), the first value by which two
 * different people have answered: an extreme only one person gave never shows.
 */
function reachedByTwo(answers: Array<{ owner: string; value: number }>, dir: 1 | -1): number {
  const sorted = [...answers].sort((a, b) => dir * (a.value - b.value));
  const owners = new Set<string>();
  for (const a of sorted) {
    owners.add(a.owner);
    if (owners.size >= 2) return a.value;
  }
  return sorted[sorted.length - 1]!.value;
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
      const answers = packets.filter((p) => p.facts?.[f.key] !== undefined).map((p) => ({ owner: p.owner, value: p.facts![f.key]! }));
      const values = answers.map((a) => a.value);
      const out: FieldSummary = { key: f.key, kind: f.kind, answered: values.length };
      if (values.length < SUMMARY_MIN_PACKETS || new Set(answers.map((a) => a.owner)).size < SUMMARY_MIN_PEOPLE) return out;
      if (f.kind === "number") {
        const nums = answers as Array<{ owner: string; value: number }>;
        return { ...out, median: median(nums.map((a) => a.value)), min: reachedByTwo(nums, 1), max: reachedByTwo(nums, -1) };
      }
      if (f.kind === "yesno") return { ...out, yesShare: Math.round((values.filter((v) => v === true).length / values.length) * 100) / 100 };
      const options: Record<string, number> = {};
      for (const o of f.options ?? []) options[o] = 0;
      for (const v of values) options[String(v)] = (options[String(v)] ?? 0) + 1;
      return { ...out, options };
    }),
  };
}
