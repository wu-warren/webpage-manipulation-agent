// Deterministic recipe unit conversion.
//
// Cooks weigh dry ingredients and measure liquids by volume, so "1 tsp baking
// soda" becomes grams (via a per-ingredient density), "1 cup milk" becomes ml,
// and the reverse for US units. The language model never does this arithmetic:
// it passes ingredient lines, this module returns the converted text.

export type RecipeSystem = "metric" | "us";

export interface ConvertedLine {
  original: string;
  converted: string | null; // null = left unchanged
  reason: string; // what was done, or why it was skipped
}

// ---------- ingredient knowledge ----------
// density in grams per millilitre (1 US cup = 236.59 ml). Sources: King Arthur
// ingredient weight chart and USDA values, rounded. Order matters: the first
// pattern that matches wins, so specific names come before generic ones.
interface Ingredient { re: RegExp; name: string; gPerMl: number; liquid: boolean }
const INGREDIENTS: Ingredient[] = [
  // leaveners, salt, spices: always weighed in metric
  { re: /baking soda|bicarbonate of soda|bicarb/, name: "baking soda", gPerMl: 1.22, liquid: false },
  { re: /baking powder/, name: "baking powder", gPerMl: 0.81, liquid: false },
  { re: /kosher salt/, name: "kosher salt", gPerMl: 0.61, liquid: false },
  { re: /\bsalt\b/, name: "salt", gPerMl: 1.22, liquid: false },
  { re: /\byeast\b/, name: "yeast", gPerMl: 0.64, liquid: false },
  { re: /cream of tartar/, name: "cream of tartar", gPerMl: 0.61, liquid: false },
  { re: /cornstarch|corn starch|cornflour/, name: "cornstarch", gPerMl: 0.54, liquid: false },
  { re: /cocoa/, name: "cocoa powder", gPerMl: 0.36, liquid: false },
  { re: /almond flour|ground almonds/, name: "almond flour", gPerMl: 0.41, liquid: false },
  { re: /peanut butter|nut butter|almond butter|tahini/, name: "nut butter", gPerMl: 1.06, liquid: false },
  { re: /cinnamon|nutmeg|ginger|paprika|cumin|turmeric|chili powder|garlic powder|onion powder|ground /, name: "ground spice", gPerMl: 0.55, liquid: false },
  // flours and sugars
  { re: /bread flour/, name: "bread flour", gPerMl: 0.55, liquid: false },
  { re: /whole ?wheat flour|wholemeal flour/, name: "whole wheat flour", gPerMl: 0.51, liquid: false },
  { re: /flour/, name: "flour", gPerMl: 0.53, liquid: false },
  { re: /brown sugar/, name: "brown sugar", gPerMl: 0.93, liquid: false },
  { re: /powdered sugar|icing sugar|confectioners/, name: "powdered sugar", gPerMl: 0.51, liquid: false },
  { re: /\bsugar\b|caster sugar|granulated/, name: "sugar", gPerMl: 0.85, liquid: false },
  // other solids usually weighed
  { re: /butter/, name: "butter", gPerMl: 0.96, liquid: false },
  { re: /chocolate chips|chocolate chunks|chopped chocolate/, name: "chocolate chips", gPerMl: 0.72, liquid: false },
  { re: /rolled oats|\boats\b|oatmeal/, name: "oats", gPerMl: 0.38, liquid: false },
  { re: /\brice\b/, name: "rice", gPerMl: 0.79, liquid: false },
  { re: /grated (parmesan|cheese)|shredded cheese|parmesan/, name: "grated cheese", gPerMl: 0.42, liquid: false },
  { re: /walnuts|pecans|almonds|nuts/, name: "nuts", gPerMl: 0.5, liquid: false },
  { re: /raisins|dried fruit|cranberries/, name: "dried fruit", gPerMl: 0.63, liquid: false },
  { re: /breadcrumbs|bread crumbs|panko/, name: "breadcrumbs", gPerMl: 0.45, liquid: false },
  // liquids: measured by volume
  { re: /honey/, name: "honey", gPerMl: 1.42, liquid: true },
  { re: /maple syrup|golden syrup|molasses|corn syrup/, name: "syrup", gPerMl: 1.33, liquid: true },
  { re: /\boil\b/, name: "oil", gPerMl: 0.92, liquid: true },
  { re: /vanilla|extract/, name: "extract", gPerMl: 0.88, liquid: true },
  { re: /buttermilk|milk|cream|yogurt|yoghurt/, name: "dairy", gPerMl: 1.03, liquid: true },
  { re: /water|stock|broth|juice|wine|vinegar|coffee|soy sauce|sauce/, name: "liquid", gPerMl: 1.0, liquid: true },
];

