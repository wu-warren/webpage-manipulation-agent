// Deterministic price / quantity parsing and unit-price calculation. Pure functions, no I/O.

export type Dimension = "mass" | "volume" | "count";
export interface ParsedPrice { ok: true; micros: bigint; currency: string; text: string }
export interface ParsedQty { ok: true; amount: number; dimension: Dimension; baseUnit: "g" | "ml" | "unit"; text: string; multiplier: number }
export interface ParseFail { ok: false; reason: string }

const CURRENCY: Record<string, string> = { $: "$", "€": "€", "£": "£", "¥": "¥", USD: "$", EUR: "€", GBP: "£" };

/** Parse a single displayed price into integer micro-units (1e-6) of its currency symbol. */
export function parsePrice(text: string | null | undefined): ParsedPrice | ParseFail {
  if (!text) return { ok: false, reason: "missing price" };
  const t = text.replace(/\s+/g, " ").trim();
  const re = /([$€£¥]|USD|EUR|GBP)?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,4}))?\s?(USD|EUR|GBP|€)?/g;
  const found: { cur: string; micros: bigint }[] = [];
  for (const m of t.matchAll(re)) {
    const cur = m[1] || m[4];
    if (!cur) continue;
    const whole = BigInt(m[2]!.replace(/,/g, ""));
    const frac = (m[3] || "").padEnd(6, "0").slice(0, 6);
    found.push({ cur: CURRENCY[cur]!, micros: whole * 1_000_000n + BigInt(frac || "0") });
  }
  if (found.length === 0) return { ok: false, reason: "no explicit currency amount" };
  if (/\d\s*[-–]\s*[$€£¥]?\s?\d/.test(t) && found.length >= 2) return { ok: false, reason: "price range is ambiguous" };
  const distinct = new Set(found.map((f) => `${f.cur}${f.micros}`));
  if (distinct.size > 1) return { ok: false, reason: "multiple different prices" };
  const f = found[0]!;
  if (f.micros === 0n) return { ok: false, reason: "zero price" };
  return { ok: true, micros: f.micros, currency: f.cur, text: t };
}

interface UnitDef { dim: Dimension; toBase: number }
const UNITS: [RegExp, UnitDef][] = [
  [/^(?:fl\.?\s?oz|fluid\s?ounces?)$/i, { dim: "volume", toBase: 29.5735295625 }],
  [/^(?:oz|ounces?)$/i, { dim: "mass", toBase: 28.349523125 }],
  [/^(?:lbs?|pounds?)$/i, { dim: "mass", toBase: 453.59237 }],
  [/^(?:kg|kilograms?)$/i, { dim: "mass", toBase: 1000 }],
  [/^(?:g|grams?)$/i, { dim: "mass", toBase: 1 }],
  [/^(?:mg|milligrams?)$/i, { dim: "mass", toBase: 0.001 }],
  [/^(?:ml|millilit(?:er|re)s?)$/i, { dim: "volume", toBase: 1 }],
  [/^(?:l|lit(?:er|re)s?)$/i, { dim: "volume", toBase: 1000 }],
  [/^(?:gal|gallons?)$/i, { dim: "volume", toBase: 3785.411784 }],
  [/^(?:qt|quarts?)$/i, { dim: "volume", toBase: 946.352946 }],
  [/^(?:pt|pints?)$/i, { dim: "volume", toBase: 473.176473 }],
  [/^(?:ct|count|pcs|pieces?|each|ea|units?|rolls?|pods?|bags?|tablets?|capsules?)$/i, { dim: "count", toBase: 1 }],
];
const UNIT_ALT = "fl\\.?\\s?oz|fluid\\s?ounces?|oz|ounces?|lbs?|pounds?|kg|kilograms?|g|grams?|mg|milligrams?|ml|millilit(?:er|re)s?|l|lit(?:er|re)s?|gal|gallons?|qt|quarts?|pt|pints?|ct|count|pcs|pieces?|each|ea|units?|rolls?|pods?|bags?|tablets?|capsules?";
const NUM = "(\\d+(?:\\.\\d+)?)";
// Nutrition facts, not package sizes: "6g Protein", "24g of 100% Whey Protein Per Serving", "11g Collagen per Scoop".
const NUTRIENT_AFTER = /^[^,;|·•()]{0,40}?\b(?:protein|fat|sat(?:urated)?|sugars?|carbs?|carbohydrates?|fib(?:er|re)|sodium|caffeine|calories|cholesterol|potassium|bcaas?|collagen|creatine|electrolytes?)\b|^[^,;|·•()]{0,40}?\bper\s+(?:serving|scoop|bar|cup|piece|capsule|tablet|stick|portion)\b/i;

function unitDef(u: string): UnitDef | null {
  for (const [re, d] of UNITS) if (re.test(u.trim())) return d;
  return null;
}

