import { describe, it, expect } from "vitest";
import {
  scanValues, parseValue, parseNumber, numberContext, resolveCurrency, convertParsed, crossRate, formatMoney, planConversions,
  parseEcbDailyXml, VALUE_BREAK, type Parsed, type PageInfo,
} from "@/lib/tools/convert";
import { FX_SNAPSHOT, type FxSnapshot } from "@/lib/tools/fx-rates";

const sv = numberContext("sv-SE");
const en = numberContext("en-US");
const none = numberContext(null);
// Fixed rates so the math is checkable by hand and independent of the bundled snapshot.
const RATES: FxSnapshot = { source: "test", sourceUrl: "https://example.test/rates.xml", date: "2026-01-02", fetchedAt: "", base: "EUR", rates: { USD: 1.1, SEK: 11, NOK: 10, JPY: 160, GBP: 0.85, CHF: 0.95, CAD: 1.5 } };
const SE_PAGE: PageInfo = { lang: "sv-SE", hostname: "www.ikea.com", path: "/se/sv/cat/bokhyllor-10382/" };
const US_PAGE: PageInfo = { lang: "en-US", hostname: "www.example.com", path: "/recipes/x" };
const NO_HINTS: PageInfo = { lang: null, hostname: "fixtures.wma.invalid", path: "/dev/x.html" };

const values = (text: string, ctx = en) => scanValues(text, ctx).map((s) => text.slice(s.start, s.end));
function parsed(text: string, ctx = en): Parsed {
  const p = parseValue(text, ctx);
  if (!p.ok) throw new Error(`${text}: ${p.code} ${p.reason}`);
  return p;
}
function conv(text: string, t: { system?: "imperial" | "metric"; targetCurrency?: string; sourceCurrency?: string; page?: PageInfo; ctx?: ReturnType<typeof numberContext> }) {
  const r = convertParsed(parsed(text, t.ctx ?? en), { page: US_PAGE, rates: RATES, ...t });
  return r.ok ? r.target : `SKIP ${r.code}`;
}

describe("currency formats", () => {
  it.each([
    ["$1,299.99", en, "$", [1299.99]],
    ["US$ 12", en, "US$", [12]],
    ["1 295 kr", sv, "kr", [1295]],
    ["1295:-", sv, ":-", [1295]],
    ["1 295,-", sv, ",-", [1295]],
    ["1.295,00 €", none, "€", [1295]],
    ["€1.295,00", none, "€", [1295]],
    ["£45", en, "£", [45]],
    ["CHF 120.–", none, "CHF", [120]],
    ["¥12,800", none, "¥", [12800]],
    ["12 800 円", none, "円", [12800]],
    ["SEK 1 295", en, "SEK", [1295]],
    ["1 295 kr", sv, "kr", [1295]],
    ["199,50 kr", sv, "kr", [199.5]],
    ["€1.295", en, "€", [1295]],
    ["100–200 kr", sv, "kr", [100, 200]],
    ["$10-$20", en, "$", [10, 20]],
  ] as const)("%s", (text, ctx, token, amounts) => {
    expect(values(text, ctx)).toEqual([text]);
    const p = parsed(text, ctx);
    expect(p.kind).toBe("currency");
    if (p.kind !== "currency") return;
    expect(p.token).toBe(token);
    expect(p.amounts).toEqual(amounts);
  });

  it("reads split price markup only when joined, and never joins digit runs from different elements", () => {
    expect(values("Pris 1 295:-", sv)).toEqual(["1 295:-"]);
    expect(values(`$12${VALUE_BREAK}99`)).toEqual([]);
    expect(parseValue("0 kr", sv)).toMatchObject({ ok: false, code: "zero" });
  });
});

describe("numbers", () => {
  it("uses the page language only when a separator is genuinely ambiguous", () => {
    expect(parseNumber("1,250", none, false)).toMatchObject({ ok: false, code: "ambiguous_number" });
    expect(parseNumber("1,250", en, false)).toEqual({ ok: true, value: 1250 });
    expect(parseNumber("1,250", sv, false)).toEqual({ ok: true, value: 1.25 });
    expect(parseNumber("1.250", none, true)).toEqual({ ok: true, value: 1250 }); // money: never 3 decimals
    expect(parseNumber("12,5", none, false)).toEqual({ ok: true, value: 12.5 });
    expect(parseNumber("0,750", none, false)).toEqual({ ok: true, value: 0.75 });
    expect(parseNumber("1.234.567,89", none, true)).toEqual({ ok: true, value: 1234567.89 });
    expect(parseNumber("1'295.50", none, true)).toEqual({ ok: true, value: 1295.5 });
    expect(parseNumber("1 1/2", en, false)).toEqual({ ok: true, value: 1.5 });
    expect(parseNumber("½", en, false)).toEqual({ ok: true, value: 0.5 });
  });
  it("groups digits with spaces only where the language does", () => {
    expect(values("2 x 400g cans", en)).toEqual(["400g"]);
    expect(values("2 400 g", en)).toEqual(["400 g"]);
    expect(values("2 400 g", sv)).toEqual(["2 400 g"]);
    expect(parsed("2 400 g", sv)).toMatchObject({ amounts: [2400] });
  });
});

