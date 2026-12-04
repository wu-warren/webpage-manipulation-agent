// Deterministic currency and measurement conversion. Pure functions, no I/O.
// scanValues/numberContext are also bundled into the in-page runtime, so the browser finds values with
// exactly the patterns the server parses. Exchange rates come only from the bundled ECB snapshot
// (lib/tools/fx-rates.ts); no caller, and never the model, can supply a rate.
import { FX_SNAPSHOT, type FxSnapshot } from "./fx-rates";

export type Kind = "currency" | "length" | "mass" | "volume" | "temperature";
export const KINDS = ["currency", "length", "mass", "volume", "temperature"] as const;
export type UnitSystem = "imperial" | "metric";
export interface NumberContext { decimal: "," | "." | null; spaceGroups: boolean }
export interface PageInfo { lang?: string | null; hostname?: string | null; path?: string | null }
export type SkipCode =
  | "ambiguous_number" | "ambiguous_currency" | "currency_mismatch" | "unsupported_currency" | "unsupported_unit"
  | "already_target" | "zero" | "unparsed" | "already_converted";
export interface Fail { ok: false; code: SkipCode; reason: string; kind?: Kind }

// ---------- locale ----------
const DECIMAL_COMMA = new Set("sv nb nn no da fi is de fr es it nl pt pl cs sk sl hr sr ro ru uk bg hu tr el et lv lt id vi ca eu gl".split(" "));
const DECIMAL_POINT = new Set("en ja zh ko he iw th hi ms tl fil ga mt".split(" "));
const SPACE_GROUPS = new Set("sv nb nn no da fi fr pl cs sk ru uk hu et lv lt bg".split(" "));

/** Decimal separator and digit grouping implied by the page language (`<html lang>`); null = unknown. */
export function numberContext(lang: string | null | undefined): NumberContext {
  const [base = "", region = ""] = String(lang || "").toLowerCase().split(/[-_]/);
  let decimal: NumberContext["decimal"] = DECIMAL_COMMA.has(base) ? "," : DECIMAL_POINT.has(base) ? "." : null;
  if (region === "ch" && (base === "de" || base === "it")) decimal = ".";
  return { decimal, spaceGroups: SPACE_GROUPS.has(base) };
}

// ---------- patterns ----------
const SPACES = String.raw`    `;
const SP = `[${SPACES}]`; // one space-like char (digit grouping, "fl oz")
const WS = String.raw`\s{0,3}`; // gap between a number and its unit/currency
const BRK = String.raw`⁣`;
/** Inserted by the runtime between digit runs of different elements ("$12<sup>99</sup>") so they never join. */
export const VALUE_BREAK = "⁣";
const VULGAR: Record<string, number> = { "½": 1 / 2, "⅓": 1 / 3, "⅔": 2 / 3, "¼": 1 / 4, "¾": 3 / 4, "⅛": 1 / 8, "⅜": 3 / 8, "⅝": 5 / 8, "⅞": 7 / 8 };

const num = (spaceGroups: boolean) => {
  const sep = `[.,'’${spaceGroups ? SPACES : ""}]`;
  return String.raw`(?:\d{1,3}(?!\d)(?:${sep}(?=\d{3}(?!\d))\d{3})*(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?![\d${BRK}])`;
};
const FRAC = String.raw`(?:\d+${SP})?\d+\/[1-9]\d?(?![\d\/])|(?:\d+${SP}?)?[${Object.keys(VULGAR).join("")}]`;
// A number never starts inside another number or word ("x" is allowed: "2x400g").
const B_NUM = String.raw`(?<![\d.,'’${BRK}]|(?![xX×])\p{L})`;
const B_GROUPED = String.raw`(?<![\d.,'’${BRK}]|(?![xX×])\p{L}|\d${SP})`;
const UEND = String.raw`(?![\p{L}\p{N}²³])`;
const NEG = String.raw`(?:(?<![\p{L}\p{N}])[-−–])?`;
const DEG = "[°º˚]";

const LEN_UNITS = String.raw`mm|cm|km|m|millimet(?:er|re)s?|centimet(?:er|re)s?|kilomet(?:er|re)s?|met(?:er|re)s?|inch(?:es)?|in\.?(?!${WS}[\p{Ll}\p{N}])|ft\.?|feet|foot|yds?\.?|yards?|mi\.?|miles?`;
const MASS_UNITS = String.raw`mg|kg|kilos?|kilograms?|hg|g|grams?|grammes?|oz\.?|ounces?|lbs?\.?`;
const VOL_UNITS = String.raw`ml|mL|cl|dl|l|L|millilit(?:er|re)s?|lit(?:er|re)s?|fl\.?${SP}?oz\.?|fluid${SP}ounces?|cups?|tbsps?\.?|tbs\.?|tablespoons?|tsps?\.?|teaspoons?|pints?|qts?\.?|quarts?|gal\.?|gallons?`;
const ANY_UNIT = `${VOL_UNITS}|${MASS_UNITS}|${LEN_UNITS}`;
const TEMP_UNIT = String.raw`(?:${WS}${DEG}${WS}(?<sc>[CF])|${WS}(?<scu>℃|℉)|${SP}degrees?${SP}(?<scw>Celsius|Fahrenheit|C|F))(?![\p{L}\p{N}])`;
// "200C" without a degree sign only next to an oven/heat word, so bra sizes and floors ("36C", "2F") stay untouched.
const TEMP_CUE = String.raw`(?<=(?:[Oo]ven|[Hh]eat|[Bb]ake|[Rr]oast|[Gg]rill|[Cc]ook|[Tt]emp)[^]{0,60})`;