/**
 * Parse a displayed quantity (e.g. "12 oz", "2 x 250 ml", "6-pack 12 fl oz", "42 ct", "36-Ounce",
 * "3 bags, 12 oz each", "12 Bricks (10 Oz. Each)", "36 oz total").
 */
export function parseQuantity(text: string | null | undefined): ParsedQty | ParseFail {
  if (!text) return { ok: false, reason: "missing quantity" };
  const t = text.replace(/\s+/g, " ").replace(/×/g, "x").trim();
  if (new RegExp(`\\d\\s*(?:-|–|to)\\s*\\d+(?:\\.\\d+)?\\s*(?:${UNIT_ALT})\\b`, "i").test(t)) return { ok: false, reason: "quantity range is ambiguous" };
  // Separator between number and unit: space, hyphen ("36-Ounce") or nothing ("12oz").
  const SEP = "[\\s-]*";
  // An explicitly stated total wins: "(36 oz total)", "64 Total Oz", "total 2 lb".
  let m =
    t.match(new RegExp(`${NUM}${SEP}(${UNIT_ALT})\\.?\\s+total\\b`, "i")) ??
    t.match(new RegExp(`${NUM}\\s+total\\s+(${UNIT_ALT})\\b`, "i")) ??
    t.match(new RegExp(`\\btotal(?:\\s+of)?:?\\s+${NUM}${SEP}(${UNIT_ALT})\\b`, "i"));
  if (m && unitDef(m[2]!)?.dim !== "count") return finish(t, 1, Number(m[1]), m[2]!);
  // "N <things>, M oz each" / "N Bricks (M Oz. Each)"
  m = t.match(new RegExp(`\\b(\\d+)\\s+[a-z]+(?:\\s+[a-z]+)?\\s*[,(]\\s*${NUM}${SEP}(${UNIT_ALT})\\.?\\s*each\\b`, "i"));
  if (m && unitDef(m[3]!)?.dim !== "count") return finish(t, Number(m[1]), Number(m[2]), m[3]!);
  // multipack: "2 x 28 oz" / "28 oz x 2"
  m = t.match(new RegExp(`\\b(\\d+)\\s*x\\s*${NUM}${SEP}(${UNIT_ALT})\\b`, "i"));
  let mult = 1, amount: number, unit: string;
  if (m) { mult = Number(m[1]); amount = Number(m[2]); unit = m[3]!; }
  else if ((m = t.match(new RegExp(`${NUM}${SEP}(${UNIT_ALT})\\s*x\\s*(\\d+)\\b`, "i")))) { amount = Number(m[1]); unit = m[2]!; mult = Number(m[3]); }
  else {
    const pack = t.match(/\b(\d+)[\s-]?(?:pack|pk)\b|\bpack of (\d+)\b/i);
    // Nutrition facts are not package sizes: "6g Protein", "140 mg sodium".
    const all = Array.from(t.matchAll(new RegExp(`${NUM}${SEP}(${UNIT_ALT})\\b`, "gi"))).filter(
      (x) => !NUTRIENT_AFTER.test(t.slice((x.index ?? 0) + x[0].length, (x.index ?? 0) + x[0].length + 60)),
    );
    // "1 bag, 28 oz": a count of one next to a real measure says nothing about the amount.
    const hasMeasure = all.some((x) => unitDef(x[2]!)?.dim !== "count");
    const counts = all.filter((x) => unitDef(x[2]!)?.dim === "count");
    // "60 Count (Pack of 1)" / "12 Count (Pack of 6)": the count per pack times the number of packs.
    if (pack && !hasMeasure && counts.length === 1) return finish(t, Number(pack[1] || pack[2]), Number(counts[0]![1]), counts[0]![2]!);
    const measures = all.filter((x) => unitDef(x[2]!)?.dim !== "count" || (!pack && !(hasMeasure && Number(x[1]) === 1)));
    if (measures.length === 0) {
      if (pack) return finish(t, 1, Number(pack[1] || pack[2]), "ct");
      return { ok: false, reason: "no recognizable quantity" };
    }
    // several measures are fine only if they agree (e.g. "16 oz (1 lb)")
    const norm = measures.map((x) => ({ d: unitDef(x[2]!)!, v: Number(x[1]) }));
    const base = norm.map((n) => n.v * n.d.toBase);
    if (norm.some((n) => n.d.dim !== norm[0]!.d.dim) || base.some((b) => Math.abs(b - base[0]!) / base[0]! > 0.02)) {
      return { ok: false, reason: "conflicting quantities in text" };
    }
    amount = Number(measures[0]![1]); unit = measures[0]![2]!;
    if (pack && unitDef(unit)?.dim !== "count") mult = Number(pack[1] || pack[2]);
  }
  return finish(t, mult, amount, unit);
}