describe("measurement detection", () => {
  it("finds tuples, ranges, temperatures and fractions", () => {
    expect(values("Bokhylla, 80x28x202 cm", sv)).toEqual(["80x28x202 cm"]);
    expect(values("Hylla, 77 × 39 × 147 cm", sv)).toEqual(["77 × 39 × 147 cm"]);
    expect(values("Höjd 40 - 59 cm", sv)).toEqual(["40 - 59 cm"]);
    expect(values("Rumstemperatur 20–25 °C.", sv)).toEqual(["20–25 °C"]);
    expect(values("Heat oven to 200C/180C fan/gas 6.")).toEqual(["200C", "180C"]);
    expect(values("1 1/2 cups sugar, ½ tsp salt")).toEqual(["1 1/2 cups", "½ tsp"]);
    expect(values("Store at -18 °C")).toEqual(["-18 °C"]);
  });
  it("ignores look-alikes", () => {
    expect(values("Size 36C bra, 2F lobby")).toEqual([]);
    expect(values("1 in 4 people, 5 in stock")).toEqual([]);
    expect(values("10 m² room, 5 min walk, 12pt font")).toEqual([]);
    expect(values("Bokhylla, 80x28x202 cm²")).toEqual([]);
  });
});

describe("unit conversion", () => {
  it("metric to US customary with sensible rounding", () => {
    expect(conv("80x28x202 cm", { system: "imperial", ctx: sv })).toBe("31.5×11×79.5 in");
    expect(conv("40 - 59 cm", { system: "imperial", ctx: sv })).toBe("15.7–23.2 in");
    expect(conv("0 - 39 cm", { system: "imperial", ctx: sv })).toBe("0–15.4 in");
    expect(conv("2 m", { system: "imperial" })).toBe("6.6 ft");
    expect(conv("5 km", { system: "imperial" })).toBe("3.1 mi");
    expect(conv("100g", { system: "imperial" })).toBe("3.5 oz");
    expect(conv("500 g", { system: "imperial" })).toBe("1.1 lb");
    expect(conv("32,5 kg", { system: "imperial", ctx: sv })).toBe("71.7 lb");
    expect(conv("5 ml", { system: "imperial" })).toBe("1 tsp");
    expect(conv("15 ml", { system: "imperial" })).toBe("1 tbsp");
    expect(conv("300ml", { system: "imperial" })).toBe("1.3 cups");
    expect(conv("100 ml", { system: "imperial" })).toBe("0.42 cups");
    expect(conv("1 l", { system: "imperial" })).toBe("1.1 qt");
    expect(conv("10 l", { system: "imperial" })).toBe("2.6 gal");
    expect(conv("7 dl", { system: "imperial", ctx: sv })).toBe("3 cups");
    expect(conv("200C", { system: "imperial" })).toBe("392°F");
    expect(conv("-18 °C", { system: "imperial" })).toBe("0°F");
    expect(conv("20–25 °C", { system: "imperial" })).toBe("68–77°F");
  });
  it("US customary to metric", () => {
    expect(conv("12 in", { system: "metric" })).toBe("30.5 cm");
    expect(conv("6 ft", { system: "metric" })).toBe("1.83 m");
    expect(conv("8 oz", { system: "metric" })).toBe("227 g");
    expect(conv("5 lbs", { system: "metric" })).toBe("2.27 kg");
    expect(conv("1 1/2 cups", { system: "metric" })).toBe("355 ml");
    expect(conv("1 gallon", { system: "metric" })).toBe("3.79 l");
    expect(conv("350 °F", { system: "metric" })).toBe("177°C");
    // UK pint on a UK page
    expect(conv("1 pint", { system: "metric", page: { lang: "en-GB", hostname: "www.bbcgoodfood.com", path: "/" } })).toBe("568 ml");
    expect(conv("1 pint", { system: "metric" })).toBe("473 ml");
  });
  it("skips values already in the target system and units without an everyday equivalent", () => {
    expect(conv("30 in", { system: "imperial" })).toBe("SKIP already_target");
    expect(conv("40 °C", { system: "metric" })).toBe("SKIP already_target");
    expect(conv("500 mg", { system: "imperial" })).toBe("SKIP unsupported_unit");
  });
});

