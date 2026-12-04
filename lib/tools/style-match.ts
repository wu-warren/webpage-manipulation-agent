// Compares a requested CSS value with the browser's computed value.
// Computed styles are normalized by the browser (line-height 1.6 -> "28.8px",
// #333 -> "rgb(51, 51, 51)", 1.2em -> px), so a plain string compare reports
// correct edits as failures.

const norm = (s: string) => s.replace(/\s+/g, "").replace(/["']/g, "").toLowerCase();

function toPx(v: string, fontSizePx: number | null): number | null {
  const m = v.trim().toLowerCase().match(/^(-?\d*\.?\d+)(px|em|rem|%)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2] ?? "";
  if (unit === "px") return n;
  if (unit === "rem") return n * 16;
  if (unit === "em" || unit === "") return fontSizePx === null ? null : n * fontSizePx;
  if (unit === "%") return fontSizePx === null ? null : (n / 100) * fontSizePx;
  return null;
}

function toRgb(v: string): string | null {
  const s = v.trim().toLowerCase();
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hex) {
    const raw = hex[1] ?? "";
    const h = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
    return `${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)}`;
  }
  const rgb = s.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*(?:[,/]\s*(1|1\.0+|100%)\s*)?\)$/);
  if (rgb) return `${rgb[1]},${rgb[2]},${rgb[3]}`;
  if (s === "white") return "255,255,255";
  if (s === "black") return "0,0,0";
  return null;
}

const firstFamily = (v: string) => norm(v.split(",")[0] ?? "");

export function styleMatches(property: string, expected: string, actual: string | null, fontSizePx: number | null): boolean {
  if (actual === null) return false;
  if (norm(actual) === norm(expected)) return true;

  if (property === "font-family") return firstFamily(actual) === firstFamily(expected);

  if (property === "color" || property === "background-color") {
    const a = toRgb(actual);
    const e = toRgb(expected);
    return a !== null && a === e;
  }

  if (property === "font-weight") {
    const map: Record<string, string> = { normal: "400", bold: "700" };
    const n = (s: string) => map[norm(s)] ?? norm(s);
    return n(actual) === n(expected);
  }

  if (["font-size", "line-height", "max-width", "letter-spacing", "word-spacing"].includes(property)) {
    // font-size in em/% is relative to the parent, which we don't observe; accept only absolute units there.
    const base = property === "font-size" ? null : fontSizePx;
    const a = toPx(actual, null);
    const e = toPx(expected, base);
    return a !== null && e !== null && Math.abs(a - e) <= 0.5;
  }

  return false;
}