function finish(t: string, mult: number, amount: number, unit: string): ParsedQty | ParseFail {
  const d = unitDef(unit);
  if (!d) return { ok: false, reason: `unknown unit ${unit}` };
  if (!(amount > 0) || !(mult > 0) || !Number.isFinite(amount)) return { ok: false, reason: "zero or invalid quantity" };
  const baseUnit = d.dim === "mass" ? "g" : d.dim === "volume" ? "ml" : "unit";
  return { ok: true, amount: amount * mult * d.toBase, dimension: d.dim, baseUnit, text: t, multiplier: mult };
}

export const TARGET_UNITS: Record<string, { dim: Dimension; perBase: number; label: string }> = {
  oz: { dim: "mass", perBase: 28.349523125, label: "oz" },
  lb: { dim: "mass", perBase: 453.59237, label: "lb" },
  g: { dim: "mass", perBase: 1, label: "g" },
  "100g": { dim: "mass", perBase: 100, label: "100 g" },
  kg: { dim: "mass", perBase: 1000, label: "kg" },
  "fl oz": { dim: "volume", perBase: 29.5735295625, label: "fl oz" },
  ml: { dim: "volume", perBase: 1, label: "ml" },
  "100ml": { dim: "volume", perBase: 100, label: "100 ml" },
  l: { dim: "volume", perBase: 1000, label: "L" },
  unit: { dim: "count", perBase: 1, label: "unit" },
};
export type TargetUnit = keyof typeof TARGET_UNITS;

export interface UnitPriceRow {
  ref: string;
  rankable: boolean;
  unitPrice: number | null; // unrounded, currency per target unit
  label: string | null;
  reason: string | null;
  priceText: string | null;
  quantityText: string | null;
  currency: string | null;
}

export function formatUnitPrice(v: number, currency: string, unitLabel: string): string {
  const digits = v < 0.1 ? 4 : v < 10 ? 3 : 2;
  return `${currency}${v.toFixed(digits)}/${unitLabel}`;
}

/** Compute unit prices. Records keep their original texts; incompatible/ambiguous rows are unrankable with a reason. */
export function calculateUnitPrices(
  records: { ref: string; price: string | null; quantity: string | null }[],
  target: TargetUnit | "auto",
): { target: TargetUnit; currency: string | null; rows: UnitPriceRow[]; rankedRefs: string[]; unrankedRefs: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const parsed = records.map((r) => ({ r, p: parsePrice(r.price), q: parseQuantity(r.quantity) }));
  let tgt: TargetUnit;
  if (target === "auto") {
    const dims = parsed.filter((x) => x.q.ok).map((x) => (x.q as ParsedQty).dimension);
    const count = (d: Dimension) => dims.filter((x) => x === d).length;
    const best = (["mass", "volume", "count"] as Dimension[]).sort((a, b) => count(b) - count(a))[0]!;
    tgt = best === "mass" ? "oz" : best === "volume" ? "fl oz" : "unit";
    // prefer metric if the page mostly shows metric units
    const metric = parsed.filter((x) => x.q.ok && /\b(g|kg|ml|l)\b/i.test((x.q as ParsedQty).text)).length;
    if (metric > dims.length / 2) tgt = best === "mass" ? "100g" : best === "volume" ? "100ml" : "unit";
  } else tgt = target;
  const T = TARGET_UNITS[tgt]!;
  const curCounts = new Map<string, number>();
  for (const x of parsed) if (x.p.ok) curCounts.set(x.p.currency, (curCounts.get(x.p.currency) || 0) + 1);
  const currency = Array.from(curCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  if (curCounts.size > 1) warnings.push("multiple currencies on page; only the majority currency is ranked");

  const rows: UnitPriceRow[] = parsed.map(({ r, p, q }) => {
    const base = { ref: r.ref, priceText: r.price, quantityText: r.quantity, currency: p.ok ? p.currency : null };
    if (!p.ok) return { ...base, rankable: false, unitPrice: null, label: null, reason: p.reason };
    if (!q.ok) return { ...base, rankable: false, unitPrice: null, label: null, reason: q.reason };
    if (p.currency !== currency) return { ...base, rankable: false, unitPrice: null, label: null, reason: `currency ${p.currency} differs from ${currency}` };
    if (q.dimension !== T.dim) return { ...base, rankable: false, unitPrice: null, label: null, reason: `${q.dimension} quantity cannot be compared per ${T.label}` };
    const price = Number(p.micros) / 1e6;
    const units = q.amount / T.perBase;
    const v = price / units;
    return { ...base, rankable: true, unitPrice: v, label: `Unit price: ${formatUnitPrice(v, p.currency, T.label)}`, reason: null };
  });
  const ranked = rows.map((r, i) => ({ r, i })).filter((x) => x.r.rankable).sort((a, b) => a.r.unitPrice! - b.r.unitPrice! || a.i - b.i).map((x) => x.r.ref);
  const unranked = rows.filter((r) => !r.rankable).map((r) => r.ref);
  return { target: tgt, currency, rows, rankedRefs: ranked, unrankedRefs: unranked, warnings };
}