describe("currency resolution and rates", () => {
  it("resolves ambiguous symbols from an explicit source or the page, else refuses", () => {
    expect(resolveCurrency("kr", SE_PAGE)).toMatchObject({ ok: true, currency: "SEK" });
    expect(resolveCurrency(":-", SE_PAGE)).toMatchObject({ ok: true, currency: "SEK" });
    expect(resolveCurrency("kr", { lang: "nb", hostname: "www.ikea.com", path: "/no/no/" })).toMatchObject({ ok: true, currency: "NOK" });
    expect(resolveCurrency("kr", { lang: "da-DK", hostname: "x.dk", path: "/" })).toMatchObject({ ok: true, currency: "DKK" });
    expect(resolveCurrency("kr", NO_HINTS)).toMatchObject({ ok: false, code: "ambiguous_currency", candidates: ["SEK", "NOK", "DKK", "ISK"] });
    expect(resolveCurrency("kr", { lang: "sv", hostname: "shop.no", path: "/" })).toMatchObject({ ok: false, code: "ambiguous_currency" }); // conflicting hints
    expect(resolveCurrency("$", US_PAGE)).toMatchObject({ ok: true, currency: "USD" });
    expect(resolveCurrency("$", { lang: "en", hostname: "example.com", path: "/" })).toMatchObject({ ok: false, code: "ambiguous_currency" });
    expect(resolveCurrency("$", { lang: "en-CA", hostname: "example.com", path: "/" })).toMatchObject({ ok: true, currency: "CAD" });
    expect(resolveCurrency("$", NO_HINTS, "CAD")).toMatchObject({ ok: true, currency: "CAD", via: "sourceCurrency" });
    expect(resolveCurrency("$", NO_HINTS, "SEK")).toMatchObject({ ok: false, code: "currency_mismatch" });
    expect(resolveCurrency("¥", { lang: "ja", hostname: "example.jp", path: "/" })).toMatchObject({ ok: true, currency: "JPY" });
    expect(resolveCurrency("¥", NO_HINTS)).toMatchObject({ ok: false, code: "ambiguous_currency" });
    expect(resolveCurrency("€", NO_HINTS)).toMatchObject({ ok: true, currency: "EUR" });
    expect(resolveCurrency("円", NO_HINTS)).toMatchObject({ ok: true, currency: "JPY" });
    expect(resolveCurrency(":-", { hostname: "shop.example", path: "/my/orders" })).toMatchObject({ ok: false, code: "ambiguous_currency" }); // "/my/" is not Malaysia
  });
  it("crosses rates through EUR", () => {
    expect(crossRate("SEK", "USD", RATES)).toBeCloseTo(0.1, 12);
    expect(crossRate("EUR", "USD", RATES)).toBe(1.1);
    expect(crossRate("USD", "EUR", RATES)).toBeCloseTo(1 / 1.1, 12);
    expect(crossRate("JPY", "SEK", RATES)).toBeCloseTo(11 / 160, 12);
    expect(crossRate("XYZ", "USD", RATES)).toBeNull();
  });
  it("converts and rounds money", () => {
    expect(conv("1 295 kr", { targetCurrency: "USD", page: SE_PAGE, ctx: sv })).toBe("$129.50");
    expect(conv("12 800 円", { targetCurrency: "USD", ctx: none })).toBe("$88.00");
    expect(conv("$100", { targetCurrency: "JPY" })).toBe("¥14,545");
    expect(conv("SEK 123 456", { targetCurrency: "USD" })).toBe("$12,346");
    expect(conv("€10", { targetCurrency: "CHF" })).toBe("9.50 CHF");
    expect(conv("100–200 kr", { targetCurrency: "USD", page: SE_PAGE, ctx: sv })).toBe("$10.00–$20.00");
    expect(conv("$5", { targetCurrency: "USD" })).toBe("SKIP already_target");
    expect(formatMoney(1234.5, "USD")).toBe("$1,235");
    expect(formatMoney(0.5, "GBP")).toBe("£0.50");
  });
  it("uses the bundled ECB snapshot by default", () => {
    expect(FX_SNAPSHOT.sourceUrl).toBe("https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml");
    expect(FX_SNAPSHOT.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Object.keys(FX_SNAPSHOT.rates).length).toBeGreaterThanOrEqual(20);
    expect(FX_SNAPSHOT.rates.USD).toBeGreaterThan(0);
    expect(FX_SNAPSHOT.rates.SEK).toBeGreaterThan(0);
    expect(crossRate("SEK", "USD")).toBeCloseTo(FX_SNAPSHOT.rates.USD! / FX_SNAPSHOT.rates.SEK!, 12);
  });
});

