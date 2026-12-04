// Readability requests must not clip or break the page. Reproduces a real failure (2026-12-04, theguardian.com):
// set_styles narrowed and centred <main> inside a fixed-width grid, the run ended "verified" because only computed
// styles were checked, and the article text was cut off at the right edge.
// dev/news-grid.html mimics that layout: an overflow-x:hidden wrapper around a grid with fixed column widths.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Page } from "playwright-core";
import { LocalAdapter } from "@/lib/browser/local";
import { ToolExecutor, newRunState } from "@/lib/tools/executor";
import { callRuntime } from "@/lib/runtime/bridge";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "c".repeat(24);

describe("readability tool and clipped-text guard (dev/news-grid.html)", () => {
  const adapter = new LocalAdapter();
  let handle = "";
  beforeAll(async () => {
    handle = (await adapter.open(`${FIXTURE_ORIGIN}/dev/news-grid.html`)).handle;
  });
  afterAll(() => adapter.close(handle));

  const run = <T>(fn: (ex: ToolExecutor, page: Page) => Promise<T>) =>
    adapter.withPage(handle, (page) => fn(new ToolExecutor(page, KEY, newRunState("tx_r" + Math.random().toString(36).slice(2, 8))), page));
  const html = (page: Page) => page.evaluate("document.documentElement.outerHTML") as Promise<string>;
  const layout = (page: Page) =>
    page.evaluate(`(() => Object.fromEntries(["main", ".shell", ".grid", ".content", ".rail"].map((s) => { const b = document.querySelector(s).getBoundingClientRect(); return [s, [Math.round(b.x), Math.round(b.width)]]; }).concat([["scrollWidth", document.documentElement.scrollWidth]])))()`);
  type Computed = { fontFamily: string; fontSize: string; lineHeight: string; letterSpacing: string; wordSpacing: string; textAlign: string; color: string };
  const styleOf = (page: Page, sel: string) =>
    page.evaluate(`(() => { const cs = getComputedStyle(document.querySelector(${JSON.stringify(sel)})); return { fontFamily: cs.fontFamily, fontSize: cs.fontSize, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, wordSpacing: cs.wordSpacing, textAlign: cs.textAlign, color: cs.color }; })()`) as Promise<Computed>;
  const mainRef = async (ex: ToolExecutor) => ((await ex.execute("find_elements", { query: "", role: "main" })) as any).data.matches[0].ref as string;

  it("measures clipping: the pre-existing ticker is clipped, screen-reader-only text is ignored", () =>
    run(async (_ex, page) => {
      const o = await callRuntime<any[]>(page, KEY, "observe", { queries: [{ type: "text_clipping" }] });
      expect(o.ok).toBe(true);
      const d = o.ok ? o.data[0] : null;
      expect(d.ok).toBe(true);
      expect(d.sampled).toBeGreaterThan(15);
      expect(d.clippedCount).toBe(1);
      expect(d.newClipped[0].text).toMatch(/^Live: results/);
      expect(d.newClipped[0].by).toMatch(/ticker|content/);
      expect(d.docOverflowX).toBe(0);
    }));

  it("readability (dyslexia) restyles text blocks only, keeps the layout, is verified and undoes exactly", () =>
    run(async (ex, page) => {
      const html0 = await html(page);
      const layout0 = await layout(page);
      const tags0 = await styleOf(page, ".tags li");
      const r: any = await ex.execute("readability", { preset: "dyslexia" });
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      expect(r.data.verified).toEqual(["styles_applied(4 text blocks): pass", "text_not_clipped: pass", "contrast(4 text blocks): pass"]);
      // the result points the model at the restyled text blocks (the scope element itself keeps its style)
      expect(r.data.textBlockRefs).toHaveLength(4);
      const check: any = await ex.execute("verify", { assertions: [{ type: "style", ref: r.data.textBlockRefs[0], property: "font-family", equals: r.data.applied.fontFamily }] });
      expect(check.data.allPassed).toBe(true);
      const p = await styleOf(page, "#article-body > p:nth-of-type(3)");
      expect(p.fontSize).toBe("20px");
      expect(p.fontFamily).toMatch(/^"?Verdana/);
      expect(parseFloat(p.lineHeight)).toBeCloseTo(34, 1);
      expect(p.letterSpacing).toBe("1px");
      expect(parseFloat(p.wordSpacing)).toBeCloseTo(3.2, 1);
      expect(p.textAlign).toBe("start");
      expect(p.color).toBe("rgb(31, 31, 31)");
      // headings scale with the body text (17px -> 20px), page chrome in <aside> is untouched
      expect(parseFloat((await styleOf(page, "h1")).fontSize)).toBeGreaterThan(32);
      expect((await styleOf(page, ".rail li")).fontSize).toBe("14px");
      // layout containers keep their position and width
      expect(await layout(page)).toEqual(layout0);
      // the tag strip (overflow hidden, nowrap) cannot fit bigger text: left unchanged and reported
      expect(r.data.leftUnchanged).toBeGreaterThanOrEqual(6);
      expect(await styleOf(page, ".tags li")).toEqual(tags0);
      expect(r.warnings?.[0]).toMatch(/left unchanged/);
      // the independent check the model can request agrees; the pre-existing ticker clip is not counted
      const v: any = await ex.execute("verify", { assertions: [{ type: "text_not_clipped" }] });
      expect(v.data.allPassed).toBe(true);
      expect(v.data.results[0].actual).toMatch(/0 newly clipped.*1 were already clipped/);
      const u: any = await ex.execute("undo_last_step", { reason: "test" });
      expect(u.ok).toBe(true);
      expect(await html(page)).toBe(html0);
    }));

  it("explicit arguments override the preset (dark colors, 22px) and stay readable", () =>
    run(async (ex, page) => {
      const html0 = await html(page);
      const r: any = await ex.execute("readability", { preset: "plain", fontSize: 22, colors: "dark" });
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      const ticker = await styleOf(page, ".ticker p");
      expect(ticker.color).toBe("rgb(242, 242, 242)");
      const c = await callRuntime<any[]>(page, KEY, "observe", { queries: [{ type: "element", ref: ((await ex.execute("find_elements", { query: "Live: results" })) as any).data.matches[0].ref }] });
      expect(c.ok && c.data[0].contrast).toBeGreaterThan(7);
      await ex.execute("undo_last_step", { reason: "test" });
      expect(await html(page)).toBe(html0);
    }));

  it("set_styles that narrows and centres <main> (the Guardian mistake) is rolled back", () =>
    run(async (ex, page) => {
      const html0 = await html(page);
      const r: any = await ex.execute("set_styles", { refs: [await mainRef(ex)], styles: { "max-width": "760px", "margin-left": "auto", "margin-right": "auto", "font-size": "20px", "letter-spacing": "0.04em" } });
      expect(r.ok).toBe(false);
      expect(r.error.code).toBe("verification_failed");
      expect(r.error.message).toMatch(/text_not_clipped .*\d+ text block\(s\) newly cut off/);
      expect(r.error.message).toMatch(/hidden by div\.shell/);
      expect(r.error.message).toMatch(/call readability/);
      expect(await html(page)).toBe(html0);
    }));

  it("add_css that narrows <main> is rolled back too", () =>
    run(async (ex, page) => {
      const html0 = await html(page);
      const r: any = await ex.execute("add_css", { css: "main { max-width: 700px; margin: 0 auto; }" });
      expect(r.ok).toBe(false);
      expect(r.error.message).toMatch(/newly cut off/);
      expect(await html(page)).toBe(html0);
    }));

  it("a harmless set_styles still passes", () =>
    run(async (ex, page) => {
      const html0 = await html(page);
      const f: any = await ex.execute("find_elements", { query: "The first round was held" });
      const r: any = await ex.execute("set_styles", { refs: [f.data.matches[0].ref], styles: { "font-size": "19px", "line-height": "1.7", color: "#222222" } });
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      expect(r.data.verified).toContain("text_not_clipped: pass");
      await ex.execute("undo_last_step", { reason: "test" });
      expect(await html(page)).toBe(html0);
    }));

  it("validates readability arguments", () =>
    run(async (ex) => {
      const bad: any = await ex.execute("readability", { preset: "dyslexia", fontFamily: "Arial; } body { display:none" });
      expect(bad.ok).toBe(false);
      expect(bad.error.code).toBe("invalid_args");
      const big: any = await ex.execute("readability", { fontSize: 400 });
      expect(big.ok).toBe(false);
    }));
});
