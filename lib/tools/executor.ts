// Executes validated tool calls against the in-page runtime, keeps server-side datasets/calculations,
// and auto-verifies every mutation against the actual DOM. Failed verification rolls the step back.
import { settlePage } from "../browser/settle";
import type { Page } from "playwright-core";
import { randomBytes, createHash } from "node:crypto";
import { callRuntime, evaluateWithTimeout } from "../runtime/bridge";
import { TOOL_SCHEMAS, MUTATING, UNJOURNALED, type ToolName, type AssertionT, type WhereT } from "./schemas";
import { checkUrlSyntax, normalizeUrlInput } from "../security/urls";
import { calculateUnitPrices, parsePrice, parseQuantity, type TargetUnit } from "./units";
import { styleMatches } from "./style-match";
import { convertRecipeLines } from "./recipe-units";
import { enableNetworkAdBlock } from "../browser/guard";
import { parseSummaryText, cleanHeading, layoutProblems, SUMMARY_MAX_ITEMS, type SummaryItem, type LayoutMetrics } from "./summary";
import { DEFAULT_TRANSLATE_LIMITS, checkTranslation, languageCode, translateSegments, type TranslateLimits, type Translator } from "./translate";

export interface ExecutorOptions {
  /** Model-backed translator for translate_page (omitted in mock mode and most tests). */
  translator?: Translator;
  /** The run's abort signal (cancel/timeout), passed to translation sub-calls. */
  signal?: AbortSignal;
  /** Epoch ms when the run times out: translate_page stops early enough to apply, verify and finish. */
  deadline?: number;
  translateLimits?: Partial<TranslateLimits>;
}

import { planConversions, supportedCurrencies, type ConversionPlan, type Kind, type PlanOptions, type ValueCandidate } from "./convert";
import { FX_SNAPSHOT } from "./fx-rates";

interface ValueScan {
  page: { lang: string | null; hostname: string; path: string };
  candidates: (ValueCandidate & { fp: string; labels: { text: string; stepId: string; placed: boolean }[] })[];
  total: number;
  truncated: boolean;
  missing: string[];
}

function summarizeSkipped(skipped: ConversionPlan["skipped"]) {
  const byReason: Record<string, number> = {};
  const examples: { text: string; reason: string }[] = [];
  for (const s of skipped) {
    byReason[s.code] = (byReason[s.code] ?? 0) + 1;
    if (examples.length < 8 && byReason[s.code]! <= 2) examples.push({ text: s.text.slice(0, 60), reason: s.reason.slice(0, 160) });
  }
  return { total: skipped.length, byReason, examples };
}

export interface ToolResult { ok: boolean; data?: unknown; error?: { code: string; message: string }; warnings?: string[] }

export interface Dataset {
  id: string;
  groupRef: string;
  fields: { name: string; kind: string; hint?: string }[];
  records: { ref: string; index: number; hidden: boolean; values: Record<string, string | null>; notes: string[] }[];
}
export interface Calc { id: string; datasetId: string; result: ReturnType<typeof calculateUnitPrices>; priceField: string; quantityField: string }
export interface StepRecord { stepId: string; tool: ToolName; summary: string; verified: boolean }
export interface VerificationRecord { tool: string; assertion: string; pass: boolean; expected: unknown; actual: unknown }
/** Main-content text blocks whose text is cut off by a clipping container or the viewport edge (refs, by identity). */
export interface ClipSnapshot { scopeRef: string | null; refs: string[]; sampled: number; docOverflowX: number }

/** Server-side checks the model cannot request directly (extra keys are stripped by the zod schema). */
type InternalCheck =
  | { type: "text_not_clipped"; clipBaseline: ClipSnapshot | null }
  | { type: "styles_applied"; refs: string[]; expect: Record<string, string> }
  | { type: "min_contrast"; refs: string[]; min: number }
  | { type: "summary_block"; ref: string; heading: string; items: SummaryItem[] }
  | { type: "main_text_unchanged"; mainFp: string | null }
  | { type: "layout_guard"; ref: string; before: LayoutMetrics };
type Check = AssertionT | InternalCheck;

/** Tools whose layout effects are checked for newly clipped text (and which take their own pre-step snapshot). */
const CLIP_GUARDED: ReadonlySet<ToolName> = new Set(["set_styles", "add_css", "readability"]);
const CLIP_HINT =
  "Text was pushed past a clipping edge. Do not set width, max-width, margins, transforms or position on <main>, <body> or layout wrappers; for easier reading call readability (preset), or style the text blocks (p, li) themselves.";

/** Reading presets (British Dyslexia Association style guide; WCAG 1.4.8/1.4.12 spacing). Explicit args override them. */
export const READABILITY_PRESETS = {
  dyslexia: { fontFamily: "Verdana, Arial, Helvetica, sans-serif", fontSize: 20, lineHeight: 1.7, letterSpacing: 0.05, wordSpacing: 0.16, maxLineLength: 65, colors: "soft" },
  low_vision: { fontFamily: "Atkinson Hyperlegible, Verdana, Arial, sans-serif", fontSize: 24, lineHeight: 1.6, letterSpacing: 0.03, wordSpacing: 0.1, maxLineLength: 60, colors: "high_contrast" },
  plain: { fontFamily: "Arial, Helvetica, sans-serif", fontSize: 18, lineHeight: 1.6, letterSpacing: 0, wordSpacing: 0, maxLineLength: 75, colors: "keep" },
} as const;

export interface RunState {
  txId: string;
  datasets: Map<string, Dataset>;
  calcs: Map<string, Calc>;
  steps: StepRecord[];
  verifications: VerificationRecord[];
  baseline: { mainFp: string | null } | null;
  /** Sanitized structural profile for OKF export: no page text beyond titles/signatures. */
  profile: PageProfile;
  /** Tool calls that succeeded, with ref-free arguments, for recipe generalization. */
  usedSteps: { tool: string; args: Record<string, unknown> }[];
  /** Actions with effects the journal cannot undo (scripts, clicks, typing, navigation). */
  unjournaled: { tool: string; summary: string }[];
  /** Set when the page navigated during the run (journal steps of the old document are gone). */
  navigated: boolean;
  /** Clipped main-content text before this run's first change; `text_not_clipped` counts only blocks clipped since. */
  clipBaseline: ClipSnapshot | null;
  /** Tokens used by model sub-calls inside tools (translate_page), added to the run's usage. */
  subUsage: { inputTokens: number; outputTokens: number };
}
export interface PageProfile {
  title: string | null;
  url: string | null;
  hasMainContent: boolean | null;
  landmarks: number | null;
  distractionCandidates: number | null;
  groups: { signature: string; itemCount: number; coverage: Record<string, number> }[];
  extractedFields: { name: string; kind: string; missing: number; total: number }[];
}

export function newRunState(txId: string): RunState {
  return { txId, datasets: new Map(), calcs: new Map(), steps: [], verifications: [], baseline: null, usedSteps: [], unjournaled: [], navigated: false, clipBaseline: null, subUsage: { inputTokens: 0, outputTokens: 0 }, profile: { title: null, url: null, hasMainContent: null, landmarks: null, distractionCandidates: null, groups: [], extractedFields: [] } };
}

const sid = (p: string) => `${p}_${randomBytes(5).toString("hex")}`;

/**
 * Tools whose success may intentionally change main-content source text (edits, deletions, inserted
 * non-generated HTML, scripts, user-like input the page reacts to). After one of them succeeds the
 * protected_visible text baseline is re-read, so the check stays meaningful for later steps instead of
 * being switched off for the rest of the run. Agent-generated nodes (labels, tables, summaries) are
 * excluded from fingerprints, so add_summary never changes the baseline; it is listed for completeness.
 * scroll/wait are listed because lazy-loaded or client-rendered content may legitimately appear after them.
 */
export const TEXT_CHANGING_TOOLS: ReadonlySet<string> = new Set([
  "reorder_group", "filter_group", "add_labels", "render_table", "compare_unit_prices",
  "replace_text", "translate_page", "convert_recipe_units", "reduce_motion", "set_text", "set_html", "insert_html", "add_summary", "remove_elements", "set_attributes",
  "run_script", "click", "type_text", "press_key", "scroll", "wait", "undo_last_step",
]);


function err(code: string, message: string): ToolResult {
  return { ok: false, error: { code, message } };
}

