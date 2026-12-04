// Pure helpers for add_summary, shared by the server (executor) and the in-page runtime bundle.
// No DOM access here: the runtime measures, these functions decide.

export interface SummaryItem { kind: "p" | "li"; text: string }
export const SUMMARY_MAX_ITEMS = 30;

/**
 * Plain text -> paragraphs and bullets. One item per non-empty line; lines starting with "- ", "* " or "• "
 * become bullets. Markdown bold markers are dropped (the text is rendered with textContent, never as HTML).
 */
export function parseSummaryText(text: string): SummaryItem[] {
  const out: SummaryItem[] = [];
  for (const raw of String(text).replace(/\r\n?/g, "\n").split("\n")) {
    let line = raw.replace(/[\u0000-\u0008\u000B-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064]/g, "").trim();
    let kind: SummaryItem["kind"] = "p";
    const bullet = line.match(/^[-*•]\s+/);
    if (bullet) {
      kind = "li";
      line = line.slice(bullet[0].length);
    }
    line = line.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/\s+/g, " ").trim();
    if (line) out.push({ kind, text: line });
  }
  return out;
}

export function cleanHeading(heading: string | undefined): string {
  const h = String(heading ?? "").replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064]/g, "").replace(/\s+/g, " ").trim();
  return h.slice(0, 60) || "Summary";
}

export interface LayoutBox { w: number; h: number; lines: number }
export interface LayoutMetrics {
  /** First visible page h1. */
  h1: LayoutBox | null;
  /** Main content region (mainContent() in the runtime). */
  main: LayoutBox | null;
  /** The element the summary is (or would be) inserted into. */
  parent: LayoutBox | null;
  /** Widths of the parent's visible, non-generated element children (document order, max 30). */
  siblings: number[];
  /** The summary block itself (after insertion only). */
  block: LayoutBox | null;
  scrollW: number;
  clientW: number;
}

const SHRINK = 0.8;

/** What the insertion broke, comparing measurements taken before and after it. Empty = layout intact. */
export function layoutProblems(before: LayoutMetrics, after: LayoutMetrics): string[] {
  const p: string[] = [];
  const shrank = (b: LayoutBox | null, a: LayoutBox | null) => !!b && b.w > 0 && (!a || a.w < SHRINK * b.w);
  if (before.h1) {
    if (!after.h1) p.push("page title no longer visible");
    else {
      if (after.h1.w < SHRINK * before.h1.w) p.push(`page title squeezed from ${before.h1.w}px to ${after.h1.w}px wide`);
      if (after.h1.lines >= before.h1.lines + 2) p.push(`page title now wraps to ${after.h1.lines} lines (was ${before.h1.lines})`);
    }
  }
  if (shrank(before.main, after.main)) p.push(`main content narrowed from ${before.main!.w}px to ${after.main?.w ?? 0}px`);
  if (shrank(before.parent, after.parent)) p.push(`container narrowed from ${before.parent!.w}px to ${after.parent?.w ?? 0}px`);
  if (before.siblings.length === after.siblings.length) {
    const i = before.siblings.findIndex((b, k) => b > 40 && after.siblings[k]! < SHRINK * b);
    if (i >= 0) p.push(`a neighbouring element shrank from ${before.siblings[i]}px to ${after.siblings[i]}px`);
  }
  if (after.scrollW > Math.max(before.scrollW, after.clientW) + 4) p.push(`page now scrolls sideways (${after.scrollW}px > ${after.clientW}px)`);
  if (!after.block || after.block.w <= 0 || after.block.h <= 0) p.push("summary not visible");
  else if (after.parent && after.parent.w > 0) {
    const minW = Math.min(after.parent.w, Math.max(0.4 * after.parent.w, 200));
    if (after.block.w < minW - 1) p.push(`summary too narrow (${after.block.w}px in a ${after.parent.w}px container)`);
  }
  return p;
}