const DOLLAR = ["USD", "CAD", "AUD", "NZD", "SGD", "HKD", "MXN"];
const KRONA = ["SEK", "NOK", "DKK", "ISK"];
const LOCAL = "*"; // "1 295:-", "1 295,-", "120.–": the page's own currency
const ISO = "EUR USD JPY BGN CZK DKK GBP HUF PLN RON SEK CHF ISK NOK TRY AUD BRL CAD CNY HKD IDR ILS INR KRW MXN MYR NZD PHP SGD THB ZAR".split(" ");
const TOKENS: Record<string, readonly string[]> = {
  $: DOLLAR, "US$": ["USD"], C$: ["CAD"], CA$: ["CAD"], A$: ["AUD"], AU$: ["AUD"], NZ$: ["NZD"], HK$: ["HKD"], S$: ["SGD"], SG$: ["SGD"], MX$: ["MXN"], R$: ["BRL"],
  "€": ["EUR"], "£": ["GBP"], "¥": ["JPY", "CNY"], "JP¥": ["JPY"], "CN¥": ["CNY"], 円: ["JPY"], 元: ["CNY"], RMB: ["CNY"],
  "₹": ["INR"], "₩": ["KRW"], 원: ["KRW"], "₪": ["ILS"], "₺": ["TRY"], TL: ["TRY"], "฿": ["THB"], "₱": ["PHP"], "SFr.": ["CHF"],
  zł: ["PLN"], Kč: ["CZK"], Ft: ["HUF"], lei: ["RON"], Rp: ["IDR"], RM: ["MYR"],
  kr: KRONA, kronor: ["SEK"], kroner: ["NOK", "DKK"], krónur: ["ISK"],
  ...Object.fromEntries(ISO.map((c) => [c, [c]])),
};
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const TOK = Object.keys(TOKENS).sort((a, b) => b.length - a.length).map(esc).join("|");
const DASH = String.raw`${WS}[:,.][-–—](?![\p{N}])`;
const RANGE_SEP = String.raw`(?:${WS}[-–—]${WS}|${SP}(?:to|till|bis|à)${SP})`;

type PatId = "cur_pre" | "cur_suf" | "cur_dash" | "tuple" | "temp_range" | "range" | "temp" | "temp_bare" | "single";
function sources(ctx: NumberContext, forParse: boolean): [PatId, string][] {
  const NC = num(true);
  const NM = num(ctx.spaceGroups);
  const BM = ctx.spaceGroups ? B_GROUPED : B_NUM;
  const NQ = `(?:${FRAC}|${NM})`;
  return [
    ["cur_pre", String.raw`(?<![\p{L}\p{N}])(?<t1>${TOK})${WS}(?<n1>${NC})(?:${DASH})?(?:${WS}[-–—]${WS}(?<t2>${TOK})${WS}(?<n2>${NC})(?:${DASH})?|[-–—](?<n3>${NC})(?:${DASH})?)?`],
    ["cur_suf", String.raw`${B_GROUPED}(?<n1>${NC})(?:${DASH})?(?:${WS}[-–—]${WS}(?<n2>${NC})(?:${DASH})?)?${WS}(?<t1>${TOK})(?![\p{L}\p{N}])`],
    ["cur_dash", String.raw`${B_GROUPED}(?<n1>${NC})(?<d>${DASH})`],
    ["tuple", String.raw`${BM}(?<n1>${NM})${WS}[xX×*]${WS}(?<n2>${NM})(?:${WS}[xX×*]${WS}(?<n3>${NM}))?${WS}(?<u>${LEN_UNITS})${UEND}`],
    ["temp_range", String.raw`${BM}(?<n1>${NM})(?:${WS}${DEG}${WS}[CF]?)?${RANGE_SEP}(?<n2>${NM})${TEMP_UNIT}`],
    ["range", String.raw`${BM}(?<n1>${NQ})(?:${WS}(?<u1>${ANY_UNIT}))?${RANGE_SEP}(?<n2>${NQ})${WS}(?<u>${ANY_UNIT})${UEND}`],
    ["temp", String.raw`${NEG}${BM}(?<n1>${NM})${TEMP_UNIT}`],
    ["temp_bare", String.raw`${forParse ? "" : TEMP_CUE}${NEG}${BM}(?<n1>\d{2,3})(?<sc>[CF])(?![\p{L}\p{N}])`],
    ["single", String.raw`${BM}(?<n1>${NQ})${WS}(?<u>${ANY_UNIT})${UEND}`],
  ];
}
const compiled = new Map<string, { scan: [PatId, RegExp][]; parse: [PatId, RegExp][] }>();
function patterns(ctx: NumberContext) {
  const key = `${ctx.decimal}|${ctx.spaceGroups}`;
  let c = compiled.get(key);
  if (!c) {
    c = {
      scan: sources(ctx, false).map(([id, s]) => [id, new RegExp(s, "gu")]),
      parse: sources(ctx, true).map(([id, s]) => [id, new RegExp(`^(?:${s})$`, "u")]),
    };
    compiled.set(key, c);
  }
  return c;
}