function numeric(v: string | null): number | null {
  if (v == null) return null;
  const p = parsePrice(v);
  if (p.ok) return Number(p.micros) / 1e6;
  const m = v.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

export function matchesWhere(value: string | null, w: WhereT): boolean {
  if (w.op === "contains" || w.op === "not_contains") {
    const has = (value ?? "").toLowerCase().includes(String(w.value).toLowerCase());
    return w.op === "contains" ? has : !has;
  }
  if (w.op === "equals") {
    const n = numeric(value);
    if (typeof w.value === "number") return n !== null && n === w.value;
    return (value ?? "").trim().toLowerCase() === String(w.value).trim().toLowerCase();
  }
  const n = numeric(value);
  const t = typeof w.value === "number" ? w.value : Number(w.value);
  if (n === null || !Number.isFinite(t)) return false; // unknown values never match numeric filters
  return w.op === "lt" ? n < t : w.op === "lte" ? n <= t : w.op === "gt" ? n > t : n >= t;
}

const BUILTIN_FIELDS = new Set(["_text", "_link"]);
const hasField = (ds: Dataset, name: string) => BUILTIN_FIELDS.has(name) || ds.fields.some((f) => f.name === name);

/** A sort/table field that could not be read for most items is not data: refuse instead of "verifying" nothing. */
function unreadField(records: Dataset["records"], field: string): string | null {
  const missing = records.filter((r) => r.values[field] == null).length;
  if (records.length === 0 || missing * 2 <= records.length) return null;
  return `Field "${field}" could not be read for ${missing} of ${records.length} items, so it cannot be used. Re-run extract_records with a hint that matches the label printed next to the value on the page (or kind "quantity"/"number"), or tell the user it is not shown.`;
}

function sortRecords(records: Dataset["records"], field: string, dir: "asc" | "desc", numericSort?: boolean) {
  const withIdx = records.map((r, i) => ({ r, i }));
  const isNum = numericSort ?? records.filter((r) => numeric(r.values[field] ?? null) !== null).length >= records.length / 2;
  withIdx.sort((a, b) => {
    const va = a.r.values[field] ?? null;
    const vb = b.r.values[field] ?? null;
    if (va === null && vb === null) return a.i - b.i;
    if (va === null) return 1; // unknowns last regardless of direction
    if (vb === null) return -1;
    let c: number;
    if (isNum) {
      const na = numeric(va), nb = numeric(vb);
      if (na === null || nb === null) c = na === null ? (nb === null ? 0 : 1) : -1;
      else c = na - nb;
    } else c = va.localeCompare(vb);
    if (dir === "desc") c = -c;
    return c || a.i - b.i;
  });
  return withIdx.map((x) => x.r);
}

/**
 * Fixed page-side code (never model-authored), evaluated as a string so transpiler helpers cannot leak into it:
 * decodes two PNG screenshots from bytes (no fetch, so page CSP does not apply), diffs them on a coarse grid
 * and returns the largest changed regions in CSS pixels.
 */
const DIFF_REGIONS_JS = `async (a, b, cssW) => {
  const dec = async (s) => {
    const bin = atob(s);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return createImageBitmap(new Blob([u], { type: "image/png" }));
  };
  const [ia, ib] = await Promise.all([dec(a), dec(b)]);
  const w = Math.min(ia.width, ib.width), h = Math.min(ia.height, ib.height);
  const g = new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true });
  g.drawImage(ia, 0, 0);
  const da = g.getImageData(0, 0, w, h).data;
  g.clearRect(0, 0, w, h);
  g.drawImage(ib, 0, 0);
  const db = g.getImageData(0, 0, w, h).data;
  const scale = cssW > 0 ? w / cssW : 1;
  const cell = Math.max(8, Math.round(32 * scale));
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
  const hit = new Uint8Array(gw * gh);
  for (let y = 0; y < h; y += 2)
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4;
      if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 24) hit[Math.floor(y / cell) * gw + Math.floor(x / cell)] = 1;
    }
  const seen = new Uint8Array(gw * gh);
  const found = [];
  for (let k = 0; k < hit.length; k++) {
    if (!hit[k] || seen[k]) continue;
    const box = { n: 0, x0: gw, y0: gh, x1: 0, y1: 0 };
    const stack = [k];
    seen[k] = 1;
    while (stack.length) {
      const q = stack.pop();
      const qx = q % gw, qy = Math.floor(q / gw);
      box.n++;
      box.x0 = Math.min(box.x0, qx); box.y0 = Math.min(box.y0, qy);
      box.x1 = Math.max(box.x1, qx); box.y1 = Math.max(box.y1, qy);
      const near = [qx + 1 < gw ? q + 1 : -1, qx > 0 ? q - 1 : -1, qy + 1 < gh ? q + gw : -1, qy > 0 ? q - gw : -1];
      for (const nk of near) if (nk >= 0 && hit[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
    }
    found.push(box);
  }
  return found.sort((p, q) => q.n - p.n).slice(0, 5).map((r) => ({
    x: Math.round((r.x0 * cell) / scale), y: Math.round((r.y0 * cell) / scale),
    width: Math.round(((r.x1 - r.x0 + 1) * cell) / scale), height: Math.round(((r.y1 - r.y0 + 1) * cell) / scale),
  }));
}`;


export class ToolExecutor {
  constructor(private page: Page, private key: string, private state: RunState, private opts: ExecutorOptions = {}) {}

  private rt<T = any>(name: string, args: unknown) {
    return callRuntime<T>(this.page, this.key, name, args);
  }

  async execute(name: string, rawArgs: unknown): Promise<ToolResult> {
    if (!(name in TOOL_SCHEMAS) || name === "finish") return err("unknown_tool", `Unknown tool ${name}`);
    // Models often send "" or null for optional refs; treat that as "not given".
    const cleaned = rawArgs && typeof rawArgs === "object" ? { ...(rawArgs as Record<string, unknown>) } : {};
    for (const k of ["ref", "within", "groupRef", "anchorRef"]) if (cleaned[k] === "" || cleaned[k] === null) delete cleaned[k];
    const parsed = TOOL_SCHEMAS[name as ToolName].safeParse(cleaned);
    if (!parsed.success) {
      return err("invalid_args", parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; "));
    }
    const args = parsed.data as any;
    try {
      if (!this.state.baseline) {
        const o = await this.rt<any[]>("observe", { queries: [{ type: "page" }] });
        this.state.baseline = { mainFp: o.ok ? o.data[0]?.mainFp ?? null : null };
      }
      if (MUTATING.has(name as ToolName) && !UNJOURNALED.has(name as ToolName) && !CLIP_GUARDED.has(name as ToolName) && !this.state.clipBaseline) {
        this.state.clipBaseline = await this.clipSnapshot();
      }
      const res = await this.dispatch(name as ToolName, args);
      if (res.ok) {
        this.record(name as ToolName, args, res.data as any);
        if (TEXT_CHANGING_TOOLS.has(name) && this.state.baseline) await this.rebaseline();
      }
      return res;
    } catch (e) {
      return err("tool_exception", String((e as Error).message || e).split("\n")[0]!.slice(0, 300));
    }
  }

  private async dispatch(name: ToolName, a: any): Promise<ToolResult> {
    const tx = this.state.txId;
    switch (name) {
      case "inspect_page":
      case "find_elements":
      case "inspect_element":
      case "find_repeated_groups":
        return this.rt(name, a);

      case "extract_records": {
        const r = await this.rt<{ records: Dataset["records"]; warnings: string[] }>("extract_records", a);
        if (!r.ok) return r;
        const ds: Dataset = { id: sid("ds"), groupRef: a.groupRef, fields: a.fields, records: r.data.records };
        this.state.datasets.set(ds.id, ds);
        const missing: Record<string, number> = {};
        for (const f of a.fields) missing[f.name] = ds.records.filter((x) => x.values[f.name] == null).length;
        // Built-in _text/_link stay server-side (they are long and would cost tokens on every record).
        const shown = ds.records.slice(0, 40).map((x) => ({ ...x, values: Object.fromEntries(Object.entries(x.values).filter(([k]) => !BUILTIN_FIELDS.has(k))) }));
        return {
          ok: true,
          data: { datasetId: ds.id, recordCount: ds.records.length, missingByField: missing, records: shown, truncatedForDisplay: ds.records.length > 40 },
          warnings: r.data.warnings,
        };
      }

      case "calculate_unit_prices": {
        const ds = this.state.datasets.get(a.datasetId);
        if (!ds) return err("unknown_dataset", "Unknown datasetId; call extract_records first");
        const pf = a.priceField ?? ds.fields.find((f) => f.kind === "price")?.name;
        const qf = a.quantityField ?? ds.fields.find((f) => f.kind === "quantity")?.name;
        if (!pf || !qf) return err("invalid_args", "dataset needs a price field and a quantity field");
        const visible = ds.records.filter((r) => !r.hidden);
        const result = calculateUnitPrices(visible.map((r) => ({ ref: r.ref, price: r.values[pf] ?? null, quantity: r.values[qf] ?? null })), a.targetUnit as TargetUnit | "auto");
        const calc: Calc = { id: sid("calc"), datasetId: ds.id, result, priceField: pf, quantityField: qf };
        this.state.calcs.set(calc.id, calc);
        return {
          ok: true,
          data: {
            calcId: calc.id,
            targetUnit: result.target,
            currency: result.currency,
            rankedCount: result.rankedRefs.length,
            unrankable: result.rows.filter((r) => !r.rankable).map((r) => ({ ref: r.ref, reason: r.reason, priceText: r.priceText, quantityText: r.quantityText })),
            rows: result.rows.map((r) => ({ ref: r.ref, label: r.label, unitPrice: r.unitPrice === null ? null : Number(r.unitPrice.toFixed(6)) })),
            rankedRefs: result.rankedRefs,
          },
          warnings: result.warnings,
        };
      }

      case "compare_unit_prices": {
        // Composite: runs the granular steps back-to-back inside one tool call so a re-rendering page has
        // no model round-trip window to invalidate refs between extraction and mutation.
        const fields = [{ name: "title", kind: "title" }, { name: "price", kind: "price" }, { name: "quantity", kind: "quantity" }, { name: "link", kind: "link" }];
        const ex = await this.dispatch("extract_records", { groupRef: a.groupRef, fields });
        if (!ex.ok) return ex;
        const datasetId = (ex.data as any).datasetId as string;
        const calc = await this.dispatch("calculate_unit_prices", { datasetId, targetUnit: a.targetUnit });
        if (!calc.ok) return calc;
        const cd = calc.data as any;
        const done: string[] = [];
        if (a.output === "table") {
          const parentRef = await this.groupParentRef(a.groupRef);
          if (!parentRef) return err("stale_ref", "Group changed; call find_repeated_groups again");
          const t = await this.dispatch("render_table", { datasetId, calcId: cd.calcId, anchorRef: parentRef, position: "before", caption: `Unit price comparison (per ${cd.targetUnit})`, columns: [{ field: "title", label: "Product" }, { field: "quantity", label: "Size" }, { field: "price", label: "Price" }] });
          if (!t.ok) return t;
          done.push(`table with ${(t.data as any).rows} rows`);
        } else {
          const l = await this.dispatch("add_labels", { calcId: cd.calcId });
          if (!l.ok) return l;
          done.push(`${cd.rows.length} labels`);
          if (a.sort && cd.rankedCount > 1) {
            const r = await this.dispatch("reorder_group", { groupRef: a.groupRef, calcId: cd.calcId, direction: "asc" });
            if (!r.ok) return { ok: false, error: r.error, data: { note: "labels were added and kept; sorting failed — try output:'table'" } };
            done.push("sorted best value first");
          }
        }
        return {
          ok: true,
          data: { summary: `unit prices per ${cd.targetUnit}: ${done.join(", ")}`, calcId: cd.calcId, datasetId, targetUnit: cd.targetUnit, rankedCount: cd.rankedCount, unrankable: cd.unrankable, missingByField: (ex.data as any).missingByField },
          warnings: calc.warnings,
        };
      }

      case "hide_elements": {
        const r = await this.rt<{ stepId: string }>("hide_elements", { refs: a.refs, txId: tx });
        if (!r.ok) return r;
        return this.autoVerify(name, r.data.stepId, `hid ${a.refs.length} element(s)`, a.refs.slice(0, 50).map((ref: string) => ({ type: "hidden", ref }) as AssertionT));
      }

      case "set_styles": {
        const before = await this.clipSnapshot();
        this.state.clipBaseline ??= before;
        const r = await this.rt<{ stepId: string; contrastAfter: number[]; rejected: string[] }>("set_styles", { refs: a.refs, styles: a.styles, important: a.important, txId: tx });
        if (!r.ok) return r;
        const checks: Check[] = [];
        if (a.styles["font-size"]?.endsWith("px")) checks.push(...a.refs.slice(0, 10).map((ref: string) => ({ type: "style", ref, property: "font-size", equals: a.styles["font-size"] }) as AssertionT));
        checks.push({ type: "text_not_clipped", clipBaseline: before });
        const res = await this.autoVerify(name, r.data.stepId, `styled ${a.refs.length} element(s): ${Object.keys(a.styles).join(", ")}`, checks, { contrastAfter: r.data.contrastAfter });
        if (r.data.rejected?.length) res.warnings = [`browser ignored invalid values for: ${r.data.rejected.join(", ")}`];
        return res;
      }

      case "readability": {
        const p = READABILITY_PRESETS[(a.preset ?? "plain") as keyof typeof READABILITY_PRESETS];
        const cfg = {
          fontFamily: a.fontFamily ?? p.fontFamily,
          fontSize: a.fontSize ?? p.fontSize,
          growOnly: a.fontSize === undefined, // a preset size never shrinks text that is already larger
          lineHeight: a.lineHeight ?? p.lineHeight,
          letterSpacing: a.letterSpacing ?? p.letterSpacing,
          wordSpacing: a.wordSpacing ?? p.wordSpacing,
          maxLineLength: a.maxLineLength ?? p.maxLineLength,
          colors: a.colors ?? p.colors,
        };
        const before = await this.clipSnapshot(a.ref);
        if (!a.ref) this.state.clipBaseline ??= before;
        else this.state.clipBaseline ??= await this.clipSnapshot();
        type Applied = { fontFamily: string; fontSize: number; lineHeight: number; letterSpacing: number; wordSpacing: number; maxLineLength: number | null; colors: string; textColor: string | null };
        const r = await this.rt<{ stepId: string; scopeRef: string; scope: string; styledBlocks: number; sampleRefs: string[]; applied: Applied }>("readability", { ...cfg, ref: a.ref, txId: tx });
        if (!r.ok) return r;
        const d = r.data;
        // Repair, inside the same journal step: where bigger text would be cut off (a narrow widget with
        // overflow hidden), leave those blocks unchanged instead of failing the whole page. At most two passes.
        const left = new Set<string>();
        const known = before?.refs ?? [];
        let styledBlocks = d.styledBlocks;
        for (let pass = 0; pass < 2; pass++) {
          await this.settleTransitions();
          const now = await this.clipSnapshot(before?.scopeRef ?? d.scopeRef, known);
          if (!now || now.newCount === 0) break;
          const fresh = now.refs.filter((x) => !known.includes(x));
          const x = await this.rt<{ excluded: number; refs: string[]; styledBlocks: number }>("readability_exclude", { stepId: d.stepId, refs: fresh });
          if (!x.ok || x.data.excluded === 0) break;
          for (const ref of x.data.refs) left.add(ref);
          styledBlocks = x.data.styledBlocks;
        }
        const leftUnchanged = d.styledBlocks - styledBlocks;
        const samples = d.sampleRefs.filter((ref) => ref && !left.has(ref));
        const ap = d.applied;
        const expect: Record<string, string> = { "font-family": ap.fontFamily, "font-size": `${ap.fontSize}px`, "line-height": String(ap.lineHeight) };
        if (ap.letterSpacing > 0) expect["letter-spacing"] = `${ap.letterSpacing}em`;
        if (ap.wordSpacing > 0) expect["word-spacing"] = `${ap.wordSpacing}em`;
        if (ap.textColor) expect.color = ap.textColor;
        const checks: Check[] = [{ type: "styles_applied", refs: samples, expect }, { type: "text_not_clipped", clipBaseline: before }];
        if (ap.textColor) checks.push({ type: "min_contrast", refs: samples, min: 4.5 });
        const what = `${ap.fontSize}px, line-height ${ap.lineHeight}, letter-spacing ${ap.letterSpacing}em, word-spacing ${ap.wordSpacing}em${ap.maxLineLength ? `, lines ≤ ${ap.maxLineLength} characters` : ""}${ap.colors !== "keep" ? `, colors ${ap.colors}` : ""}`;
        const summary = `readability (${a.preset ?? "plain"}) on ${styledBlocks} text blocks in ${d.scope}: ${what}${leftUnchanged ? `; ${leftUnchanged} left unchanged (bigger text would be cut off there)` : ""}`;
        const res = await this.autoVerify(name, d.stepId, summary, checks, {
          scope: d.scope, styledBlocks, leftUnchanged, applied: ap, textBlockRefs: samples,
          note: "Styles are set on the text blocks inside the scope, not on the scope element itself (its own computed style is unchanged). Already verified; to re-check styles, use textBlockRefs.",
        });
        if (res.ok && leftUnchanged) res.warnings = [`${leftUnchanged} text block(s) in narrow widgets were left unchanged because bigger text would be cut off there.`];
        return res;
      }

      case "add_labels": {
        let items: { ref: string; text: string }[];
        let checks: AssertionT[];
        if ("calcId" in a) {
          const c = this.state.calcs.get(a.calcId);
          if (!c) return err("unknown_calc", "Unknown calcId");
          items = c.result.rows.map((r) => ({ ref: r.ref, text: r.label ?? `Unit price: not comparable (${r.reason})`.slice(0, 120) }));
          checks = [{ type: "labels_present", calcId: a.calcId }];
        } else {
          items = a.items.map((i: { ref: string; text: string }) => ({ ref: i.ref, text: i.text }));
          checks = [];
        }
        const baseline = await this.snapshotFps(items.map((i) => i.ref));
        const r = await this.rt<{ stepId: string }>("add_labels", { items, txId: tx, nearPrice: "calcId" in a });
        if (!r.ok) return r;
        return this.autoVerify(name, r.data.stepId, `added ${items.length} label(s)`, checks);
      }

      case "reorder_group": {
        let ordered: string[];
        if ("calcId" in a) {
          const c = this.state.calcs.get(a.calcId);
          if (!c) return err("unknown_calc", "Unknown calcId");
          const ds = this.state.datasets.get(c.datasetId)!;
          if (ds.groupRef !== a.groupRef) return err("invalid_args", "calcId belongs to a different group");
          const ranked = a.direction === "desc" ? [...c.result.rankedRefs].reverse() : c.result.rankedRefs;
          const rest = ds.records.map((r) => r.ref).filter((ref) => !ranked.includes(ref));
          ordered = [...ranked, ...rest];
        } else {
          const ds = this.state.datasets.get(a.datasetId);
          if (!ds) return err("unknown_dataset", "Unknown datasetId");
          if (ds.groupRef !== a.groupRef) return err("invalid_args", "datasetId belongs to a different group");
          if (!hasField(ds, a.sortBy)) return err("invalid_args", `unknown field ${a.sortBy}`);
          const unread = unreadField(ds.records, a.sortBy);
          if (unread) return err("field_unread", unread);
          ordered = sortRecords(ds.records, a.sortBy, a.direction, a.numeric).map((r) => r.ref);
        }
        const r = await this.rt<{ stepId: string }>("reorder_group", { groupRef: a.groupRef, orderedRefs: ordered, txId: tx });
        if (!r.ok) return r;
        const checks: AssertionT[] = [];
        if ("calcId" in a && a.direction !== "desc") checks.push({ type: "sorted_by_unit_price", groupRef: a.groupRef, calcId: a.calcId });
        return this.autoVerify(name, r.data.stepId, `reordered ${ordered.length} items`, checks, { order: ordered }, { groupRef: a.groupRef, expectedOrder: ordered });
      }

      case "filter_group": {
        let visible: string[];
        if ("datasetId" in a) {
          const ds = this.state.datasets.get(a.datasetId);
          if (!ds) return err("unknown_dataset", "Unknown datasetId");
          if (ds.groupRef !== a.groupRef) return err("invalid_args", "datasetId belongs to a different group");
          if (!hasField(ds, a.where.field)) return err("invalid_args", `unknown field ${a.where.field}`);
          visible = ds.records.filter((r) => matchesWhere(r.values[a.where.field] ?? null, a.where)).map((r) => r.ref);
          const unknown = ds.records.filter((r) => r.values[a.where.field] == null).length;
          if (visible.length === 0) return err("empty_filter", `No items match; nothing hidden. (${unknown} item(s) have unknown ${a.where.field})`);
        } else visible = a.visibleRefs;
        const r = await this.rt<{ stepId: string; shown: number; hidden: number; total: number }>("filter_group", { groupRef: a.groupRef, visibleRefs: visible, txId: tx });
        if (!r.ok) return r;
        const checks: AssertionT[] = visible.slice(0, 50).map((ref) => ({ type: "visible", ref }) as AssertionT);
        return this.autoVerify(name, r.data.stepId, `filtered group: ${r.data.shown} shown, ${r.data.hidden} hidden of ${r.data.total}`, checks, r.data);
      }

      case "render_table": {
        const ds = this.state.datasets.get(a.datasetId);
        if (!ds) return err("unknown_dataset", "Unknown datasetId");
        for (const c of a.columns) if (!hasField(ds, c.field) && c.field !== "unit_price") return err("invalid_args", `unknown field ${c.field}`);
        if (a.sortBy && !hasField(ds, a.sortBy.field)) return err("invalid_args", `unknown field ${a.sortBy.field}`);
        if (a.where && !hasField(ds, a.where.field)) return err("invalid_args", `unknown field ${a.where.field}`);
        const emptyCol = a.columns.find((c: { field: string }) => c.field !== "unit_price" && ds.records.length > 0 && ds.records.every((r) => r.values[c.field] == null));
        if (emptyCol) return err("column_unread", `Column "${emptyCol.field}" is unknown for every row. Re-run extract_records with a hint that matches the page's label for it (e.g. the word next to the value), or leave the column out and tell the user it is not shown.`);
        if (a.sortBy) {
          const unread = unreadField(ds.records, a.sortBy.field);
          if (unread) return err("field_unread", unread);
        }
        let recs = ds.records.slice();
        if (a.where) recs = recs.filter((r) => matchesWhere(r.values[a.where.field] ?? null, a.where));
        const calc = a.calcId ? this.state.calcs.get(a.calcId) : undefined;
        if (a.calcId && !calc) return err("unknown_calc", "Unknown calcId");
        if (calc) {
          const rank = new Map(calc.result.rankedRefs.map((ref, i) => [ref, i]));
          recs.sort((x, y) => (rank.get(x.ref) ?? 1e9) - (rank.get(y.ref) ?? 1e9) || x.index - y.index);
        } else if (a.sortBy) recs = sortRecords(recs, a.sortBy.field, a.sortBy.direction, a.sortBy.numeric);
        const linkField = ds.fields.find((f) => f.kind === "link")?.name ?? "_link";
        const columns = a.columns.map((c: { field: string; label: string }) => ({ key: c.field, label: c.label }));
        // Carry each item's link: on the title column, else the code column, else the first column.
        const kindOf = (k: string) => ds.fields.find((f) => f.name === k)?.kind;
        const linkCol = (columns.find((c: { key: string }) => kindOf(c.key) === "title") ?? columns.find((c: { key: string }) => kindOf(c.key) === "code") ?? columns.find((c: { key: string }) => kindOf(c.key) !== "link" && c.key !== "unit_price"))?.key;
        if (calc && !columns.some((c: { key: string }) => c.key === "unit_price")) columns.push({ key: "unit_price", label: `Unit price (per ${calc.result.target})` });
        const rows = recs.map((r) => {
          const row: Record<string, { text: string; href?: string } | null> = {};
          for (const c of columns) {
            if (c.key === "unit_price") {
              const cr = calc?.result.rows.find((x) => x.ref === r.ref);
              row[c.key] = { text: cr?.label?.replace(/^Unit price: /, "") ?? `not comparable${cr?.reason ? ` (${cr.reason})` : ""}` };
              continue;
            }
            const v = r.values[c.key];
            const isLinkCol = c.key === linkCol;
            const href = isLinkCol ? r.values[linkField] : kindOf(c.key) === "link" || c.key === "_link" ? v : null;
            row[c.key] = v == null ? null : href && /^https?:\/\//.test(href) ? { text: isLinkCol ? v : "link", href } : { text: v };
          }
          return row;
        });
        const r = await this.rt<{ stepId: string; tableRef: string }>("render_table", {
          anchorRef: a.anchorRef, position: a.position, caption: a.caption, columns, rows, txId: tx,
          note: `Built by the webpage agent from ${recs.length} of ${ds.records.length} items on this page${a.where ? " (filtered)" : ""}. Unknown = not shown on the page. Original content is unchanged.`,
        });
        if (!r.ok) return r;
        let hideStep: string | null = null;
        if (a.hideOriginal) {
          const parentRef = await this.groupParentRef(ds.groupRef);
          if (parentRef) {
            const h = await this.rt<{ stepId: string }>("hide_elements", { refs: [parentRef], txId: tx });
            if (h.ok) hideStep = h.data.stepId;
          }
        }
        const v = await this.autoVerify(name, r.data.stepId, `rendered table with ${rows.length} rows`, [{ type: "table_rows", tableRef: r.data.tableRef, expected: rows.length }], { tableRef: r.data.tableRef, rows: rows.length, originalHidden: !!hideStep }, undefined, { rows, columns: columns.map((c: { key: string }) => c.key) });
        if (hideStep) {
          if (v.ok) this.state.steps.push({ stepId: hideStep, tool: "hide_elements", summary: "hid original list (table replaces it)", verified: true });
          else await this.rt("undo_steps", { stepIds: [hideStep] });
        }
        return v;
      }

      case "convert_units":
        return this.convertUnits(a);

      case "replace_text": {
        const r = await this.rt<{ stepId: string; replaced: number; truncatedAtMax: boolean; samples: unknown[] }>("replace_text", { ...a, txId: tx });
        if (!r.ok) return r;
        const checks: AssertionT[] = [];
        if (a.replace.trim() && !a.regex) checks.push({ type: "text_count", ref: a.ref, text: a.replace.slice(0, 200), caseSensitive: true, expected: -1 });
        return this.autoVerify(name, r.data.stepId, `replaced ${r.data.replaced} occurrence(s)`, checks, { replaced: r.data.replaced, truncatedAtMax: r.data.truncatedAtMax, samples: r.data.samples });
      }

      case "block_ads": {
        const r = await this.rt<{ stepId: string; popupsBlocked: number; adSlotsHidden: number; watching: boolean; stillVisible: number; blocked: unknown[] }>("block_ads", { watch: a.watch, txId: tx });
        if (!r.ok) return r;
        // stop ad/popup scripts from loading at all for the rest of this browser session
        enableNetworkAdBlock(this.page.context());
        return this.autoVerify(name, r.data.stepId, `blocked ${r.data.popupsBlocked} popup(s)/overlay(s), hid ${r.data.adSlotsHidden} ad slot(s)${r.data.watching ? ", watching for new popups" : ""}`, [{ type: "protected_visible" }], { popupsBlocked: r.data.popupsBlocked, adSlotsHidden: r.data.adSlotsHidden, stillVisible: r.data.stillVisible, blocked: r.data.blocked });
      }

      case "convert_recipe_units": {
        const results = convertRecipeLines(a.lines, a.to, a.scale ?? 1);
        const applied: { from: string; to: string; why: string }[] = [];
        const skipped: { line: string; why: string }[] = [];
        for (const c of results) {
          if (c.converted === null) {
            skipped.push({ line: c.original.slice(0, 80), why: c.reason });
            continue;
          }
          const r = await this.rt<{ stepId: string; replaced: number }>("replace_text", { find: c.original, replace: c.converted, ref: a.ref, maxReplacements: 1, txId: tx });
          if (!r.ok || r.data.replaced === 0) {
            skipped.push({ line: c.original.slice(0, 80), why: r.ok ? "line not found on page (copy it exactly)" : r.error.message });
            continue;
          }
          applied.push({ from: c.original, to: c.converted, why: c.reason });
        }
        if (applied.length === 0) return err("nothing_converted", `No lines changed. ${skipped.slice(0, 5).map((s) => `"${s.line}": ${s.why}`).join("; ")}`.slice(0, 600));
        return { ok: true, data: { converted: applied.length, skipped: skipped.length, applied: applied.slice(0, 40), skippedLines: skipped.slice(0, 20) } };
      }
      case "translate_page":
        return this.translatePage(a);

      case "set_text":
      case "set_html": {
        const r = await this.rt<{ stepId: string; childRefs?: string[] }>(name, { ...a, txId: tx });
        if (!r.ok) return r;
        const checks: AssertionT[] = name === "set_text" && a.text.trim() ? [{ type: "text_count", ref: a.ref, text: a.text.slice(0, 200), caseSensitive: true, expected: -1 }] : [];
        return this.autoVerify(name, r.data.stepId, name === "set_text" ? "replaced element text" : "replaced element HTML", checks, r.data.childRefs ? { childRefs: r.data.childRefs } : undefined);
      }

      case "insert_html": {
        const r = await this.rt<{ stepId: string; insertedRefs: string[] }>("insert_html", { ...a, txId: tx });
        if (!r.ok) return r;
        return this.autoVerify(name, r.data.stepId, `inserted ${r.data.insertedRefs.length} element(s)`, [], { insertedRefs: r.data.insertedRefs });
      }

      case "add_summary": {
        const heading = cleanHeading(a.heading);
        const parsed = parseSummaryText(a.text);
        const items = parsed.slice(0, SUMMARY_MAX_ITEMS);
        if (!items.length) return err("invalid_args", "text has no content");
        const pre = await this.rt<any[]>("observe", { queries: [{ type: "page" }] });
        const mainFp: string | null = pre.ok ? pre.data[0]?.mainFp ?? null : null;
        const r = await this.rt<{ stepId: string; summaryRef: string; placement: { label: string; container: string; before: string | null }; rejected: { placement: string; reason: string }[]; layoutBefore: LayoutMetrics }>("add_summary", { heading, items, anchorRef: a.anchorRef, txId: tx });
        if (!r.ok) return r;
        const d = r.data;
        const res = await this.autoVerify(
          name,
          d.stepId,
          `added a ${items.length}-item summary (${d.placement.label})`,
          [
            { type: "summary_block", ref: d.summaryRef, heading, items },
            { type: "main_text_unchanged", mainFp },
            { type: "protected_visible" },
            { type: "layout_guard", ref: d.summaryRef, before: d.layoutBefore },
          ],
          { summaryRef: d.summaryRef, placement: d.placement, rejectedPlacements: d.rejected },
        );
        const warnings: string[] = [];
        if (parsed.length > items.length) warnings.push(`only the first ${SUMMARY_MAX_ITEMS} lines were used`);
        if (a.anchorRef && d.placement.label !== "before the given anchor") warnings.push(`anchorRef was not used: ${d.rejected[0]?.reason ?? "rejected"}`);
        if (warnings.length) res.warnings = warnings;
        return res;
      }

      case "remove_elements": {
        const r = await this.rt<{ stepId: string; removed: number }>("remove_elements", { ...a, txId: tx });
        if (!r.ok) return r;
        return this.autoVerify(name, r.data.stepId, `removed ${r.data.removed} element(s)`, a.refs.slice(0, 50).map((ref: string) => ({ type: "removed", ref }) as AssertionT));
      }

      case "set_attributes": {
        const r = await this.rt<{ stepId: string }>(name, { ...a, txId: tx });
        if (!r.ok) return r;
        return this.autoVerify(name, r.data.stepId, `set ${Object.keys(a.attributes).length} attribute(s)`, [], r.data);
      }

      case "add_css": {
        const before = await this.clipSnapshot();
        this.state.clipBaseline ??= before;
        const r = await this.rt<{ stepId: string }>(name, { ...a, txId: tx });
        if (!r.ok) return r;
        return this.autoVerify(name, r.data.stepId, "added stylesheet", [{ type: "text_not_clipped", clipBaseline: before }], r.data);
      }

      case "reduce_motion": {
        const r = await this.rt<{ stepId: string; scope: string; stopped: Record<string, number>; pendingImages: number; overCap: number; cannotStop: unknown; watching: string }>("reduce_motion", { ref: a.ref, txId: tx });
        if (!r.ok) return r;
        await this.page.waitForTimeout(300); // let still frames paint and finished animations settle
        const results = await this.runAssertions([{ type: "motion_stopped", ref: a.ref }], name);
        const passed = results.length > 0 && results.every((x) => x.pass);
        const s = r.data.stopped;
        const summary =
          `reduced motion (${r.data.scope}): ${s.animationsPaused} animation(s) frozen, ${s.animationsFinished} finished, ${s.videosPaused} video(s) paused, ` +
          `${s.imagesFrozen} animated image(s) shown as still frames${s.svgsPaused ? `, ${s.svgsPaused} SVG(s) paused` : ""}${s.marqueesStopped ? `, ${s.marqueesStopped} marquee(s) stopped` : ""}`;
        // Never roll back on a failed check: restarting the motion would hurt the user who asked to stop it.
        // The step is recorded as unverified instead, so the run cannot report full success.
        this.state.steps.push({ stepId: r.data.stepId, tool: name, summary, verified: passed });
        const failed = results.filter((x) => !x.pass);
        return {
          ok: true,
          data: {
            stepId: r.data.stepId,
            summary,
            stopped: s,
            pendingImages: r.data.pendingImages,
            overCap: r.data.overCap,
            cannotStop: r.data.cannotStop,
            watching: r.data.watching,
            verified: results.map((x) => `${x.assertion}: ${x.pass ? "pass" : "FAIL"}`),
            stillMoving: passed ? null : Object.fromEntries(failed.map((f) => [f.assertion, f.actual])),
            note: passed
              ? "Motion stopped: DOM motion counts are zero and consecutive screenshots are identical."
              : "Some motion remains (stillMoving). The changes were kept, not rolled back. hide_elements on a moving iframe/canvas/background element stops it (reversible, but that content is then not shown: say so). Otherwise tell the user exactly what still moves.",
          },
          warnings: passed ? undefined : ["motion not fully stopped; changes kept"],
        };
      }

      case "set_page_background": {
        const r = await this.rt<{ stepId: string; layers: number }>(name, { ...a, txId: tx });
        if (!r.ok) return r;
        return this.autoVerify(name, r.data.stepId, `set background on ${r.data.layers} layer(s)`, [], r.data);
      }

      case "read_text":
        return this.rt(name, a);

      case "run_script": {
        const page = this.page;
        const src = `(async () => { ${a.code}\n})()`;
        let value: unknown;
        try {
          // On timeout the script is terminated in the page, so an endless loop cannot freeze later calls.
          value = await evaluateWithTimeout(page, `(async () => { try { const __v = await ${src}; return JSON.stringify(__v === undefined ? null : __v); } catch (e) { return JSON.stringify({ __error: String(e && e.stack || e).slice(0, 800) }); } })()`);
        } catch (e) {
          return err("script_error", String((e as Error).message).split("\n")[0]!.slice(0, 500));
        }
        const text = typeof value === "string" ? value : "null";
        if (text.startsWith('{"__error"')) return err("script_error", (JSON.parse(text) as { __error: string }).__error);
        this.state.unjournaled.push({ tool: name, summary: "ran script" });
        return { ok: true, data: { result: text.length > 20_000 ? text.slice(0, 20_000) + "…(truncated)" : JSON.parse(text) }, warnings: ["script effects are not undoable"] };
      }

      case "click":
      case "type_text": {
        const t = await this.rt<{ selector: string; token: string; tag: string; text: string }>("tag_target", { ref: a.ref });
        if (!t.ok) return t;
        const page = this.page;
        const before = page.url();
        const loc = page.locator(t.data.selector).first();
        try {
          if (name === "click") await loc.click({ timeout: 8_000 });
          else {
            if (a.clear !== false) await loc.fill(a.text, { timeout: 8_000 });
            else await loc.pressSequentially(a.text, { timeout: 15_000 });
            if (a.pressEnter) await loc.press("Enter", { timeout: 5_000 });
          }
        } catch (e) {
          await this.rt("clear_target", { token: t.data.token });
          return err("action_failed", String((e as Error).message).split("\n")[0]!.slice(0, 300));
        }
        const nav = await this.settle(before);
        if (!nav) await this.rt("clear_target", { token: t.data.token });
        const what = name === "click" ? `clicked ${t.data.tag} "${t.data.text.slice(0, 40)}"` : `typed into ${t.data.tag}`;
        this.state.unjournaled.push({ tool: name, summary: what });
        return { ok: true, data: { summary: what, navigated: nav, url: nav ? this.safeUrl() : undefined, note: nav ? "page changed: refs are stale, call inspect_page" : undefined } };
      }

      case "press_key": {
        const before = this.page.url();
        try {
          await this.page.keyboard.press(a.key);
        } catch (e) {
          return err("action_failed", String((e as Error).message).split("\n")[0]!.slice(0, 300));
        }
        const nav = await this.settle(before);
        this.state.unjournaled.push({ tool: name, summary: `pressed ${a.key}` });
        return { ok: true, data: { summary: `pressed ${a.key}`, navigated: nav } };
      }

      case "scroll": {
        if (a.ref) {
          const t = await this.rt<{ selector: string; token: string }>("tag_target", { ref: a.ref });
          if (!t.ok) return t;
          await this.page.locator(t.data.selector).first().scrollIntoViewIfNeeded({ timeout: 5_000 }).catch(() => {});
          await this.rt("clear_target", { token: t.data.token });
        } else await evaluateWithTimeout(this.page, `window.scrollTo({ left: 0, top: ${Number(a.y) || 0}, behavior: "instant" })`);
        await this.page.waitForTimeout(300);
        return { ok: true, data: { summary: "scrolled", scrollY: await evaluateWithTimeout(this.page, "Math.round(window.scrollY)") } };
      }

      case "navigate":
      case "go_back":
      case "go_forward":
      case "reload": {
        const page = this.page;
        const before = page.url();
        try {
          if (name === "navigate") {
            const chk = checkUrlSyntax(normalizeUrlInput(a.url));
            if (!chk.ok) return err("url_rejected", chk.reason);
            await page.goto(chk.url.href, { waitUntil: "domcontentloaded", timeout: 25_000 });
          } else if (name === "go_back") await page.goBack({ waitUntil: "domcontentloaded", timeout: 20_000 });
          else if (name === "go_forward") await page.goForward({ waitUntil: "domcontentloaded", timeout: 20_000 });
          else await page.reload({ waitUntil: "domcontentloaded", timeout: 25_000 });
        } catch (e) {
          return err("navigation_failed", String((e as Error).message).split("\n")[0]!.slice(0, 300));
        }
        await settlePage(page);
        const nav = name === "reload" || page.url() !== before;
        if (nav) this.markNavigated();
        this.state.unjournaled.push({ tool: name, summary: `${name} → ${this.safeUrl()}` });
        return { ok: true, data: { summary: `${name}: ${this.safeUrl()}`, title: await page.title().catch(() => ""), navigated: nav, note: "refs are stale; call inspect_page" } };
      }

      case "wait":
        await this.page.waitForTimeout(a.ms);
        return { ok: true, data: { waited: a.ms } };

      case "verify": {
        const results = await this.runAssertions(a.assertions, "verify");
        return { ok: true, data: { allPassed: results.every((r) => r.pass), results } };
      }

      case "undo_last_step": {
        const last = this.state.steps.pop();
        if (!last) return err("nothing_to_undo", "No change in this run to undo");
        const r = await this.rt<{ ok: boolean; conflicts: string[] }[]>("undo_steps", { stepIds: [last.stepId] });
        if (!r.ok) return r;
        return { ok: r.data[0]?.ok ?? false, data: { undone: last.summary, conflicts: r.data[0]?.conflicts ?? [] } };
      }
      default:
        return err("unknown_tool", name);
    }
  }

  /**
   * translate_page: collect visible text segments (fixed runtime code), translate them in bounded batches with the
   * run's model, keep the original for any segment whose translation changes a number or is implausibly long,
   * write the rest as journaled text patches, then verify the DOM independently. Failed verification rolls back.
   */
  private async translatePage(a: { targetLanguage: string; ref?: string; sourceLanguage?: string }): Promise<ToolResult> {
    const translator = this.opts.translator;
    if (!translator) return err("no_translator", "translate_page needs the model translator, which is not available in this run (mock planner or test). Nothing was changed.");
    const L = { ...DEFAULT_TRANSLATE_LIMITS, ...this.opts.translateLimits };
    type Seg = { id: string; text: string; fixed?: boolean };
    const c = await this.rt<{ collectionId: string; scope: string; segments: Seg[]; nodes: number; chars: number; skipped: Record<string, number>; truncated: Record<string, unknown>; unsupported: Record<string, number> }>(
      "collect_text_segments",
      { ref: a.ref, maxSegments: L.maxSegments, maxChars: L.maxSegmentChars, maxTotalChars: L.maxTotalChars, to: a.targetLanguage.toLowerCase() },
    );
    if (!c.ok) return c;
    const col = c.data;
    const toTranslate = col.segments.filter((s) => !s.fixed);
    const collected = { scope: col.scope, textNodes: col.nodes, segments: toTranslate.length, chars: col.chars, excluded: col.skipped, truncated: col.truncated, unsupported: col.unsupported };
    if (!toTranslate.length) {
      const done = col.skipped.alreadyTranslated ? ` ${col.skipped.alreadyTranslated} text nodes are already translated into ${a.targetLanguage}.` : "";
      return { ok: false, error: { code: "nothing_to_translate", message: `No untranslated visible text with letters in ${a.ref ? "that element" : "the page"}.${done}` }, data: collected };
    }

    // Stop translating early enough to apply, verify and let the model finish inside the run's own timeout.
    const RESERVE_MS = 10_000;
    const budget = Math.min(L.timeBudgetMs, (this.opts.deadline ?? Infinity) - Date.now() - RESERVE_MS);
    if (budget < 5_000) return err("no_time", "Not enough time left in this run to translate; nothing was changed. Ask again in a new run.");
    const signal = this.opts.signal ?? new AbortController().signal;
    const tr = await translateSegments(translator, toTranslate, {
      targetLanguage: a.targetLanguage, sourceLanguage: a.sourceLanguage, signal: AbortSignal.any([signal, AbortSignal.timeout(budget)]), limits: { ...L, timeBudgetMs: budget },
    });
    this.state.subUsage.inputTokens += tr.usage.inputTokens;
    this.state.subUsage.outputTokens += tr.usage.outputTokens;
    if (signal.aborted) return err("aborted", "The run was cancelled or timed out during translation; nothing was changed.");
    const stoppedEarly = tr.errors.some((e) => /time limit|time budget/.test(e));
    const batches = { total: tr.batches, failed: tr.failedBatches, retried: tr.retried, errors: tr.errors };

    // Safety gate per segment: a translation may never change a number (digit-run multiset) or balloon in size.
    const skipped = { numbersChanged: 0, tooLong: 0, empty: 0, batchFailed: tr.failedSegments, changedOnPage: 0 };
    const key = { numbers_changed: "numbersChanged", too_long: "tooLong", empty: "empty" } as const;
    const accepted = new Map<string, string>();
    const rejected: { before: string; after: string; why: string }[] = [];
    const same: string[] = [];
    for (const s of toTranslate) {
      const raw = tr.translations.get(s.id);
      if (raw === undefined) continue;
      const t = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/[ \t\n\r\f]+/g, " ").trim();
      const problem = checkTranslation(s.text, t);
      if (problem) {
        skipped[key[problem]]++;
        if (rejected.length < 5) rejected.push({ before: s.text.slice(0, 80), after: t.slice(0, 80), why: problem });
      } else if (t === s.text) same.push(s.id);
      else accepted.set(s.id, t);
    }
    const unchanged = same.length;
    if (!accepted.size && unchanged === toTranslate.length)
      return { ok: true, data: { summary: `nothing to change: all ${unchanged} text segments already read as ${a.targetLanguage} (names, brands)`, unchanged, collected } };
    if (!accepted.size) return { ok: false, error: { code: "nothing_translated", message: `No segment was translated (batch failures: ${batches.failed}${batches.errors.length ? ` — ${batches.errors.join("; ")}` : ""}).` }, data: { ...collected, skipped, unchanged, batches } };

    const lang = languageCode(a.targetLanguage);
    const ap = await this.rt<{ stepId: string; written: number[]; changedOnPage: number[]; lang: string | null; langOn: string }>("apply_text_segments", {
      collectionId: col.collectionId, items: [...accepted].map(([id, text]) => ({ id, text })), same, lang, to: a.targetLanguage.toLowerCase(), txId: this.state.txId,
    });
    if (!ap.ok) return ap;
    const written = new Set(ap.data.written);
    const nodeOf = (id: string) => Number(id.split(".")[0]);
    const translated = [...accepted.keys()].filter((id) => written.has(nodeOf(id))).length;
    skipped.changedOnPage = accepted.size - translated;
    if (!written.size) {
      await this.rt("undo_steps", { stepIds: [ap.data.stepId] });
      return err("page_changed", "The page replaced its text while it was being translated; nothing was changed. Try again.");
    }

    // Independent check: every written text node now holds exactly its planned text; link targets are unchanged.
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    const o = await this.rt<any[]>("observe", { queries: [{ type: "segments", collectionId: col.collectionId }] });
    const ob = o.ok ? o.data[0] : null;
    const results: VerificationRecord[] = [];
    const check = (assertion: string, pass: boolean, expected: unknown, actual: unknown) => results.push({ tool: "translate_page", assertion, pass, expected, actual });
    if (!ob?.ok) check("translations_applied", false, "segments readable", ob?.error ?? (o.ok ? "error" : o.error.code));
    else {
      const parts = new Map<number, Seg[]>();
      for (const s of col.segments) {
        const n = nodeOf(s.id);
        if (!parts.has(n)) parts.set(n, []);
        parts.get(n)!.push(s);
      }
      let mismatched = 0, detached = 0;
      let example: { want: string; got: string } | null = null;
      for (const n of written) {
        const want = norm(parts.get(n)!.map((p) => accepted.get(p.id) ?? p.text).join(" "));
        const now = ob.values[n] as string | null;
        if (now === null) detached++;
        else if (norm(now) !== want) {
          mismatched++;
          example ??= { want: want.slice(0, 80), got: norm(now).slice(0, 80) };
        }
      }
      check(`translations_applied(${written.size} text nodes)`, mismatched === 0 && detached < written.size, "each text node holds its planned translation", mismatched ? `${mismatched} differ, e.g. ${JSON.stringify(example)}` : `all match${detached ? ` (${detached} since replaced by the page)` : ""}`);
      check("links_unchanged", ob.links.changed === 0, `${ob.links.checked} link targets unchanged`, `${ob.links.changed} changed`);
      if (ap.data.lang) check(`lang(${ap.data.langOn})`, ob.lang === ap.data.lang, ap.data.lang, ob.lang);
    }
    this.state.verifications.push(...results);

    const why = [
      [skipped.numbersChanged, "would change a number"], [skipped.tooLong, "too long"], [skipped.empty, "empty"],
      [skipped.batchFailed, `in ${batches.failed} failed batch(es)`], [skipped.changedOnPage, "changed by the page"],
    ].filter(([n]) => n).map(([n, w]) => `${n} ${w}`);
    const notCollected = Number(col.truncated.textNodesNotCollected) || 0;
    const summary =
      `translated ${translated} of ${toTranslate.length} text segments into ${a.targetLanguage}` +
      (why.length ? `; kept original: ${why.join(", ")}` : "") +
      (notCollected ? `; ${notCollected} more text nodes over the per-call limit` : "") +
      (stoppedEarly ? "; stopped at the time limit" : "") +
      (notCollected || stoppedEarly ? " — call translate_page again to translate the rest (already translated text is skipped)" : "");
    const samples = [...accepted].filter(([id]) => written.has(nodeOf(id))).slice(0, 3).map(([id, t]) => ({ before: toTranslate.find((s) => s.id === id)!.text.slice(0, 80), after: t.slice(0, 80) }));
    return this.settleStep("translate_page", ap.data.stepId, summary, results, {
      targetLanguage: a.targetLanguage, lang: ap.data.lang, translated, unchanged, skipped, collected, batches, samples, rejected,
      notTranslated: "attributes (alt, title, placeholder), hidden or collapsed content, form fields, code, iframes and shadow DOM",
    });
  }

  private record(name: ToolName, args: any, data: any) {
    const P = this.state.profile;
    if (name === "inspect_page" && data) {
      P.title = typeof data.title === "string" ? data.title.slice(0, 120) : null;
      P.url = typeof data.url === "string" ? data.url : null;
      P.hasMainContent = !!data.mainContent;
      P.landmarks = data.landmarks?.length ?? null;
      P.distractionCandidates = data.distractionCandidates?.length ?? null;
    }
    if (name === "find_repeated_groups" && data?.groups) {
      P.groups = data.groups.slice(0, 5).map((g: any) => ({ signature: String(g.itemSignature).slice(0, 60), itemCount: g.itemCount, coverage: g.coverage }));
    }
    if (name === "extract_records" && data?.missingByField) {
      P.extractedFields = (args.fields as { name: string; kind: string }[]).map((f) => ({ name: f.name, kind: f.kind, missing: data.missingByField[f.name] ?? 0, total: data.recordCount }));
    }
    // ref-free argument shapes for recipe generalization
    const keep: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args ?? {})) {
      if (/ref|Refs|Id$|items|reason|caption/i.test(k)) continue;
      if (name === "add_summary" && k === "text") continue; // page-specific wording, not a reusable intent
      keep[k] = v;
    }
    if (name !== "verify") this.state.usedSteps.push({ tool: name, args: keep });
  }

  /** Accept the current main-content text as the reference for later protected_visible checks. */
  private async rebaseline() {
    const o = await this.rt<any[]>("observe", { queries: [{ type: "page" }] });
    this.state.baseline = { mainFp: o.ok ? o.data[0]?.mainFp ?? null : null };
  }

  private safeUrl(): string {
    const u = this.page.url();
    return u.length > 300 ? u.slice(0, 300) + "…" : u;
  }

  /** The old document's journal is gone after navigation; steps can no longer be checked or undone. */
  private markNavigated() {
    this.state.navigated = true;
    this.state.steps = [];
    this.state.baseline = null;
    this.state.clipBaseline = null;
  }

  /** Clipped text blocks in the scope (default main content). `known` refs are not counted as new. */
  private async clipSnapshot(scopeRef?: string | null, known?: string[]): Promise<(ClipSnapshot & { newCount: number; newClipped: { ref: string; tag: string; text: string; hiddenPx: number; by: string }[] }) | null> {
    const q = (ref?: string | null) => this.rt<any[]>("observe", { queries: [{ type: "text_clipping", ...(ref ? { ref } : {}), known: known ?? [] }] });
    let o = await q(scopeRef);
    if (scopeRef && !(o.ok && o.data[0]?.ok)) o = await q(null); // scope element gone: fall back to main content
    const ob = o.ok ? o.data[0] : null;
    if (!ob?.ok) return null;
    return { scopeRef: ob.scopeRef ?? null, refs: ob.clippedRefs ?? [], sampled: ob.sampled ?? 0, docOverflowX: ob.docOverflowX ?? 0, newCount: ob.newCount ?? 0, newClipped: ob.newClipped ?? [] };
  }

  /** Let running CSS transitions finish (max 0.8 s) so layout checks see the final state, not the first frame. */
  private async settleTransitions(): Promise<void> {
    await this.page
      .evaluate(
        `(async () => { try { const t = document.getAnimations().filter((x) => typeof CSSTransition !== "undefined" && x instanceof CSSTransition && x.playState === "running"); if (!t.length) return 0; await Promise.race([Promise.all(t.map((x) => x.finished.catch(() => null))), new Promise((r) => setTimeout(r, 800))]); return t.length; } catch (e) { return -1; } })()`,
      )
      .catch(() => {});
  }

  /** After a user-like action: wait briefly for navigation or re-render. Returns true if the URL changed. */
  private async settle(before: string): Promise<boolean> {
    await this.page.waitForTimeout(400);
    await this.page.waitForLoadState("domcontentloaded", { timeout: 8_000 }).catch(() => {});
    const nav = this.page.url() !== before;
    if (nav) {
      await settlePage(this.page);
      this.markNavigated();
    }
    return nav;
  }

  /** Four screenshots ~0.5 s apart (like a person watching for 2 s); distinct = number of different frames. */
  private async screenFrames(clip: { x: number; y: number; width: number; height: number } | null) {
    const shots: Buffer[] = [];
    for (let i = 0; i < 4; i++) {
      if (i) await this.page.waitForTimeout(500);
      shots.push(await this.page.screenshot({ ...(clip ? { clip } : {}), timeout: 8_000 }));
    }
    const hashes = shots.map((b) => createHash("sha256").update(b).digest("hex"));
    const j = hashes.findIndex((h) => h !== hashes[0]);
    return { distinct: new Set(hashes).size, shots: shots.length, pair: j > 0 ? ([shots[0]!, shots[j]!] as const) : null };
  }

  /** Where two screenshots differ (pixel diff in the page by fixed code), named by the element drawn there. */
  private async movingRegions(pair: readonly [Buffer, Buffer], clip: { x: number; y: number; width: number; height: number } | null) {
    const cssWidth = clip?.width ?? (this.page.viewportSize()?.width || 0);
    let boxes: { x: number; y: number; width: number; height: number }[] = [];
    try {
      const args = [pair[0].toString("base64"), pair[1].toString("base64"), cssWidth].map((x) => JSON.stringify(x)).join(", ");
      boxes = (await this.page.evaluate(`(${DIFF_REGIONS_JS})(${args})`)) as typeof boxes;
    } catch {
      return [];
    }
    const ox = clip?.x ?? 0;
    const oy = clip?.y ?? 0;
    const at = boxes.map((r) => ({ type: "at_point", x: ox + r.x + r.width / 2, y: oy + r.y + r.height / 2 }));
    const o = at.length ? await this.rt<any[]>("observe", { queries: at }) : null;
    return boxes.map((r, i) => {
      const el = o?.ok ? o.data[i] : null;
      return { x: ox + r.x, y: oy + r.y, width: r.width, height: r.height, element: el?.ok ? { ref: el.ref, tag: el.tag, desc: el.desc, text: el.text, frozenImageFrame: el.frozenImageFrame } : null };
    });
  }

  /** convert_units: code finds, parses and converts every value; labels go next to the originals, then an independent re-read verifies them. */
  private async convertUnits(a: { ref?: string; targetCurrency?: string; sourceCurrency?: string; system?: "imperial" | "metric"; kinds?: Kind[] }): Promise<ToolResult> {
    const target = a.targetCurrency?.toUpperCase();
    const source = a.sourceCurrency?.toUpperCase();
    const supported = supportedCurrencies();
    for (const [k, c] of [["targetCurrency", target], ["sourceCurrency", source]] as const) {
      if (c && !supported.includes(c)) return err("unsupported_currency", `${k} ${c} is not in the bundled ECB reference rates (${FX_SNAPSHOT.date}). Supported: ${supported.join(", ")}`);
    }
    const measures: Kind[] = ["length", "mass", "volume", "temperature"];
    const kinds: Kind[] = a.kinds ?? [...(target ? (["currency"] as Kind[]) : []), ...(a.system ? measures : [])];
    if (!kinds.length) return err("invalid_args", "Pass targetCurrency (ISO code, e.g. USD) and/or system (imperial or metric).");
    if (kinds.includes("currency") && !target) return err("invalid_args", "kinds includes currency: pass targetCurrency (ISO code, e.g. USD).");
    if (kinds.some((k) => k !== "currency") && !a.system) return err("invalid_args", "kinds includes measurements: pass system (imperial or metric).");

    const scan = await this.rt<ValueScan>("find_unit_values", { ref: a.ref, limit: 300 });
    if (!scan.ok) return scan;
    const opts: PlanOptions = { kinds, targetCurrency: target, sourceCurrency: source, system: a.system, page: scan.data.page };
    const plan = planConversions(scan.data.candidates, opts);
    const skipped = summarizeSkipped(plan.skipped);
    if (plan.ambiguity && kinds.includes("currency") && plan.converted.currency === 0) {
      return {
        ok: false,
        error: { code: "ambiguous_currency", message: `Nothing changed. ${plan.ambiguity.reason}. If the page or the user states the currency, call convert_units again with sourceCurrency (ISO code${plan.ambiguity.candidates.length ? `, one of ${plan.ambiguity.candidates.join(", ")}` : ""}); otherwise ask the user.` },
        data: { skipped },
      };
    }
    if (!plan.items.length) {
      return { ok: false, error: { code: "nothing_to_convert", message: `Nothing to convert: ${scan.data.total} element(s) with values scanned, none convertible for kinds ${kinds.join(", ")}.` }, data: { skipped } };
    }
    const baseline = new Map(scan.data.candidates.map((c) => [c.ref, c.fp]));
    const ins = await this.rt<{ stepId: string; inserted: number }>("insert_conversions", { items: plan.items.map((i) => ({ ref: i.ref, text: i.label, title: i.title })), txId: this.state.txId });
    if (!ins.ok) return ins;
    const stepId = ins.data.stepId;

    // Independent check: re-read every original value from the live DOM, re-parse and recompute it,
    // and compare with the label actually on the page; original value text must be unchanged.
    const results: VerificationRecord[] = [];
    const push = (assertion: string, pass: boolean, expected: unknown, actual: unknown) => results.push({ tool: "convert_units", assertion, pass, expected, actual });
    const re = await this.rt<ValueScan>("find_unit_values", { ref: a.ref, refs: plan.items.map((i) => i.ref), limit: 300 });
    if (!re.ok) push("conversion_labels", false, "page readable", re.error.code);
    else {
      const byRef = new Map(re.data.candidates.map((c) => [c.ref, c]));
      const fresh = new Map(planConversions(re.data.candidates.map((c) => ({ ...c, converted: false })), { ...opts, page: re.data.page }).items.map((i) => [i.ref, i.label]));
      const bad: string[] = [];
      let changed = 0;
      for (const it of plan.items) {
        const c = byRef.get(it.ref);
        const mine = c?.labels.filter((l) => l.stepId === stepId) ?? [];
        const want = fresh.get(it.ref);
        if (!c) bad.push(`${it.ref}: value no longer on the page`);
        else if (want !== it.label) bad.push(`${it.ref}: recomputed ${JSON.stringify(want ?? null)}, planned ${JSON.stringify(it.label)}`);
        else if (mine.length !== 1 || mine[0]!.text !== want || !mine[0]!.placed) bad.push(`${it.ref}: label on page ${JSON.stringify(mine.map((m) => m.text))}${mine.length === 1 && !mine[0]!.placed ? " (moved)" : ""}`);
        if (!c || c.fp !== baseline.get(it.ref)) changed++;
      }
      push(`conversion_labels(${plan.items.length})`, bad.length === 0, `${plan.items.length} labels equal to values recomputed from the live DOM`, bad.length ? `${bad.length} wrong: ${bad.slice(0, 3).join("; ")}` : "all match");
      push("source_unchanged(converted values)", changed === 0, "original value text unchanged", `${changed} changed`);
    }
    this.state.verifications.push(...results);
    const failed = results.filter((r) => !r.pass);
    if (failed.length) {
      const u = await this.rt<{ ok: boolean }[]>("undo_steps", { stepIds: [stepId] });
      const rolledBack = u.ok && u.data.every((x) => x.ok);
      return { ok: false, error: { code: "verification_failed", message: `Change rolled back${rolledBack ? "" : " (with conflicts)"}: ` + failed.map((f) => `${f.assertion}: ${JSON.stringify(f.actual)}`).join("; ").slice(0, 600) }, data: { results } };
    }
    const total = Object.values(plan.converted).reduce((x, y) => x + y, 0);
    const byKind = Object.fromEntries(Object.entries(plan.converted).filter(([, n]) => n > 0));
    const summary = `converted ${total} value(s) (${Object.entries(byKind).map(([k, n]) => `${k} ${n}`).join(", ")}) with ${plan.items.length} label(s); skipped ${skipped.total}`;
    this.state.steps.push({ stepId, tool: "convert_units", summary, verified: true });
    return {
      ok: true,
      data: {
        stepId,
        summary,
        converted: { total, byKind },
        skipped,
        examples: plan.items.slice(0, 8).map((i) => i.parts.map((p) => `${p.source} → ${p.target}`).join("; ")),
        rates: plan.rates.length ? { source: plan.snapshot.source, url: plan.snapshot.sourceUrl, date: plan.snapshot.date, used: plan.rates.map((r) => `1 ${r.from} = ${r.rate.toPrecision(6)} ${r.to}`) } : undefined,
        truncated: scan.data.truncated ? "page too large: values beyond the scan limits (300 value elements) were not converted" : undefined,
        verified: results.map((r) => `${r.assertion}: pass`),
      },
    };
  }

  private async groupParentRef(groupRef: string): Promise<string | null> {
    const g = await this.rt<{ groups: { groupRef: string; parentRef: string }[] }>("find_repeated_groups", { limit: 10 });
    if (!g.ok) return null;
    return g.data.groups.find((x) => x.groupRef === groupRef)?.parentRef ?? null;
  }

  /** Run assertions; on any failure undo the step and return an error the model can repair from. */
  /** Fingerprints of the given refs right now; unreadable refs are omitted (the check then falls back to the original). */
  private async snapshotFps(refs: string[]): Promise<Record<string, string | null>> {
    const o = await this.rt<any[]>("observe", { queries: refs.map((ref) => ({ type: "element", ref })) });
    const out: Record<string, string | null> = {};
    refs.forEach((ref, i) => {
      const x = o.ok ? o.data[i] : null;
      if (x?.ok && typeof x.fpNow === "string") out[ref] = x.fpNow;
    });
    return out;
  }

  private async autoVerify(tool: ToolName, stepId: string, summary: string, checks: Check[], extra?: unknown, order?: { groupRef: string; expectedOrder: string[] }, table?: { rows: Record<string, { text: string; href?: string } | null>[]; columns: string[] }): Promise<ToolResult> {
    const results = await this.runAssertions(checks, tool, order, table);
    return this.settleStep(tool, stepId, summary, results, extra);
  }

  /** Commit a step whose checks all passed; otherwise undo it and return an error the model can repair from. */
  private async settleStep(tool: ToolName, stepId: string, summary: string, results: VerificationRecord[], extra?: unknown): Promise<ToolResult> {
    const failed = results.filter((r) => !r.pass);
    if (failed.length) {
      const u = await this.rt<{ ok: boolean; conflicts: string[] }[]>("undo_steps", { stepIds: [stepId] });
      const rolledBack = u.ok && u.data.every((x) => x.ok);
      const clipped = failed.some((f) => f.assertion === "text_not_clipped");
      const detail = failed.map((f) => `${f.assertion} expected ${JSON.stringify(f.expected)} got ${typeof f.actual === "string" ? f.actual : JSON.stringify(f.actual)}`).join("; ").slice(0, clipped ? 450 : 600);
      return { ok: false, error: { code: "verification_failed", message: `Change rolled back${rolledBack ? "" : " (with conflicts)"}: ${detail}${clipped ? " " + CLIP_HINT : ""}` }, data: { results } };
    }
    this.state.steps.push({ stepId, tool, summary, verified: true });
    return { ok: true, data: { stepId, summary, verified: results.map((r) => `${r.assertion}: pass`), ...(extra && typeof extra === "object" ? extra : {}) } };
  }

  async runAssertions(checks: Check[], tool: string, order?: { groupRef: string; expectedOrder: string[] }, table?: { rows: Record<string, { text: string; href?: string } | null>[]; columns: string[] }) {
    const out: VerificationRecord[] = [];
    const push = (assertion: string, pass: boolean, expected: unknown, actual: unknown) => out.push({ tool, assertion, pass, expected, actual });
    for (const c of checks) {
      switch (c.type) {
        case "hidden":
        case "visible": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "element", ref: c.ref }] });
          const ob = o.ok ? o.data[0] : null;
          push(`${c.type}(${c.ref})`, !!ob?.ok && ob.visible === (c.type === "visible"), c.type, ob?.ok ? (ob.visible ? "visible" : "hidden") : ob?.error ?? "error");
          break;
        }
        case "style": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "element", ref: c.ref, styles: [c.property, "font-size"] }] });
          const actual = o.ok && o.data[0]?.ok ? String(o.data[0].style[c.property]) : null;
          const fs = o.ok && o.data[0]?.ok ? parseFloat(String(o.data[0].style["font-size"])) : NaN;
          push(`style(${c.ref}).${c.property}`, styleMatches(c.property, c.equals, actual, Number.isFinite(fs) ? fs : null), c.equals, actual);
          break;
        }
        case "text_count": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "count", ref: c.ref, needle: c.text, regex: c.regex, caseSensitive: c.caseSensitive }] });
          const ob = o.ok ? o.data[0] : null;
          const n = ob?.ok ? (ob.count as number) : null;
          // expected -1 = "at least once" (used by automatic checks after an edit)
          const pass = n !== null && (c.expected === -1 ? n >= 1 : n === c.expected);
          push(`text_count(${JSON.stringify(c.text.slice(0, 40))})`, pass, c.expected === -1 ? ">= 1" : c.expected, n ?? ob?.error ?? "error");
          break;
        }
        case "removed": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "element", ref: c.ref }] });
          const ob = o.ok ? o.data[0] : null;
          const gone = !!ob && !ob.ok && ob.error === "stale_ref";
          push(`removed(${c.ref})`, gone, "not in document", gone ? "not in document" : ob?.ok ? "still present" : ob?.error ?? "error");
          break;
        }
        case "labels_present": {
          const calc = this.state.calcs.get(c.calcId);
          if (!calc) {
            push("labels_present", false, "known calcId", "unknown");
            break;
          }
          const o = await this.rt<any[]>("observe", { queries: calc.result.rows.map((r) => ({ type: "element", ref: r.ref })) });
          let ok = o.ok;
          const bad: string[] = [];
          if (o.ok)
            calc.result.rows.forEach((r, i) => {
              const ob = o.data[i];
              const want = r.label ?? `Unit price: not comparable (${r.reason})`.slice(0, 120);
              if (!ob?.ok || !ob.labels.includes(want)) {
                ok = false;
                bad.push(r.ref);
              }
            });
          push("labels_present", ok, `${calc.result.rows.length} exact computed labels`, bad.length ? `missing/mismatched on ${bad.join(",")}` : "all present");
          break;
        }
        case "sorted_by_unit_price": {
          // Independent check: re-read price & quantity text from the live DOM in current order and recompute.
          const calc = this.state.calcs.get(c.calcId);
          const ds = calc ? this.state.datasets.get(calc.datasetId) : undefined;
          if (!calc || !ds) {
            push("sorted_by_unit_price", false, "known calcId", "unknown");
            break;
          }
          const fields = ds.fields.filter((f) => f.name === calc.priceField || f.name === calc.quantityField);
          const o = await this.rt<any[]>("observe", { queries: [{ type: "group", groupRef: c.groupRef, fields }] });
          const ob = o.ok ? o.data[0] : null;
          if (!ob?.ok) {
            push("sorted_by_unit_price", false, "group readable", ob?.error ?? "error");
            break;
          }
          const recomputed = calculateUnitPrices(
            (ob.order as string[]).map((ref, i) => ({ ref, price: ob.fields[i][calc.priceField], quantity: ob.fields[i][calc.quantityField] })),
            calc.result.target,
          );
          const seq = recomputed.rows.map((r) => (r.rankable ? r.unitPrice! : null));
          const firstUnrankable = seq.findIndex((v) => v === null);
          const rankedPart = (firstUnrankable === -1 ? seq : seq.slice(0, firstUnrankable)) as number[];
          const nonDecreasing = rankedPart.every((v, i) => i === 0 || v >= rankedPart[i - 1]! - 1e-12);
          const noRankedAfterUnranked = firstUnrankable === -1 || seq.slice(firstUnrankable).every((v) => v === null);
          push("sorted_by_unit_price", nonDecreasing && noRankedAfterUnranked && rankedPart.length === calc.result.rankedRefs.length, "ranked items ascending, unrankable last", rankedPart.map((v) => Number(v.toFixed(4))));
          break;
        }
        case "source_unchanged": {
          const queries = c.groupRef ? [{ type: "group", groupRef: c.groupRef }] : (c.refs ?? []).map((ref) => ({ type: "element", ref }));
          const o = await this.rt<any[]>("observe", { queries });
          if (!o.ok) {
            push("source_unchanged", false, "readable", o.error.code);
            break;
          }
          if (c.groupRef) {
            const ob = o.data[0];
            const linksSame = ob?.ok && JSON.stringify(ob.linksNow) === JSON.stringify(ob.linksOriginal);
            push("source_unchanged(group text+links)", !!ob?.ok && ob.fpChanged === 0 && linksSame, "0 items changed, links identical", ob?.ok ? `${ob.fpChanged} changed, links ${linksSame ? "identical" : "differ"}` : ob?.error);
          } else {
            // Internal checks may carry a pre-step baseline (not settable by the model: the
            // zod schema strips unknown keys). Compare against it so earlier verified runs
            // and the site's own dynamic updates don't fail a step that can't change text.
            const baseline = (c as { baseline?: Record<string, string | null> }).baseline;
            const refs = c.refs ?? [];
            const changed = o.data.filter((x: any, i: number) => {
              if (!x.ok) return true;
              const ref = refs[i];
              const want = baseline && ref !== undefined && ref in baseline ? baseline[ref] : x.fpOriginal;
              return x.fpNow !== want;
            }).length;
            push("source_unchanged(elements)", changed === 0, "original text and links unchanged", `${changed} changed`);
          }
          break;
        }
        case "table_rows": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "table", ref: c.tableRef }] });
          const ob = o.ok ? o.data[0] : null;
          let pass = !!ob?.ok && ob.visible && ob.rows.length === c.expected;
          let actual: unknown = ob?.ok ? `${ob.rows.length} rows${ob.visible ? "" : " (not visible)"}` : ob?.error;
          if (pass && table) {
            // cell-level comparison with the server-side dataset
            for (let i = 0; i < table.rows.length && pass; i++) {
              table.columns.forEach((col, j) => {
                const want = table.rows[i]![col];
                const got = ob.rows[i][j];
                if ((want ? want.text : "unknown") !== got.text || (want?.href ?? null) !== (got.href ?? null)) {
                  pass = false;
                  actual = `row ${i} col ${col} mismatch`;
                }
              });
            }
          }
          push("table_rows", pass, c.expected, actual);
          break;
        }
        case "protected_visible": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "page" }] });
          const ob = o.ok ? o.data[0] : null;
          const mainOk = ob?.ok && ob.mainVisible !== false;
          // The baseline is the main text at the start of the run, re-read after every successful
          // TEXT_CHANGING_TOOLS call, so intended edits pass and unintended text changes still fail.
          const mainSame = !this.state.baseline?.mainFp || !ob?.mainFp || ob.mainFp === this.state.baseline.mainFp;
          push("protected_visible(main content visible)", !!mainOk && !!mainSame, "main visible & text unchanged except by intended edits", ob?.ok ? { mainVisible: ob.mainVisible, mainTextUnchanged: mainSame } : ob?.error);
          break;
        }
        case "summary_block": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "summary", ref: c.ref }] });
          const ob = o.ok ? o.data[0] : null;
          const got = ob?.ok ? (ob.items as SummaryItem[]) : [];
          const sameItems = got.length === c.items.length && got.every((x, i) => x.kind === c.items[i]!.kind && x.text === c.items[i]!.text);
          const pass = !!ob?.ok && ob.visible === true && ob.kind === "summary" && ob.heading === c.heading && sameItems && !!ob.note;
          push("summary_block(visible, exact text)", pass, `visible "${c.heading}" block with ${c.items.length} item(s) exactly as requested`, ob?.ok ? { visible: ob.visible, heading: ob.heading, items: got.length, textMatches: sameItems, note: !!ob.note } : ob?.error ?? "error");
          break;
        }
        case "main_text_unchanged": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "page" }] });
          const ob = o.ok ? o.data[0] : null;
          const pass = !!ob?.ok && (ob.mainFp ?? null) === c.mainFp;
          push("main_text_unchanged(source text)", pass, c.mainFp ? "same main-content fingerprint as before the step" : "no main content detected", ob?.ok ? (pass ? "unchanged" : "changed") : ob?.error ?? "error");
          break;
        }
        case "layout_guard": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "layout", ref: c.ref }] });
          const ob = o.ok ? o.data[0] : null;
          const problems = ob?.ok && ob.metrics ? layoutProblems(c.before, ob.metrics as LayoutMetrics) : ["could not measure layout"];
          push("layout_guard(title, main and neighbours not squeezed)", problems.length === 0, "no element narrowed below 80% or wrapped, no sideways scroll", problems.length ? problems.join("; ") : "ok");
          break;
        }
        case "motion_stopped": {
          const o = await this.rt<any[]>("observe", { queries: [{ type: "motion", ref: c.ref }] });
          const ob = o.ok ? o.data[0] : null;
          if (!ob?.ok) {
            push("motion_stopped(dom)", false, "readable", ob?.error ?? (o.ok ? "error" : o.error.code));
            break;
          }
          const dom = { runningAnimations: ob.runningAnimations, playingVideos: ob.playingVideos, unfrozenAnimatedImages: ob.unfrozenAnimatedImages, unpausedSvgs: ob.unpausedSvgs };
          const domPass = Object.values(dom).every((n) => n === 0);
          const samples = [...(ob.runningSamples ?? []), ...(ob.unfrozenSamples ?? [])].slice(0, 6);
          push(`motion_stopped(dom${c.ref ? " " + c.ref : ""})`, domPass, "0 running animations, 0 playing videos, 0 unfrozen animated images, 0 running SVG animations", domPass ? dom : { ...dom, samples });
          let visualPass = true;
          if (!(c.ref && !ob.clip)) {
            // (an element outside the viewport has no screenshot evidence either way: no visual assertion is recorded)
            const vis = await this.screenFrames(ob.clip ?? null);
            visualPass = vis.distinct === 1;
            const regions = !visualPass && vis.pair ? await this.movingRegions(vis.pair, ob.clip ?? null) : [];
            push(
              "viewport_static",
              visualPass,
              "1 distinct frame in 4 screenshots ~0.5 s apart",
              visualPass ? { distinctFrames: 1 } : { distinctFrames: vis.distinct, movingRegions: regions, notStoppableOnPage: ob.cannotStop },
            );
          }
          // an explicit verify that passes upgrades earlier reduce_motion steps (e.g. after the agent hid a moving iframe)
          if (tool === "verify" && domPass && visualPass && !c.ref) for (const s of this.state.steps) if (s.tool === "reduce_motion") s.verified = true;
          break;
        }
        case "text_not_clipped": {
          // Internal checks carry the pre-step snapshot; a model-requested check compares with the run's start.
          const internal = "clipBaseline" in c;
          const base = internal ? c.clipBaseline : this.state.clipBaseline;
          if (!internal && !base) {
            this.state.clipBaseline = await this.clipSnapshot();
            push("text_not_clipped", true, "no text newly cut off", "no layout change in this run yet");
            break;
          }
          await this.settleTransitions();
          const now = await this.clipSnapshot(base?.scopeRef, base?.refs ?? []);
          if (!now) {
            push("text_not_clipped", false, "no text newly cut off", "could not measure the page");
            break;
          }
          const pre = now.refs.length - now.newCount;
          const actual = now.newCount === 0
            ? `0 newly clipped (${now.sampled} text blocks checked${pre ? `; ${pre} were already clipped before` : ""})`
            : `${now.newCount} text block(s) newly cut off, e.g. ${now.newClipped.slice(0, 3).map((x) => `${x.tag} "${x.text.slice(0, 40)}" (${x.hiddenPx}px hidden by ${x.by})`).join(", ")}${now.docOverflowX > (base?.docOverflowX ?? 0) ? `; page now scrolls sideways by ${now.docOverflowX}px` : ""}`;
          push("text_not_clipped", now.newCount === 0, "no text newly cut off", actual);
          break;
        }
        case "styles_applied": {
          const props = Object.keys(c.expect);
          const o = c.refs.length ? await this.rt<any[]>("observe", { queries: c.refs.map((ref) => ({ type: "element", ref, styles: [...props, "font-size"] })) }) : null;
          const bad: string[] = [];
          c.refs.forEach((ref, i) => {
            const ob = o?.ok ? o.data[i] : null;
            if (!ob?.ok) return void bad.push(`${ref}: ${ob?.error ?? "unreadable"}`);
            const fs = parseFloat(String(ob.style["font-size"]));
            for (const p of props) if (!styleMatches(p, c.expect[p]!, String(ob.style[p]), Number.isFinite(fs) ? fs : null)) bad.push(`${ref} ${p}: ${ob.style[p]}`);
          });
          push(`styles_applied(${c.refs.length} text blocks)`, c.refs.length > 0 && bad.length === 0, c.expect, c.refs.length === 0 ? "no styled text block to check" : bad.length ? bad.slice(0, 4).join("; ") : "all match");
          break;
        }
        case "min_contrast": {
          const o = c.refs.length ? await this.rt<any[]>("observe", { queries: c.refs.map((ref) => ({ type: "element", ref })) }) : null;
          const vals = o?.ok ? o.data.filter((x: any) => x?.ok).map((x: any) => Number(x.contrast)) : [];
          const min = vals.length ? Math.min(...vals) : null;
          push(`contrast(${c.refs.length} text blocks)`, min !== null && min >= c.min, `>= ${c.min}`, min);
          break;
        }
      }
    }
    if (order) {
      const o = await this.rt<any[]>("observe", { queries: [{ type: "group", groupRef: order.groupRef }] });
      const ob = o.ok ? o.data[0] : null;
      out.push({ tool, assertion: "group_order_matches", pass: !!ob?.ok && JSON.stringify(ob.order) === JSON.stringify(order.expectedOrder), expected: order.expectedOrder.length + " items in requested order", actual: ob?.ok ? (JSON.stringify(ob.order) === JSON.stringify(order.expectedOrder) ? "match" : "mismatch") : ob?.error });
    }
    this.state.verifications.push(...out);
    return out;
  }
}

export function isMutating(name: string) {
  return MUTATING.has(name as ToolName);
}

export function isUnjournaled(name: string) {
  return UNJOURNALED.has(name as ToolName);
}