function findIngredient(rest: string): Ingredient | null {
  const s = rest.toLowerCase();
  return INGREDIENTS.find((i) => i.re.test(s)) ?? null;
}

// ---------- units ----------
type Kind = "volume" | "mass";
interface Unit { kind: Kind; factor: number } // factor: ml or g per unit
const UNIT_TABLE: [RegExp, Unit][] = [
  [/^(?:teaspoons?|tsps?\.?|t)$/, { kind: "volume", factor: 4.929 }],
  [/^(?:tablespoons?|tbsps?\.?|tbs\.?|tbl\.?|T)$/, { kind: "volume", factor: 14.787 }],
  [/^(?:cups?|c\.?)$/, { kind: "volume", factor: 236.59 }],
  [/^(?:fl\.? ?oz\.?|fluid ounces?)$/, { kind: "volume", factor: 29.574 }],
  [/^(?:pints?|pts?\.?)$/, { kind: "volume", factor: 473.18 }],
  [/^(?:quarts?|qts?\.?)$/, { kind: "volume", factor: 946.35 }],
  [/^(?:ml|millilit(?:re|er)s?|mls)$/, { kind: "volume", factor: 1 }],
  [/^(?:l|lit(?:re|er)s?)$/, { kind: "volume", factor: 1000 }],
  [/^(?:oz\.?|ounces?)$/, { kind: "mass", factor: 28.3495 }],
  [/^(?:lbs?\.?|pounds?)$/, { kind: "mass", factor: 453.592 }],
  [/^(?:g|grams?|gr)$/, { kind: "mass", factor: 1 }],
  [/^(?:kg|kilos?|kilograms?)$/, { kind: "mass", factor: 1000 }],
];
const METRIC_UNITS = /^(?:ml|millilit(?:re|er)s?|mls|l|lit(?:re|er)s?|g|grams?|gr|kg|kilos?|kilograms?)$/;

function lookupUnit(u: string): Unit | null {
  // "T" (capital) is tablespoon, "t" is teaspoon; everything else case-insensitive
  if (u === "T") return UNIT_TABLE[1]![1];
  if (u === "t") return UNIT_TABLE[0]![1];
  const l = u.toLowerCase();
  for (const [re, unit] of UNIT_TABLE) if (re.test(l)) return unit;
  return null;
}

// ---------- quantities ----------
const UNICODE_FRACTIONS: Record<string, number> = { "½": 0.5, "⅓": 1 / 3, "⅔": 2 / 3, "¼": 0.25, "¾": 0.75, "⅕": 0.2, "⅛": 0.125, "⅜": 0.375, "⅝": 0.625, "⅞": 0.875 };
const QTY = String.raw`(?:\d+\s+and\s+\d+\/\d+|\d+\s+\d+\/\d+|\d+\s*[½⅓⅔¼¾⅕⅛⅜⅝⅞]|\d+\/\d+|\d+(?:[.,]\d+)?|[½⅓⅔¼¾⅕⅛⅜⅝⅞])`;
const UNIT_WORD = String.raw`(?:fl\.?\s?oz\.?|fluid ounces?|[A-Za-z]+\.?)`;
const MEASURE_RE = new RegExp(String.raw`(^|[^\w/.])(${QTY})(?:\s*(?:-|–|to)\s*(${QTY}))?\s*(${UNIT_WORD})(?![A-Za-z])`, "u");

