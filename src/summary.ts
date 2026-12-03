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
  /**
   * A low figure that is never one person's extreme: each person counts once (their own median), and
   * the lowest person is left out. Never above the median.
   */
  min?: number;
  /** The same from the top: the second-highest person's median, never below the median. */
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
 * One value per person (the median of their answers), then the second-lowest and second-highest of
 * those: the extremes a single person gave never show. Needs at least 3 people (the field minimum).
 */
function trimmedRange(answers: Array<{ owner: string; value: number }>): { low: number; high: number } {
  const byOwner = new Map<string, number[]>();
  for (const a of answers) byOwner.set(a.owner, [...(byOwner.get(a.owner) ?? []), a.value]);
  const people = [...byOwner.values()].map((v) => median(v)).sort((a, b) => a - b);
  return { low: people[1] ?? people[0]!, high: people[people.length - 2] ?? people[people.length - 1]! };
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
        const mid = median(nums.map((a) => a.value));
        const perPerson = trimmedRange(nums);
        return { ...out, median: mid, min: Math.min(perPerson.low, mid), max: Math.max(perPerson.high, mid) };
      }
      if (f.kind === "yesno") return { ...out, yesShare: Math.round((values.filter((v) => v === true).length / values.length) * 100) / 100 };
      const options: Record<string, number> = {};
      for (const o of f.options ?? []) options[o] = 0;
      for (const v of values) options[String(v)] = (options[String(v)] ?? 0) + 1;
      return { ...out, options };
    }),
  };
}
