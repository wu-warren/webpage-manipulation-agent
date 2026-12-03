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