describe("planConversions", () => {
  const all = ["currency", "length", "mass", "volume", "temperature"] as const;
  it("labels each value element, short when it holds only the value, and cites the rate", () => {
    const plan = planConversions(
      [
        { ref: "e_a_1", text: "1 295:-", matches: ["1 295:-"] },
        { ref: "e_a_2", text: "Bokhylla, 80x28x202 cm", matches: ["80x28x202 cm"] },
        { ref: "e_a_3", text: "0 kr", matches: ["0 kr"] },
        { ref: "e_a_4", text: "bredd 30 in", matches: ["30 in"] },
        { ref: "e_a_5", text: "Vikt 12 kg, pris 99 kr", matches: ["12 kg", "99 kr"] },
        { ref: "e_a_6", text: "1 295 kr", matches: ["1 295 kr"], converted: true },
      ],
      { kinds: all, targetCurrency: "USD", system: "imperial", page: SE_PAGE, rates: RATES },
    );
    expect(plan.items.map((i) => [i.ref, i.label])).toEqual([
      ["e_a_1", "≈ $129.50 · ECB 2026-01-02"],
      ["e_a_2", "80x28x202 cm ≈ 31.5×11×79.5 in"],
      ["e_a_5", "12 kg ≈ 26.5 lb · 99 kr ≈ $9.90 · ECB 2026-01-02"],
    ]);
    expect(plan.items[0]!.title).toContain("1 SEK = 0.100000 USD");
    expect(plan.items[0]!.title).toContain("https://example.test/rates.xml");
    expect(plan.skipped.map((s) => s.code)).toEqual(["zero", "already_target", "already_converted"]);
    expect(plan.converted).toEqual({ currency: 2, length: 1, mass: 1, volume: 0, temperature: 0 });
    expect(plan.rates).toEqual([{ from: "SEK", to: "USD", rate: 0.1 }]);
  });
  it("only converts requested kinds and reports currency ambiguity", () => {
    const plan = planConversions([{ ref: "e_a_1", text: "1 295 kr, 80 cm", matches: ["1 295 kr", "80 cm"] }], { kinds: ["currency"], targetCurrency: "USD", page: NO_HINTS, rates: RATES });
    expect(plan.items).toEqual([]);
    expect(plan.ambiguity).toMatchObject({ token: "kr", candidates: ["SEK", "NOK", "DKK", "ISK"] });
    expect(plan.skipped.map((s) => s.code)).toEqual(["ambiguous_currency"]);
    const fixed = planConversions([{ ref: "e_a_1", text: "1 295 kr", matches: ["1 295 kr"] }], { kinds: ["currency"], targetCurrency: "USD", sourceCurrency: "SEK", page: NO_HINTS, rates: RATES });
    expect(fixed.items[0]!.label).toBe("≈ $129.50 · ECB 2026-01-02");
  });
});

describe("parseEcbDailyXml", () => {
  const xml = (cubes: string) => `<?xml version="1.0" encoding="UTF-8"?><gesmes:Envelope><Cube><Cube time='2026-12-04'>${cubes}</Cube></Cube></gesmes:Envelope>`;
  const codes = "USD JPY CZK DKK GBP HUF PLN RON SEK CHF ISK NOK TRY AUD BRL CAD CNY HKD IDR ILS".split(" ");
  it("reads the date and every rate", () => {
    const r = parseEcbDailyXml(xml(codes.map((c, i) => `<Cube currency='${c}' rate='${(i + 1) * 1.5}'/>`).join("\n")));
    expect(r.date).toBe("2026-12-04");
    expect(r.rates.USD).toBe(1.5);
    expect(Object.keys(r.rates)).toHaveLength(20);
  });
  it("rejects truncated, duplicated or non-positive data", () => {
    expect(() => parseEcbDailyXml(xml("<Cube currency='USD' rate='1.08'/>"))).toThrow(/unexpected ECB format/);
    expect(() => parseEcbDailyXml(xml(codes.map((c) => `<Cube currency='${c}' rate='0'/>`).join("")))).toThrow(/bad rate/);
    expect(() => parseEcbDailyXml(xml([...codes, "USD"].map((c) => `<Cube currency='${c}' rate='2'/>`).join("")))).toThrow(/bad rate for USD/);
    expect(() => parseEcbDailyXml("<html>maintenance</html>")).toThrow(/rate date/);
  });
});
