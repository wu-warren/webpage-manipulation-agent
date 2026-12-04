import { describe, it, expect } from "vitest";
import { parseSummaryText, cleanHeading, layoutProblems, type LayoutMetrics } from "@/lib/tools/summary";
import { TEXT_CHANGING_TOOLS } from "@/lib/tools/executor";
import { TOOL_SCHEMAS, MUTATING, UNJOURNALED } from "@/lib/tools/schemas";

describe("parseSummaryText", () => {
  it("splits paragraphs and '- ' bullets, drops blank lines and markdown bold", () => {
    expect(parseSummaryText("First line.\n\n- one\n*  two\r\n• three\nLast **bold** line.  ")).toEqual([
      { kind: "p", text: "First line." },
      { kind: "li", text: "one" },
      { kind: "li", text: "two" },
      { kind: "li", text: "three" },
      { kind: "p", text: "Last bold line." },
    ]);
  });
  it("keeps a hyphen that is not a bullet marker and strips control characters", () => {
    expect(parseSummaryText("-5 degrees\nzero\u200Bwidth\u0007")).toEqual([
      { kind: "p", text: "-5 degrees" },
      { kind: "p", text: "zerowidth" },
    ]);
    expect(parseSummaryText(" \n - \n")).toEqual([{ kind: "p", text: "-" }]);
  });
  it("cleans headings", () => {
    expect(cleanHeading(undefined)).toBe("Summary");
    expect(cleanHeading("  Key \n points ")).toBe("Key points");
  });
});

describe("add_summary schema", () => {
  it("accepts plain text, rejects HTML-sized or unknown args, and is a journaled mutation", () => {
    expect(TOOL_SCHEMAS.add_summary.safeParse({ text: "A summary." }).success).toBe(true);
    expect(TOOL_SCHEMAS.add_summary.safeParse({ text: "x".repeat(1501) }).success).toBe(false);
    expect(TOOL_SCHEMAS.add_summary.safeParse({ text: "A", html: "<b>x</b>" }).success).toBe(false);
    expect(TOOL_SCHEMAS.add_summary.safeParse({ text: "A", anchorRef: "body" }).success).toBe(false);
    expect(MUTATING.has("add_summary")).toBe(true);
    expect(UNJOURNALED.has("add_summary")).toBe(false);
  });
});

const box = (w: number, h = 30, lines = 1) => ({ w, h, lines });
const base: LayoutMetrics = { h1: box(600, 36, 1), main: box(900, 3000), parent: box(750, 800), siblings: [750, 240, 750], block: null, scrollW: 1280, clientW: 1280 };

describe("layoutProblems", () => {
  it("passes an insertion that leaves everything in place", () => {
    expect(layoutProblems(base, { ...base, block: box(750, 120, 5) })).toEqual([]);
  });
  it("flags a squeezed or wrapping title, narrowed containers, neighbours and sideways scroll", () => {
    const squeezed = layoutProblems(base, { ...base, h1: box(20, 140, 4), block: box(700, 400) });
    expect(squeezed.join(" ")).toMatch(/title squeezed from 600px to 20px/);
    expect(squeezed.join(" ")).toMatch(/wraps to 4 lines/);
    expect(layoutProblems(base, { ...base, main: box(500), block: box(500) })[0]).toMatch(/main content narrowed/);
    expect(layoutProblems(base, { ...base, siblings: [750, 100, 750], block: box(750) })[0]).toMatch(/neighbouring element shrank from 240px to 100px/);
    expect(layoutProblems(base, { ...base, scrollW: 1600, block: box(750) })[0]).toMatch(/scrolls sideways/);
  });
  it("requires the block itself to be visible and not a sliver", () => {
    expect(layoutProblems(base, base)).toEqual(["summary not visible"]);
    expect(layoutProblems(base, { ...base, block: box(120, 900) })[0]).toMatch(/summary too narrow/);
  });
});

describe("TEXT_CHANGING_TOOLS (protected_visible baseline)", () => {
  it("covers tools that change text on purpose, not tools that only hide or restyle", () => {
    for (const t of ["replace_text", "set_text", "set_html", "insert_html", "remove_elements", "add_summary", "reorder_group", "filter_group", "add_labels", "render_table", "compare_unit_prices"]) expect(TEXT_CHANGING_TOOLS.has(t)).toBe(true);
    for (const t of ["hide_elements", "set_styles", "add_css", "verify", "inspect_page", "read_text"]) expect(TEXT_CHANGING_TOOLS.has(t)).toBe(false);
  });
});