export interface ValueSpan { start: number; end: number }
/** Find currency amounts and measurements in text (non-overlapping, leftmost-longest). */
export function scanValues(text: string, ctx: NumberContext): ValueSpan[] {
  const found: { s: number; e: number; p: number }[] = [];
  patterns(ctx).scan.forEach(([, re], p) => {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) if (m[0].length) found.push({ s: m.index!, e: m.index! + m[0].length, p });
  });
  found.sort((a, b) => a.s - b.s || b.e - b.s - (a.e - a.s) || a.p - b.p);
  const out: ValueSpan[] = [];
  let last = 0;
  for (const f of found) if (f.s >= last) { out.push({ start: f.s, end: f.e }); last = f.e; }
  return out;
}

// ---------- numbers ----------
function fail(code: SkipCode, reason: string): Fail {
  return { ok: false, code, reason };
}

/** Parse a displayed number. Money never has 3 decimals, so "1.295"/"1,295" next to a currency is grouping. */
export function parseNumber(raw: string, ctx: NumberContext, money: boolean): { ok: true; value: number } | Fail {
  const t = raw.trim();
  const fr = t.match(/^(?:(\d+)\s*)?(?:(\d+)\/(\d+)|([½⅓⅔¼¾⅛⅜⅝⅞]))$/);
  if (fr) {
    const den = Number(fr[3] ?? 1);
    if (!den) return fail("unparsed", `bad fraction "${t}"`);
    return { ok: true, value: Number(fr[1] ?? 0) + (fr[4] ? VULGAR[fr[4]]! : Number(fr[2]) / den) };
  }
  const s = t.replace(/[\s'’]/g, "");
  if (!/^\d[\d.,]*$/.test(s)) return fail("unparsed", `not a number: "${t}"`);
  const commas = s.split(",").length - 1;
  const dots = s.split(".").length - 1;
  let int = s;
  let frac = "";
  const groupsOk = (x: string, g: string) => x.split(g).every((p, i) => (i === 0 ? p.length >= 1 && p.length <= 3 : p.length === 3));
  if (commas && dots) {
    const dec = s.lastIndexOf(",") > s.lastIndexOf(".") ? "," : ".";
    const grp = dec === "," ? "." : ",";
    const parts = s.split(dec);
    if (parts.length !== 2 || parts[0]!.includes(dec) || !groupsOk(parts[0]!, grp)) return fail("ambiguous_number", `"${t}" mixes separators inconsistently`);
    int = parts[0]!.split(grp).join("");
    frac = parts[1]!;
  } else if (commas + dots) {
    const sep = commas ? "," : ".";
    const parts = s.split(sep);
    if (parts.length > 2) {
      if (!groupsOk(s, sep)) return fail("ambiguous_number", `"${t}" has irregular digit groups`);
      int = parts.join("");
    } else {
      const [a, b] = parts as [string, string];
      if (b.length !== 3 || a === "0" || a.length > 3) {
        int = a;
        frac = b;
      } else if (money || (ctx.decimal && ctx.decimal !== sep)) int = a + b;
      else if (ctx.decimal === sep) {
        int = a;
        frac = b;
      } else return fail("ambiguous_number", `"${t}": "${sep}" could be a decimal or a thousands separator and the page language does not say`);
    }
  }
  const value = Number(frac ? `${int}.${frac}` : int);
  return Number.isFinite(value) ? { ok: true, value } : fail("unparsed", `not a number: "${t}"`);
}

// ---------- units ----------
type MeasureKind = "length" | "mass" | "volume";
interface UnitDef { id: string; kind: MeasureKind; system: UnitSystem; factor: number; ukFactor?: number; re: RegExp }
// factor = base units per unit; base: m (length), g (mass), ml (volume). US customary volumes; UK sizes for pt/qt/gal/fl oz on UK/IE pages.
const UNIT_DEFS: UnitDef[] = [
  { id: "mm", kind: "length", system: "metric", factor: 0.001, re: /^(?:mm|millimet(?:er|re)s?)$/ },
  { id: "cm", kind: "length", system: "metric", factor: 0.01, re: /^(?:cm|centimet(?:er|re)s?)$/ },
  { id: "km", kind: "length", system: "metric", factor: 1000, re: /^(?:km|kilomet(?:er|re)s?)$/ },
  { id: "m", kind: "length", system: "metric", factor: 1, re: /^(?:m|met(?:er|re)s?)$/ },
  { id: "in", kind: "length", system: "imperial", factor: 0.0254, re: /^(?:in\.?|inch(?:es)?)$/ },
  { id: "ft", kind: "length", system: "imperial", factor: 0.3048, re: /^(?:ft\.?|feet|foot)$/ },
  { id: "yd", kind: "length", system: "imperial", factor: 0.9144, re: /^(?:yds?\.?|yards?)$/ },
  { id: "mi", kind: "length", system: "imperial", factor: 1609.344, re: /^(?:mi\.?|miles?)$/ },
  { id: "mg", kind: "mass", system: "metric", factor: 0.001, re: /^mg$/ },
  { id: "g", kind: "mass", system: "metric", factor: 1, re: /^(?:g|grams?|grammes?)$/ },
  { id: "hg", kind: "mass", system: "metric", factor: 100, re: /^hg$/ },
  { id: "kg", kind: "mass", system: "metric", factor: 1000, re: /^(?:kg|kilos?|kilograms?)$/ },
  { id: "oz", kind: "mass", system: "imperial", factor: 28.349523125, re: /^(?:oz\.?|ounces?)$/ },
  { id: "lb", kind: "mass", system: "imperial", factor: 453.59237, re: /^lbs?\.?$/ },
  { id: "ml", kind: "volume", system: "metric", factor: 1, re: /^(?:ml|mL|millilit(?:er|re)s?)$/ },
  { id: "cl", kind: "volume", system: "metric", factor: 10, re: /^cl$/ },
  { id: "dl", kind: "volume", system: "metric", factor: 100, re: /^dl$/ },
  { id: "l", kind: "volume", system: "metric", factor: 1000, re: /^(?:l|L|lit(?:er|re)s?)$/ },
  { id: "tsp", kind: "volume", system: "imperial", factor: 4.92892159375, re: /^(?:tsps?\.?|teaspoons?)$/ },
  { id: "tbsp", kind: "volume", system: "imperial", factor: 14.78676478125, re: /^(?:tbsps?\.?|tbs\.?|tablespoons?)$/ },
  { id: "floz", kind: "volume", system: "imperial", factor: 29.5735295625, ukFactor: 28.4130625, re: /^(?:fl\.? ?oz\.?|fluid ounces?)$/ },
  { id: "cup", kind: "volume", system: "imperial", factor: 236.5882365, re: /^cups?$/ },
  { id: "pt", kind: "volume", system: "imperial", factor: 473.176473, ukFactor: 568.26125, re: /^pints?$/ },
  { id: "qt", kind: "volume", system: "imperial", factor: 946.352946, ukFactor: 1136.5225, re: /^(?:qts?\.?|quarts?)$/ },
  { id: "gal", kind: "volume", system: "imperial", factor: 3785.411784, ukFactor: 4546.09, re: /^(?:gal\.?|gallons?)$/ },
];
function unitDef(u: string): UnitDef | null {
  const t = u.replace(/\s+/g, " ").trim();
  return UNIT_DEFS.find((d) => d.re.test(t)) ?? null;
}

// ---------- parsing ----------
export type Parsed =
  | { ok: true; kind: "currency"; text: string; token: string; amounts: number[] }
  | { ok: true; kind: MeasureKind; text: string; unit: UnitDef; amounts: number[]; shape: "single" | "range" | "tuple" }
  | { ok: true; kind: "temperature"; text: string; scale: "C" | "F"; amounts: number[]; shape: "single" | "range" };

/** Parse one value found by scanValues (the same patterns, anchored). */
export function parseValue(raw: string, ctx: NumberContext): Parsed | Fail {
  const text = raw.replace(/\s+/g, " ").trim();
  for (const [id, re] of patterns(ctx).parse) {
    const m = re.exec(raw.trim());
    if (!m) continue;
    const g = m.groups ?? {};
    const nums = (money: boolean, ...keys: string[]) => {
      const vals: number[] = [];
      for (const k of keys) {
        if (g[k] === undefined) continue;
        const n = parseNumber(g[k]!, ctx, money);
        if (!n.ok) return n;
        vals.push(n.value);
      }
      return { ok: true as const, vals };
    };
    if (id === "cur_pre" || id === "cur_suf" || id === "cur_dash") {
      const n = nums(true, "n1", "n2", "n3");
      if (!n.ok) return { ...n, kind: "currency" };
      if (g.t2 !== undefined && g.t2 !== g.t1) return fail("unparsed", `range mixes ${g.t1} and ${g.t2}`);
      if (n.vals.every((v) => v === 0)) return { ...fail("zero", "zero amount"), kind: "currency" };
      return { ok: true, kind: "currency", text, token: id === "cur_dash" ? (g.d ?? "").trim() : g.t1!, amounts: n.vals };
    }
    if (id === "temp" || id === "temp_bare" || id === "temp_range") {
      const n = nums(false, "n1", "n2");
      if (!n.ok) return { ...n, kind: "temperature" };
      const sc = g.sc ?? (g.scu ? (g.scu === "℃" ? "C" : "F") : g.scw?.[0]);
      const sign = /^[-−–]/.test(raw.trim()) ? -1 : 1;
      const amounts = n.vals.map((v, i) => (i === 0 ? sign * v : v));
      return { ok: true, kind: "temperature", text, scale: sc === "F" ? "F" : "C", amounts, shape: id === "temp_range" ? "range" : "single" };
    }
    const unit = unitDef(g.u ?? "");
    if (!unit) return fail("unsupported_unit", `unknown unit "${g.u}"`);
    if (g.u1 !== undefined && unitDef(g.u1)?.id !== unit.id) return fail("unparsed", `range mixes ${g.u1} and ${g.u}`);
    const n = nums(false, "n1", "n2", "n3");
    if (!n.ok) return { ...n, kind: unit.kind };
    if (id === "range" ? n.vals.every((v) => v === 0) : n.vals.some((v) => v === 0)) return { ...fail("zero", "zero quantity"), kind: unit.kind }; // "0 - 39 cm" is a valid range
    return { ok: true, kind: unit.kind, text, unit, amounts: n.vals, shape: id === "tuple" ? "tuple" : id === "range" ? "range" : "single" };
  }
  return fail("unparsed", `no supported value in "${text}"`);
}

// ---------- currency resolution ----------
const EURO_COUNTRIES = "AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK".split(" ");
const COUNTRY_CURRENCY: Record<string, string> = {
  ...Object.fromEntries(EURO_COUNTRIES.map((c) => [c, "EUR"])),
  SE: "SEK", NO: "NOK", DK: "DKK", IS: "ISK", GB: "GBP", CH: "CHF", LI: "CHF", PL: "PLN", CZ: "CZK", HU: "HUF", RO: "RON", TR: "TRY",
  US: "USD", CA: "CAD", MX: "MXN", BR: "BRL", AU: "AUD", NZ: "NZD", JP: "JPY", CN: "CNY", HK: "HKD", SG: "SGD", KR: "KRW", IN: "INR",
  IL: "ILS", TH: "THB", PH: "PHP", ID: "IDR", MY: "MYR", ZA: "ZAR",
};
const LANG_COUNTRY: Record<string, string> = {
  sv: "SE", nb: "NO", nn: "NO", no: "NO", da: "DK", is: "IS", fi: "FI", ja: "JP", ko: "KR", he: "IL", iw: "IL", th: "TH", pl: "PL", cs: "CZ",
  hu: "HU", ro: "RO", tr: "TR", id: "ID", el: "GR", sk: "SK", sl: "SI", hr: "HR", et: "EE", lv: "LV", lt: "LT", bg: "BG",
};
const TLD_COUNTRY: Record<string, string> = Object.fromEntries(Object.keys(COUNTRY_CURRENCY).map((c) => [c.toLowerCase(), c]));
TLD_COUNTRY.uk = "GB";
delete TLD_COUNTRY.gb;
// Path segments that are usually words, not countries ("/my/orders", "/in/name", "/id/123").
const PATH_NOT_COUNTRY = new Set(["my", "in", "id", "is", "it"]);

/** Countries the page points to, with where each hint came from. */
export function pageCountries(page: PageInfo): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (c: string | undefined, why: string) => {
    if (!c || !COUNTRY_CURRENCY[c]) return;
    out.set(c, [...(out.get(c) ?? []), why]);
  };
  const lang = String(page.lang || "").trim();
  const [base = "", region = ""] = lang.toLowerCase().split(/[-_]/);
  if (region.length === 2) add(region.toUpperCase(), `lang=${lang}`);
  else if (base) add(LANG_COUNTRY[base], `lang=${lang}`);
  const host = String(page.hostname || "").toLowerCase();
  const tld = host.split(".").pop() ?? "";
  if (host.includes(".")) add(TLD_COUNTRY[tld], `domain .${tld}`);
  const segs = String(page.path || "").toLowerCase().split("/").filter(Boolean).slice(0, 2);
  segs.forEach((s, i) => {
    const loc = s.match(/^[a-z]{2}[-_]([a-z]{2})$/);
    if (loc) add(loc[1]!.toUpperCase(), `path /${s}/`);
    else if (i === 0 && /^[a-z]{2}$/.test(s) && !PATH_NOT_COUNTRY.has(s)) add(s === "uk" ? "GB" : s.toUpperCase(), `path /${s}/`);
  });
  return out;
}

export type CurrencyResolution = { ok: true; currency: string; via: string } | (Fail & { candidates: string[] });
/** Which currency a symbol means on this page. An explicit sourceCurrency wins over page hints; ties are refused. */
export function resolveCurrency(token: string, page: PageInfo, sourceCurrency?: string): CurrencyResolution {
  const cands = TOKENS[token] ?? (/^[:,.]\s*[-–—]$/.test(token) ? [LOCAL] : null);
  if (!cands) return { ...fail("unsupported_currency", `unknown currency symbol "${token}"`), candidates: [] };
  if (cands.length === 1 && cands[0] !== LOCAL) return { ok: true, currency: cands[0]!, via: `symbol ${token}` };
  const shown = cands[0] === LOCAL ? `"${token}" (the site's own currency)` : `"${token}" (${cands.join("/")})`;
  if (sourceCurrency) {
    if (cands[0] === LOCAL || cands.includes(sourceCurrency)) return { ok: true, currency: sourceCurrency, via: "sourceCurrency" };
    return { ...fail("currency_mismatch", `${shown} cannot be ${sourceCurrency}`), candidates: [...cands] };
  }
  const hints = pageCountries(page);
  const curs = new Set([...hints.keys()].map((c) => COUNTRY_CURRENCY[c]!));
  const pool = cands[0] === LOCAL ? [...curs] : cands.filter((c) => curs.has(c));
  const why = [...hints.values()].flat().join(", ");
  if (pool.length === 1) return { ok: true, currency: pool[0]!, via: why };
  return {
    ...fail("ambiguous_currency", `${shown} is ambiguous: ${hints.size ? `page hints (${why}) point to ${[...curs].join(", ")}` : "the page gives no country hint (lang, domain, path)"}`),
    candidates: cands[0] === LOCAL ? [] : [...cands],
  };
}

// ---------- formatting ----------
function round(v: number, d: number): number {
  const f = 10 ** d;
  return (Math.sign(v) * Math.round(Math.abs(v) * f + 1e-9)) / f;
}
function fmt(v: number, d: number, keepZeros = false): string {
  const r = round(v, d);
  let s = Math.abs(r).toFixed(d);
  if (!keepZeros && d > 0) s = s.replace(/\.?0+$/, "");
  const [i, f] = s.split(".");
  return (r < 0 ? "-" : "") + i!.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (f ? "." + f : "");
}
const ZERO_DECIMAL = new Set(["JPY", "KRW", "ISK", "HUF", "IDR"]);
const SYMBOL: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", INR: "₹", KRW: "₩", ILS: "₪" };
/** 2 decimals; whole units for large amounts (>= 1000) and currencies without minor units in practice. */
export function formatMoney(v: number, code: string): string {
  const s = fmt(v, ZERO_DECIMAL.has(code) || Math.abs(v) >= 1000 ? 0 : 2, true);
  return SYMBOL[code] ? `${SYMBOL[code]}${s}` : `${s} ${code}`;
}

interface OutUnit { label: string; plural?: string; perBase: number; decimals: (v: number) => number }
const O: Record<string, OutUnit> = {
  in: { label: "in", perBase: 0.0254, decimals: () => 1 },
  ft: { label: "ft", perBase: 0.3048, decimals: () => 1 },
  mi: { label: "mi", perBase: 1609.344, decimals: (v) => (v < 1 ? 2 : 1) },
  oz: { label: "oz", perBase: 28.349523125, decimals: () => 1 },
  lb: { label: "lb", perBase: 453.59237, decimals: (v) => (v >= 100 ? 0 : 1) },
  tsp: { label: "tsp", perBase: 4.92892159375, decimals: () => 1 },
  tbsp: { label: "tbsp", perBase: 14.78676478125, decimals: () => 1 },
  cup: { label: "cup", plural: "cups", perBase: 236.5882365, decimals: (v) => (v < 1 ? 2 : 1) },
  qt: { label: "qt", perBase: 946.352946, decimals: () => 1 },
  gal: { label: "gal", perBase: 3785.411784, decimals: () => 1 },
  mm: { label: "mm", perBase: 0.001, decimals: () => 0 },
  cm: { label: "cm", perBase: 0.01, decimals: () => 1 },
  m: { label: "m", perBase: 1, decimals: () => 2 },
  km: { label: "km", perBase: 1000, decimals: (v) => (v < 1 ? 2 : 1) },
  g: { label: "g", perBase: 1, decimals: () => 0 },
  kg: { label: "kg", perBase: 1000, decimals: () => 2 },
  ml: { label: "ml", perBase: 1, decimals: () => 0 },
  l: { label: "l", perBase: 1000, decimals: () => 2 },
};
/** Target unit for a value (by its largest part in base units), US-recipe friendly for volumes. */
function pickUnit(src: UnitDef, maxBase: number, target: UnitSystem): OutUnit | null {
  if (target === "imperial") {
    if (src.kind === "length") return src.id === "km" ? O.mi! : src.id === "m" && maxBase >= 1 ? O.ft! : O.in!;
    if (src.kind === "mass") return src.id === "mg" ? null : maxBase < 453.59237 ? O.oz! : O.lb!;
    return maxBase < 14.78676478125 ? O.tsp! : maxBase < 59.1470591875 ? O.tbsp! : maxBase < 946.352946 ? O.cup! : maxBase < 3785.411784 ? O.qt! : O.gal!;
  }
  if (src.kind === "length") return src.id === "mi" ? O.km! : src.id === "in" || maxBase < 1 ? O.cm! : O.m!;
  if (src.kind === "mass") return maxBase < 1000 ? O.g! : O.kg!;
  return maxBase < 1000 ? O.ml! : O.l!;
}

// ---------- conversion ----------
export interface ConvertTarget { targetCurrency?: string; sourceCurrency?: string; system?: UnitSystem; page: PageInfo; rates?: FxSnapshot }
export type Converted = { ok: true; kind: Kind; source: string; target: string; rate?: { from: string; to: string; rate: number } };

/** Units of `to` per 1 `from`, crossed through EUR. Null if either currency is not in the snapshot. */
export function crossRate(from: string, to: string, snap: FxSnapshot = FX_SNAPSHOT): number | null {
  const r = (c: string) => (c === "EUR" ? 1 : snap.rates[c]);
  const a = r(from), b = r(to);
  return a && b ? b / a : null;
}

export function convertParsed(p: Parsed, t: ConvertTarget): Converted | Fail {
  const snap = t.rates ?? FX_SNAPSHOT;
  if (p.kind === "currency") {
    if (!t.targetCurrency) return fail("unsupported_currency", "no target currency");
    const res = resolveCurrency(p.token, t.page, t.sourceCurrency);
    if (!res.ok) return res;
    if (res.currency === t.targetCurrency) return fail("already_target", `already in ${t.targetCurrency}`);
    const rate = crossRate(res.currency, t.targetCurrency, snap);
    if (rate === null) return fail("unsupported_currency", `${res.currency} is not in the ECB reference rates`);
    const rTo = t.targetCurrency === "EUR" ? 1 : snap.rates[t.targetCurrency]!;
    const rFrom = res.currency === "EUR" ? 1 : snap.rates[res.currency]!;
    const vals = p.amounts.map((a) => (a * rTo) / rFrom);
    return { ok: true, kind: "currency", source: p.text, target: vals.map((v) => formatMoney(v, t.targetCurrency!)).join("–"), rate: { from: res.currency, to: t.targetCurrency, rate } };
  }
  if (!t.system) return fail("unsupported_unit", "no target unit system");
  if (p.kind === "temperature") {
    const want = t.system === "imperial" ? "F" : "C";
    if (p.scale === want) return fail("already_target", `already in °${want}`);
    const vals = p.amounts.map((v) => (want === "F" ? (v * 9) / 5 + 32 : ((v - 32) * 5) / 9));
    return { ok: true, kind: "temperature", source: p.text, target: `${vals.map((v) => fmt(v, 0)).join("–")}°${want}` };
  }
  if (p.unit.system === t.system) return fail("already_target", `already in ${t.system} units`);
  const uk = /^(GB|IE)$/.test([...pageCountries(t.page).keys()].join(" "));
  const factor = (uk && p.unit.ukFactor) || p.unit.factor;
  const base = p.amounts.map((a) => a * factor);
  const out = pickUnit(p.unit, Math.max(...base), t.system);
  if (!out) return fail("unsupported_unit", `${p.unit.id} has no everyday ${t.system} equivalent`);
  const vals = base.map((b) => b / out.perBase);
  const d = out.decimals(Math.max(...vals));
  const shown = vals.map((v) => fmt(v, d));
  const label = out.plural && !(shown.length === 1 && shown[0] === "1") ? out.plural : out.label;
  return { ok: true, kind: p.kind, source: p.text, target: `${shown.join(p.shape === "tuple" ? "×" : "–")} ${label}` };
}

// ---------- planning (used by the executor and by its independent re-check) ----------
export interface ValueCandidate { ref: string; text: string; matches: string[]; converted?: boolean }
export interface PlanOptions { kinds: readonly Kind[]; targetCurrency?: string; sourceCurrency?: string; system?: UnitSystem; page: PageInfo; rates?: FxSnapshot }
export interface PlannedLabel { ref: string; label: string; title: string; parts: { kind: Kind; source: string; target: string }[] }
export interface SkippedValue { ref: string; text: string; code: SkipCode; reason: string }
export interface ConversionPlan {
  items: PlannedLabel[];
  skipped: SkippedValue[];
  converted: Record<Kind, number>;
  rates: { from: string; to: string; rate: number }[];
  ambiguity: { token: string; candidates: string[]; reason: string } | null;
  snapshot: { source: string; sourceUrl: string; date: string };
}

const norm = (s: string) => s.replace(/[\s⁣]+/g, " ").trim();

/** Decide every label deterministically from the values read off the page. */
export function planConversions(cands: ValueCandidate[], o: PlanOptions): ConversionPlan {
  const snap = o.rates ?? FX_SNAPSHOT;
  const ctx = numberContext(o.page.lang);
  const kinds = new Set(o.kinds);
  const plan: ConversionPlan = {
    items: [], skipped: [], rates: [], ambiguity: null,
    converted: { currency: 0, length: 0, mass: 0, volume: 0, temperature: 0 },
    snapshot: { source: snap.source, sourceUrl: snap.sourceUrl, date: snap.date },
  };
  for (const c of cands) {
    if (c.converted) {
      plan.skipped.push({ ref: c.ref, text: norm(c.matches[0] ?? c.text), code: "already_converted", reason: "already has a conversion label" });
      continue;
    }
    const parts: Converted[] = [];
    let skippedHere = 0;
    for (const m of c.matches.slice(0, 12)) {
      const p = parseValue(m, ctx);
      const kindOk = p.ok ? kinds.has(p.kind) : !p.kind || kinds.has(p.kind);
      if (!kindOk) continue;
      const cv = p.ok ? convertParsed(p, { ...o, rates: snap }) : p;
      if (!cv.ok) {
        skippedHere++;
        plan.skipped.push({ ref: c.ref, text: norm(m), code: cv.code, reason: cv.reason });
        if (cv.code === "ambiguous_currency" && p.ok && p.kind === "currency" && !plan.ambiguity) {
          plan.ambiguity = { token: p.token, candidates: (cv as Fail & { candidates?: string[] }).candidates ?? [], reason: cv.reason };
        }
        continue;
      }
      parts.push(cv);
      plan.converted[cv.kind]++;
      if (cv.rate && !plan.rates.some((r) => r.from === cv.rate!.from && r.to === cv.rate!.to)) plan.rates.push(cv.rate);
    }
    if (!parts.length) continue;
    let rest = norm(c.text);
    for (const m of c.matches) rest = rest.replace(norm(m), " ");
    const short = parts.length === 1 && skippedHere === 0 && c.matches.length === 1 && !/[\p{L}\p{N}]/u.test(rest);
    const used = parts.filter((p) => p.rate).map((p) => p.rate!);
    let label = short ? `≈ ${parts[0]!.target}` : parts.map((p) => `${norm(p.source)} ≈ ${p.target}`).join(" · ");
    if (used.length) label += ` · ECB ${snap.date}`;
    const rateText = used.filter((r, i) => used.findIndex((x) => x.from === r.from) === i).map((r) => `1 ${r.from} = ${r.rate.toPrecision(6)} ${r.to}`).join(", ");
    const title =
      "Added by the webpage agent; not shown by the site. " +
      (used.length ? `${rateText}: ECB euro foreign exchange reference rates of ${snap.date} (${snap.sourceUrl}). ` : "") +
      (parts.some((p) => p.kind !== "currency") ? "Units converted with exact definitions (US customary), then rounded." : "");
    plan.items.push({ ref: c.ref, label: label.slice(0, 400), title: title.trim().slice(0, 400), parts: parts.map((p) => ({ kind: p.kind, source: norm(p.source), target: p.target })) });
  }
  return plan;
}

// ---------- ECB snapshot parsing (scripts/update-fx.ts) ----------
/** Parse https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml: units of each currency per 1 EUR. */
export function parseEcbDailyXml(xml: string): { date: string; rates: Record<string, number> } {
  const dates = [...xml.matchAll(/<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]\s*>/g)].map((m) => m[1]!);
  if (dates.length !== 1) throw new Error(`expected one rate date, found ${dates.length}`);
  const rates: Record<string, number> = {};
  for (const m of xml.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"](\d+(?:\.\d+)?)['"]\s*\/>/g)) {
    const v = Number(m[2]);
    if (!(v > 0) || !Number.isFinite(v) || m[1] === "EUR" || m[1]! in rates) throw new Error(`bad rate for ${m[1]}`);
    rates[m[1]!] = v;
  }
  if (Object.keys(rates).length < 20 || !rates.USD) throw new Error(`unexpected ECB format (${Object.keys(rates).length} rates)`);
  return { date: dates[0]!, rates };
}

export function supportedCurrencies(snap: FxSnapshot = FX_SNAPSHOT): string[] {
  return ["EUR", ...Object.keys(snap.rates)].sort();
}
