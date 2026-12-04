// Big-retailer product cards (patterns from a real US marketplace search page, 2026-12-04): the live price is
// split across elements with a hidden decimal, next to a unit price, a struck reference price, delivery
// thresholds, coupons and other sellers' offers. Before this fix every card read as "ambiguous" or picked the
// unit price, and unit-price ranking covered 0-2 of 48 real products.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Page } from "playwright-core";
import { LocalAdapter } from "@/lib/browser/local";
import { ToolExecutor, newRunState } from "@/lib/tools/executor";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "f".repeat(24);

describe("marketplace price and size extraction (dev/marketplace-cards.html)", () => {
  const adapter = new LocalAdapter();
  let handle = "";
  beforeAll(async () => {
    handle = (await adapter.open(`${FIXTURE_ORIGIN}/dev/marketplace-cards.html`)).handle;
  });
  afterAll(() => adapter.close(handle));

  const run = <T>(fn: (ex: ToolExecutor, page: Page) => Promise<T>) =>
    adapter.withPage(handle, (page) => fn(new ToolExecutor(page, KEY, newRunState("tx_m" + Math.random().toString(36).slice(2, 8))), page));

  async function cards(ex: ToolExecutor): Promise<string> {
    const r: any = await ex.execute("find_repeated_groups", {});
    expect(r.ok).toBe(true);
    const g = r.data.groups.find((x: any) => x.itemCount === 8);
    expect(g).toBeTruthy();
    return g.groupRef;
  }

  it("reads the live price and the package size on every card", () =>
    run(async (ex) => {
      const g = await cards(ex);
      const r: any = await ex.execute("extract_records", { groupRef: g, fields: [{ name: "price", kind: "price" }, { name: "quantity", kind: "quantity" }] });
      expect(r.ok).toBe(true);
      const prices = r.data.records.map((x: any) => x.values.price);
      // hidden decimal + raised cents, sr-only copies, unit price, "Typical:" strike, thresholds, coupon, other offers
      expect(prices).toEqual(["$15.27", "$12.50", "$22.97", "$47.25", "$23.30", "$26.99", "$62.94", "$15.94"]);
      const notes = r.data.records.map((x: any) => x.notes.join(" "));
      expect(notes[1]).toMatch(/struck-through price ignored/);
      expect(notes[2]).toMatch(/conditional amount ignored/);
      const qty = r.data.records.map((x: any) => x.values.quantity);
      expect(qty[0]).toMatch(/32 Oz|2 Pound/); // either states the same amount
      expect(qty[4]).toMatch(/36 oz total/);
      expect(qty[5]).toMatch(/2\.2 lb Bag/); // a stated amount beats the "1 Count (Pack of 1)" pill
      expect(qty[6]).toMatch(/5 Pound/); // "24g of 100% Whey Protein Per Serving" is not the size
      expect(qty[7]).toBe("60 Count (Pack of 1)");
    }));

  it("ranks by unit price and the independent re-read agrees", () =>
    run(async (ex, page) => {
      const g = await cards(ex);
      const r: any = await ex.execute("compare_unit_prices", { groupRef: g, targetUnit: "oz", sort: true });
      expect(r.ok).toBe(true);
      expect(r.data.rankedCount).toBe(7);
      expect(r.data.unrankable).toHaveLength(1); // the pods are counted, not weighed
      const order = await page.$$eval("main > .result", (els) => els.map((e) => e.getAttribute("data-testid")));
      expect(order).toEqual(["r4", "r1", "r2", "r3", "r5", "r6", "r7", "r8"]);
      const labels = await page.$$eval("main > .result [data-wma-generated=label]", (els) => els.map((e) => e.textContent));
      expect(labels[0]).toMatch(/\$0\.39\d*\/oz/); // 47.25 / 120 oz
      expect(labels[1]).toMatch(/\$0\.47\d*\/oz/); // 15.27 / 32 oz
    }));
});

describe("recomputing unit prices in another unit (dev/marketplace-cards.html)", () => {
  const adapter = new LocalAdapter();
  let handle = "";
  beforeAll(async () => {
    handle = (await adapter.open(`${FIXTURE_ORIGIN}/dev/marketplace-cards.html`)).handle;
  });
  afterAll(() => adapter.close(handle));

  it("per 100g replaces the per-oz labels, and undo brings them back", () =>
    adapter.withPage(handle, async (page) => {
      const ex = new ToolExecutor(page, KEY, newRunState("tx_r1"));
      const g: any = await ex.execute("find_repeated_groups", {});
      const groupRef = g.data.groups.find((x: any) => x.itemCount === 8).groupRef;
      const labels = () => page.$$eval("[data-wma-generated=label]", (els) => els.map((e) => e.textContent ?? ""));
      expect((await ex.execute("compare_unit_prices", { groupRef, targetUnit: "oz", sort: true })).ok).toBe(true);
      expect((await labels()).filter((t) => t.includes("/oz"))).toHaveLength(7);
      const r: any = await ex.execute("compare_unit_prices", { groupRef, targetUnit: "100g", sort: true });
      expect(r.ok).toBe(true);
      const now = await labels();
      expect(now).toHaveLength(8);
      expect(now.filter((t) => t.includes("/oz"))).toHaveLength(0);
      expect(now.filter((t) => t.includes("/100 g"))).toHaveLength(7);
      expect((await ex.execute("undo_last_step", { reason: "test" })).ok).toBe(true); // reorder
      expect((await ex.execute("undo_last_step", { reason: "test" })).ok).toBe(true); // labels
      expect((await labels()).filter((t) => t.includes("/oz"))).toHaveLength(7);
    }));
});
