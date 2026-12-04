import { describe, it, expect } from "vitest";
import { parsePrice, parseQuantity, calculateUnitPrices } from "@/lib/tools/units";

describe("parsePrice", () => {
  it("parses dollars into micros", () => {
    const p = parsePrice("$12.99");
    expect(p.ok && p.micros).toBe(12_990_000n);
  });
  it("handles thousands separators and trailing currency", () => {
    const p = parsePrice("1,299.00 EUR");
    expect(p.ok && p.micros).toBe(1_299_000_000n);
    expect(p.ok && p.currency).toBe("€");
  });
  it("rejects missing, zero, ranges and conflicting prices", () => {
    expect(parsePrice("Price unavailable").ok).toBe(false);
    expect(parsePrice(null).ok).toBe(false);
    expect(parsePrice("$0.00").ok).toBe(false);
    expect(parsePrice("$3.99 - $5.99").ok).toBe(false);
    expect(parsePrice("$15.99 $13.49").ok).toBe(false);
  });
});

describe("parseQuantity", () => {
  it("normalizes mass and volume", () => {
    const q = parseQuantity("12 oz bag");
    expect(q.ok && q.dimension).toBe("mass");
    expect(q.ok && q.amount).toBeCloseTo(340.194, 2);
    const l = parseQuantity("1.5 L");
    expect(l.ok && l.amount).toBe(1500);
    expect(l.ok && l.dimension).toBe("volume");
  });
  it("distinguishes fl oz from oz", () => {
    const q = parseQuantity("16.9 fl oz");
    expect(q.ok && q.dimension).toBe("volume");
  });
  it("handles multipacks", () => {
    const q = parseQuantity("2 x 28 oz");
    expect(q.ok && q.amount).toBeCloseTo(56 * 28.349523125, 4);
    const p = parseQuantity("6-pack, 12 fl oz each");
    expect(p.ok && p.amount).toBeCloseTo(72 * 29.5735295625, 3);
  });
  it("counts", () => {
    const q = parseQuantity("42 ct");
    expect(q.ok && q.dimension).toBe("count");
  });
  it("reads marketplace size spellings", () => {
    const oz = (t: string) => {
      const q = parseQuantity(t);
      return q.ok ? Math.round((q.amount / 28.349523125) * 100) / 100 : q.reason;
    };
    expect(oz("Espresso Ground Coffee, Dark Roast, 36-Ounce Canister")).toBe(36);
    expect(oz("3 bags, 12 oz each (36 oz total)")).toBe(36);
    expect(oz("Ground, 64 Total Oz")).toBe(64);
    expect(oz("smooth roasted beans; dark roast blend; 3 bags, 12 oz each")).toBe(36);
    expect(oz("Espresso Ground Coffee, 12 Bricks (10 Oz. Each)")).toBe(120);
    expect(oz("Medium Roast Breakfast Blend; 1 bag, 28 oz")).toBe(28);
    expect(oz("10.5 Ounce (Pack of 6)")).toBe(63);
    const c = parseQuantity("60 Count (Pack of 1)");
    expect(c.ok && c.dimension === "count" && c.amount).toBe(60);
    const c6 = parseQuantity("12 Count (Pack of 6)");
    expect(c6.ok && c6.amount).toBe(72);
  });
  it("ignores nutrition facts that look like sizes", () => {
    const q = parseQuantity("Gold Whey Protein, 24g of 100% Whey Protein Per Serving, 5 Pound");
    expect(q.ok && Math.round(q.amount)).toBe(Math.round(5 * 453.59237));
    expect(parseQuantity("6g Protein, Low Sodium").ok).toBe(false);
    expect(parseQuantity("11g Grass-Fed Collagen per Scoop").ok).toBe(false);
  });
  it("rejects ranges, conflicts and zero", () => {
    expect(parseQuantity("8-12 oz").ok).toBe(false);
    expect(parseQuantity("0 oz").ok).toBe(false);
    expect(parseQuantity("16 oz (2 lb)").ok).toBe(false);
    expect(parseQuantity("16 oz (1 lb)").ok).toBe(true);
    expect(parseQuantity("large").ok).toBe(false);
  });
});

describe("calculateUnitPrices", () => {
  it("matches the spec example 12.99/12 = 1.0825 USD/oz", () => {
    const r = calculateUnitPrices([{ ref: "a", price: "$12.99", quantity: "12 oz" }], "oz");
    expect(r.rows[0]!.unitPrice).toBeCloseTo(1.0825, 6);
    expect(r.rows[0]!.label).toBe("Unit price: $1.083/oz");
  });
  it("ranks stably ascending and keeps unrankable separate", () => {
    const r = calculateUnitPrices(
      [
        { ref: "a", price: "$4.00", quantity: "16 oz" },
        { ref: "b", price: "$2.00", quantity: "8 oz" },
        { ref: "c", price: "$9.99", quantity: "1 L" },
        { ref: "d", price: null, quantity: "8 oz" },
        { ref: "e", price: "$1.00", quantity: "8 oz" },
      ],
      "oz",
    );
    expect(r.rankedRefs).toEqual(["e", "a", "b"]);
    expect(r.unrankedRefs).toEqual(["c", "d"]);
    expect(r.rows[2]!.reason).toMatch(/volume/);
  });
  it("auto-selects metric target when page is metric", () => {
    const r = calculateUnitPrices([{ ref: "a", price: "$4.79", quantity: "907 g" }, { ref: "b", price: "$8.25", quantity: "2 kg" }, { ref: "c", price: "$7.49", quantity: "32 oz" }], "auto");
    expect(r.target).toBe("100g");
    expect(r.rankedRefs).toEqual(["b", "a", "c"]);
  });
});
