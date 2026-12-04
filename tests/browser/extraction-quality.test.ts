// Data-quality gates found by the first real-model baseline (H07, B07, H08): extraction must follow the page's
// own labels, and sorts/tables built on data that could not be read are refused instead of "verified".
// Uses a dev fixture with the same kinds of patterns, so the held-out pages are not tuned against directly.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Page } from "playwright-core";
import { LocalAdapter } from "@/lib/browser/local";
import { ToolExecutor, newRunState } from "@/lib/tools/executor";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "e".repeat(24);

describe("extraction quality gates (dev/extraction-quality.html)", () => {
  const adapter = new LocalAdapter(["example.com"]);
  let handle = "";
  beforeAll(async () => {
    handle = (await adapter.open(`${FIXTURE_ORIGIN}/dev/extraction-quality.html`)).handle;
  });
  afterAll(() => adapter.close(handle));

  const run = <T>(fn: (ex: ToolExecutor, page: Page) => Promise<T>) => adapter.withPage(handle, (page) => fn(new ToolExecutor(page, KEY, newRunState("tx_q" + Math.random().toString(36).slice(2, 8))), page));

  async function group(ex: ToolExecutor, page: Page, within: string): Promise<string> {
    const r: any = await ex.execute("find_repeated_groups", { limit: 10 });
    expect(r.ok).toBe(true);
    const sel = { "#seminars": ".seminar", "#subjects": ".row", "#menu": ".dish" }[within]!;
    const n = await page.$$eval(sel, (els) => els.length);
    const g = r.data.groups.find((x: any) => x.itemCount === n && JSON.stringify(x).includes(sel.slice(1)));
    expect(g).toBeTruthy();
    return g.groupRef;
  }

  it("matches the page's label by stem/synonym: 'meeting time' reads 'Meets', 'credits' reads 'Credits'", () =>
    run(async (ex, page) => {
      const g = await group(ex, page, "#seminars");
      const r: any = await ex.execute("extract_records", { groupRef: g, fields: [{ name: "title", kind: "title" }, { name: "credits", kind: "number", hint: "credits" }, { name: "time", kind: "text", hint: "meeting time" }] });
      expect(r.ok).toBe(true);
      expect(r.data.missingByField).toEqual({ title: 0, credits: 0, time: 0 });
      expect(r.data.records.map((x: any) => x.values.time)).toEqual(["MW 10:00", "TR 14:00", "F 13:00", "TBA"]);
      expect(r.data.records.map((x: any) => x.values.credits)).toEqual(["9", "12", "6", "12"]);
      expect(Object.keys(r.data.records[0].values)).not.toContain("_text"); // built-ins stay server-side
    }));

  it("tables carry item links automatically", () =>
    run(async (ex, page) => {
      const g = await group(ex, page, "#seminars");
      const r: any = await ex.execute("extract_records", { groupRef: g, fields: [{ name: "title", kind: "title" }, { name: "time", kind: "text", hint: "meets" }] });
      const anchor: any = await ex.execute("find_elements", { query: "Spring seminars", limit: 1 });
      const t: any = await ex.execute("render_table", { datasetId: r.data.datasetId, columns: [{ field: "title", label: "Seminar" }, { field: "time", label: "Meets" }], anchorRef: anchor.data.matches[0].ref, position: "after", caption: "Seminars" });
      expect(t.ok).toBe(true);
      const hrefs = await page.$$eval("[data-wma-generated=table] a", (as) => as.map((a) => a.getAttribute("href")));
      expect(hrefs).toEqual(["https://example.edu/sem/21.101", "https://example.edu/sem/21.202", "https://example.edu/sem/21.303", "https://example.edu/sem/21.404"]);
      await ex.execute("undo_last_step", { reason: "test cleanup" });
    }));

  it("refuses a table column that is unknown for every row (no false 'verified')", () =>
    run(async (ex, page) => {
      const g = await group(ex, page, "#seminars");
      const r: any = await ex.execute("extract_records", { groupRef: g, fields: [{ name: "title", kind: "title" }, { name: "room", kind: "text", hint: "building" }] });
      expect(r.data.missingByField.room).toBe(4);
      const anchor: any = await ex.execute("find_elements", { query: "Spring seminars", limit: 1 });
      const t: any = await ex.execute("render_table", { datasetId: r.data.datasetId, columns: [{ field: "title", label: "Seminar" }, { field: "room", label: "Room" }], anchorRef: anchor.data.matches[0].ref, caption: "Seminars" });
      expect(t.ok).toBe(false);
      expect(t.error.code).toBe("column_unread");
      expect(await page.$$eval("[data-wma-generated=table]", (x) => x.length)).toBe(0);
    }));

  it("reads a number written before its label ('12 units') and sorts by it", () =>
    run(async (ex, page) => {
      const g = await group(ex, page, "#subjects");
      const r: any = await ex.execute("extract_records", { groupRef: g, fields: [{ name: "code", kind: "code" }, { name: "units", kind: "number", hint: "units" }] });
      expect(r.data.records.map((x: any) => x.values.units)).toEqual(["12", "6", "15", "3"]);
      const s: any = await ex.execute("reorder_group", { groupRef: g, datasetId: r.data.datasetId, sortBy: "units", direction: "desc", numeric: true });
      expect(s.ok).toBe(true);
      expect(await page.$$eval("#subjects .row b", (bs) => bs.map((b) => b.textContent))).toEqual(["5.601", "5.111", "5.07", "5.S02"]);
      await ex.execute("undo_last_step", { reason: "test cleanup" });
    }));

  it("refuses to sort by a field that could not be read", () =>
    run(async (ex, page) => {
      const g = await group(ex, page, "#subjects");
      const r: any = await ex.execute("extract_records", { groupRef: g, fields: [{ name: "rating", kind: "number", hint: "reviews" }] });
      expect(r.data.missingByField.rating).toBe(4);
      const s: any = await ex.execute("reorder_group", { groupRef: g, datasetId: r.data.datasetId, sortBy: "rating", direction: "desc" });
      expect(s.ok).toBe(false);
      expect(s.error.code).toBe("field_unread");
    }));

  it("filters on a word shown on the items via the built-in _text field", () =>
    run(async (ex, page) => {
      const g = await group(ex, page, "#menu");
      const r: any = await ex.execute("extract_records", { groupRef: g, fields: [{ name: "name", kind: "title" }] });
      const f: any = await ex.execute("filter_group", { groupRef: g, datasetId: r.data.datasetId, where: { field: "_text", op: "contains", value: "vegan" } });
      expect(f.ok).toBe(true);
      const vis = await page.$$eval("#menu .dish", (ds) => ds.map((d) => (d as HTMLElement).offsetParent !== null));
      expect(vis).toEqual([true, false, true, false]);
      await ex.execute("undo_last_step", { reason: "test cleanup" });
    }));
});