export function parseQuantity(q: string): number | null {
  const s = q.trim();
  let m = s.match(/^(\d+)\s+(?:and\s+)?(\d+)\/(\d+)$/);
  if (m) return Number(m[1]) + Number(m[2]) / Number(m[3]);
  m = s.match(/^(\d+)\s*([½⅓⅔¼¾⅕⅛⅜⅝⅞])$/u);
  if (m) return Number(m[1]) + (UNICODE_FRACTIONS[m[2]!] ?? 0);
  m = s.match(/^(\d+)\/(\d+)$/);
  if (m) return Number(m[2]) === 0 ? null : Number(m[1]) / Number(m[2]);
  if (s in UNICODE_FRACTIONS) return UNICODE_FRACTIONS[s]!;
  const n = Number(s.replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

// ---------- formatting ----------
function fmtMetric(v: number, unit: "g" | "ml"): string {
  if (unit === "g" && v >= 1000) return `${trim(v / 1000, 2)} kg`;
  if (unit === "ml" && v >= 1000) return `${trim(v / 1000, 2)} l`;
  let r: number;
  if (v < 10) r = Math.round(v * 2) / 2; // nearest 0.5
  else if (v < 100) r = Math.round(v);
  else r = Math.round(v / 5) * 5;
  if (r === 0) r = Math.round(v * 10) / 10;
  return `${trim(r, 1)} ${unit}`;
}
function trim(v: number, digits: number): string {
  return String(Number(v.toFixed(digits)));
}
function fraction(v: number, denom: number): string {
  const whole = Math.floor(v + 1e-9);
  const n = Math.round((v - whole) * denom);
  if (n === 0) return String(whole);
  if (n === denom) return String(whole + 1);
  let g = n, d = denom;
  while (g % 2 === 0 && d % 2 === 0) { g /= 2; d /= 2; }
  return whole ? `${whole} ${g}/${d}` : `${g}/${d}`;
}
function fmtUsVolume(ml: number): string {
  const cups = ml / 236.59;
  if (cups >= 0.25) {
    const s = fraction(cups, 4);
    return `${s} ${cups > 1.1 ? "cups" : "cup"}`;
  }
  const tbsp = ml / 14.787;
  if (tbsp >= 1) {
    const s = fraction(tbsp, 2);
    return `${s} tbsp`;
  }
  const tsp = ml / 4.929;
  const s = fraction(tsp, 8);
  return `${s === "0" ? "1/8" : s} tsp`;
}
function fmtUsMass(g: number): string {
  const oz = g / 28.3495;
  if (oz >= 16) return `${trim(oz / 16, 2)} lb`;
  return `${oz < 1 ? trim(oz, 2) : trim(Math.round(oz * 4) / 4, 2)} oz`;
}

// ---------- temperatures ----------
const TEMP_RE = /(\d{2,3})\s*(?:°\s*|º\s*|degrees?\s+)?(C|F|Celsius|Fahrenheit)\b/g;
function convertTemps(line: string, to: RecipeSystem): { text: string; n: number } {
  let n = 0;
  const text = line.replace(TEMP_RE, (whole, num: string, unit: string, offset: number) => {
    const explicit = /[°º]|degree/i.test(whole);
    const value = Number(num);
    // bare "180C" is fine for 3-digit oven temps; avoid things like "2 c" (cups)
    if (!explicit && value < 100) return whole;
    const isC = unit[0]!.toUpperCase() === "C";
    // don't touch "(350°F)" that we just produced or an existing dual mention
    void offset;
    if (to === "us" && isC) {
      n++;
      return `${Math.round((value * 9) / 5 / 5) * 5 + 30}°F`;
    }
    if (to === "metric" && !isC) {
      n++;
      return `${Math.round(((value - 32) * 5) / 9 / 5) * 5}°C`;
    }
    return whole;
  });
  return { text, n };
}

// ---------- main ----------
// Counted items that scale with the recipe even without a unit ("2 large eggs").
const COUNT_NOUN = /^\s+(?:(?:large|medium|small|whole|extra[- ]large|ripe|fresh)\s+)?(?:eggs?|egg (?:yolks?|whites?)|yolks?|cloves?|bananas?|lemons?|limes?|onions?|shallots?|potatoes|potato|tomatoes|tomato|apples?|carrots?|peppers?|sheets?|slices?|tortillas?)\b/i;
const COUNT_RE = new RegExp(String.raw`(^|[^\w/.])(${QTY})(?=\s+[A-Za-z])`, "gu");

/** The words that name the ingredient right after a measure: up to the next comma/semicolon/period/"and". */
function ingredientContext(rest: string): string {
  return rest.split(/[,;.\d½⅓⅔¼¾⅛]|\b(?:and|then|with|into|onto|over|until|before|after)\b/)[0]!.slice(0, 60);
}

export function convertRecipeLine(line: string, to: RecipeSystem, scale = 1): ConvertedLine {
  const original = line;
  const notes: string[] = [];
  const re = new RegExp(MEASURE_RE.source, "gu");
  let out = "";
  let cursor = 0;
  let measures = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    const [, lead = "", q1 = "", q2, unitText = ""] = m;
    const a = parseQuantity(q1);
    // "180 C" / "350 F" are oven temperatures, not cups (handled by convertTemps)
    const isTemp = /^[CF]$/.test(unitText) && (unitText === "F" || (a ?? 0) >= 100);
    const unit = isTemp ? null : lookupUnit(unitText.replace(/\.$/, "").trim());
    const b = q2 ? parseQuantity(q2) : null;
    if (!unit || a === null || (q2 !== undefined && b === null)) {
      if (!unit && !isTemp && measures === 0 && !COUNT_NOUN.test(line.slice(m.index + lead.length + q1.length))) notes.push(`no convertible unit (${unitText})`);
      re.lastIndex = m.index + lead.length + q1.length; // let later numbers in the sentence match
      continue;
    }
    const start = m.index + lead.length;
    let end = m.index + m[0].length;
    let rest = line.slice(end);
    // US blogs often give the author's own metric amount: "3/4 cup (150g/12 Tbsp) butter".
    // Prefer it over a density estimate, and drop that parenthetical so it isn't duplicated.
    const given = rest.match(/^\s*\((\d+(?:\.\d+)?)\s?(g|grams|ml)\b[^)]*\)/i);
    const givenMetric = to === "metric" && given ? { v: Number(given[1]), unit: given[2]!.toLowerCase() === "ml" ? ("ml" as const) : ("g" as const) } : null;
    if (givenMetric) {
      end += given![0].length;
      rest = rest.slice(given![0].length);
    }
    const ing = findIngredient(ingredientContext(rest));
    const isMetric = METRIC_UNITS.test(unitText.toLowerCase());
    const alreadyTarget = (to === "metric") === isMetric;
    if (alreadyTarget && scale === 1) {
      if (measures === 0) notes.push("already in target units");
      continue;
    }
    const convertOne = (qty: number): string => {
      const base = qty * scale * unit.factor; // ml or g
      if (to === "metric") {
        if (givenMetric && b === null) return `${trim(givenMetric.v * scale, 1)} ${givenMetric.unit}`;
        if (unit.kind === "mass") return fmtMetric(base, "g");
        // volume -> grams for dry ingredients, ml for liquids/unknown
        if (ing && !ing.liquid) return fmtMetric(base * ing.gPerMl, "g");
        return fmtMetric(base, "ml");
      }
      // to US
      if (unit.kind === "volume") return fmtUsVolume(base);
      if (!isMetric) return fmtUsMass(base); // already oz/lb (scaling only): keep weight
      if (ing && !ing.liquid && ing.gPerMl > 0) {
        // weighed dry ingredient: US cooks use cups/spoons for small/medium amounts
        const ml = base / ing.gPerMl;
        if (ml <= 236.59 * 4) return fmtUsVolume(ml);
      }
      if (ing && ing.liquid) return fmtUsVolume(base / ing.gPerMl);
      return fmtUsMass(base);
    };
    const c1 = convertOne(a);
    const c2 = b !== null ? convertOne(b) : null;
    const measure = c2 ? `${c1.replace(/ [a-z]+$/, "")}–${c2}` : c1;
    const origMeasure = line.slice(start, m.index + m[0].length).trim();
    const keepOriginal = !alreadyTarget;
    out += line.slice(cursor, start) + measure + (keepOriginal ? ` (${origMeasure}${scale !== 1 ? ` ×${trim(scale, 2)}` : ""})` : "");
    cursor = end;
    re.lastIndex = end;
    measures++;
    notes.push(
      alreadyTarget
        ? `scaled ×${trim(scale, 2)}`
        : givenMetric
          ? "used the recipe's own metric amount"
          : to === "metric" && unit.kind === "volume"
            ? ing && !ing.liquid
              ? `${ing.name} is weighed: volume -> grams at ${ing.gPerMl} g/ml`
              : ing
                ? `${ing.name} is a liquid: kept as volume (ml)`
                : "unknown ingredient: kept as volume (ml)"
            : `${unit.kind} converted`,
    );
  }
  out += line.slice(cursor);
  if (measures === 0 && notes.length === 0) notes.push("no measurement found");

  // scale counted items ("2 large eggs" -> "4 large eggs"). Runs on the converted text: numbers inside
  // converted measures are followed by a unit or "×", so they never qualify.
  if (scale !== 1) {
    let counted = 0;
    out = out.replace(COUNT_RE, (whole, lead: string, q: string, offset: number, full: string) => {
      const at = offset + lead.length;
      const after = full.slice(at + q.length);
      const nextWord = (after.match(/^\s+([A-Za-z.]+)/)?.[1] ?? "").replace(/\.$/, "");
      if (lookupUnit(nextWord)) return whole;
      const atStart = full.slice(0, at).trim() === "";
      const isTime = /^\s*(?:min|mins|minutes?|hours?|hrs?|secs?|seconds?|days?|weeks?|inch|inches|cm|mm|degrees?)\b/i.test(after);
      if (isTime || !(COUNT_NOUN.test(after) || atStart)) return whole;
      const n = parseQuantity(q);
      if (n === null) return whole;
      counted++;
      return lead + trim(Math.round(n * scale * 4) / 4, 2);
    });
    if (counted) notes.push(`${counted} count(s) scaled`);
  }

  const t = convertTemps(out, to);
  if (t.n) notes.push(`${t.n} temperature(s) converted`);
  out = t.text;
  return { original, converted: out === original ? null : out, reason: notes.join("; ") };
}

export function convertRecipeLines(lines: string[], to: RecipeSystem, scale = 1): ConvertedLine[] {
  return lines.map((l) => convertRecipeLine(l, to, scale));
}
