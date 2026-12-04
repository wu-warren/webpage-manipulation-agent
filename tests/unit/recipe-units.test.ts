import { describe, it, expect } from "vitest";
import { convertRecipeLine, parseQuantity } from "@/lib/tools/recipe-units";

const metric = (l: string, scale = 1) => convertRecipeLine(l, "metric", scale).converted;
const us = (l: string, scale = 1) => convertRecipeLine(l, "us", scale).converted;

describe("recipe units: US -> metric", () => {
  it("weighs dry ingredients in grams, not ml", () => {
    expect(metric("1 tsp baking soda")).toBe("6 g (1 tsp) baking soda");
    expect(metric("1 teaspoon baking powder")).toBe("4 g (1 teaspoon) baking powder");
    expect(metric("1 teaspoon salt")).toBe("6 g (1 teaspoon) salt");
    expect(metric("2 1/4 cups all-purpose flour")).toBe("280 g (2 1/4 cups) all-purpose flour");
    expect(metric("1 cup butter, softened")).toBe("225 g (1 cup) butter, softened");
    expect(metric("¾ cup packed brown sugar")).toBe("165 g (¾ cup) packed brown sugar");
    expect(metric("2 cups semisweet chocolate chips")).toBe("340 g (2 cups) semisweet chocolate chips");
  });
  it("keeps liquids as volume", () => {
    expect(metric("1 cup milk")).toBe("235 ml (1 cup) milk");
    expect(metric("2 teaspoons vanilla extract")).toBe("10 ml (2 teaspoons) vanilla extract");
    expect(metric("3 tablespoons vegetable oil")).toBe("44 ml (3 tablespoons) vegetable oil");
  });
  it("converts weights and temperatures", () => {
    expect(metric("1 lb ground beef")).toBe("455 g (1 lb) ground beef");
    expect(metric("Preheat oven to 350°F.")).toBe("Preheat oven to 175°C.");
    expect(metric("Bake at 375 degrees F for 10 minutes")).toBe("Bake at 190°C for 10 minutes");
  });
  it("leaves non-measurements and metric lines alone", () => {
    expect(metric("2 large eggs")).toBeNull();
    expect(metric("200g plain flour")).toBeNull();
    expect(metric("Stir in the chips.")).toBeNull();
  });
});

describe("recipe units: real US blog formats", () => {
  it("reads '2 and 1/4 cups'", () => {
    expect(metric("1 and 1/2 teaspoons cornstarch")).toBe("4 g (1 and 1/2 teaspoons) cornstarch");
  });
  it("prefers the author's own gram amount and does not duplicate it", () => {
    expect(metric("2 and 1/4 cups (281g) all-purpose flour (spooned & leveled)")).toBe("281 g (2 and 1/4 cups) all-purpose flour (spooned & leveled)");
    expect(metric("3/4 cup (170g/12 Tbsp) unsalted butter, melted")).toBe("170 g (3/4 cup) unsalted butter, melted");
    expect(metric("3/4 cup (150g) packed light or dark brown sugar")).toBe("150 g (3/4 cup) packed light or dark brown sugar");
    expect(metric("3/4 cup (150g) sugar", 2)).toBe("300 g (3/4 cup ×2) sugar");
  });
});

describe("recipe units: metric -> US", () => {
  it("turns weighed dry ingredients into cups/spoons", () => {
    expect(us("250g plain flour")).toBe("2 cups (250g) plain flour");
    expect(us("113 g butter")).toBe("1/2 cup (113 g) butter");
    expect(us("6 g bicarbonate of soda")).toBe("1 tsp (6 g) bicarbonate of soda");
  });
  it("converts liquids and unknown solids", () => {
    expect(us("300ml milk")).toBe("1 1/4 cups (300ml) milk");
    expect(us("500 g chicken thighs")).toBe("1.1 lb (500 g) chicken thighs");
  });
  it("does not read oven temperatures as cups", () => {
    expect(us("Heat oven to 200C/180C fan/gas 6.")).toBe("Heat oven to 390°F/355°F fan/gas 6.");
    expect(us("Heat the oven to 180°C (160°C fan).")).toBe("Heat the oven to 355°F (320°F fan).");
  });
});

describe("recipe units: scaling", () => {
  it("scales in the same system without adding a parenthetical", () => {
    expect(metric("200g plain flour", 2)).toBe("400 g plain flour");
    expect(us("8 oz chocolate chips", 2)).toBe("1 lb chocolate chips");
    expect(us("1 1/2 cups sugar", 2)).toBe("3 cups sugar");
  });
  it("scales while converting", () => {
    expect(metric("1 tsp baking soda", 2)).toBe("12 g (1 tsp ×2) baking soda");
  });
});

describe("recipe units: method sentences and counts", () => {
  it("uses each measure's own ingredient, not a later one in the sentence", () => {
    expect(us("Put 100g plain flour, 2 large eggs, 300ml milk, 1 tbsp sunflower or vegetable oil and a pinch of salt into a bowl", 2)).toBe(
      "Put 1 1/2 cups (100g ×2) plain flour, 4 large eggs, 2 1/2 cups (300ml ×2) milk, 2 tbsp sunflower or vegetable oil and a pinch of salt into a bowl",
    );
    expect(metric("Whisk 1 cup flour with 1 teaspoon salt")).toBe("Whisk 125 g (1 cup) flour with 6 g (1 teaspoon) salt");
  });
  it("scales counted ingredients but not times or sizes", () => {
    expect(us("2 large eggs", 2)).toBe("4 large eggs");
    expect(metric("3 eggs", 1.5)).toBe("4.5 eggs");
    expect(us("Cook for 2 minutes until golden", 2)).toBeNull();
    expect(metric("4 chicken breasts", 0.5)).toBe("2 chicken breasts");
  });
});

describe("parseQuantity", () => {
  it("handles fractions, mixed numbers and unicode", () => {
    expect(parseQuantity("1 1/2")).toBe(1.5);
    expect(parseQuantity("½")).toBe(0.5);
    expect(parseQuantity("1½")).toBe(1.5);
    expect(parseQuantity("3/4")).toBe(0.75);
    expect(parseQuantity("0,5")).toBe(0.5);
  });
});
