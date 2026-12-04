import { describe, it, expect } from "vitest";
import { styleMatches } from "@/lib/tools/style-match";

describe("styleMatches (requested vs computed CSS)", () => {
  it("accepts unitless line-height rendered in px", () => {
    expect(styleMatches("line-height", "1.6", "28.8px", 18)).toBe(true);
    expect(styleMatches("line-height", "1.6", "24px", 18)).toBe(false);
  });
  it("accepts em line-height and px values", () => {
    expect(styleMatches("line-height", "1.5em", "27px", 18)).toBe(true);
    expect(styleMatches("max-width", "720px", "720px", 18)).toBe(true);
    expect(styleMatches("font-size", "18px", "18px", 18)).toBe(true);
    expect(styleMatches("font-size", "18px", "16px", 16)).toBe(false);
  });
  it("compares colors across hex and rgb", () => {
    expect(styleMatches("color", "#333", "rgb(51, 51, 51)", 16)).toBe(true);
    expect(styleMatches("background-color", "#ffffff", "rgb(255, 255, 255)", 16)).toBe(true);
    expect(styleMatches("color", "#333", "rgb(0, 0, 0)", 16)).toBe(false);
  });
  it("compares the first font family", () => {
    expect(styleMatches("font-family", "system-ui", "system-ui, -apple-system, sans-serif", 16)).toBe(true);
    expect(styleMatches("font-family", "Georgia", "system-ui, sans-serif", 16)).toBe(false);
  });
  it("maps named font weights", () => {
    expect(styleMatches("font-weight", "bold", "700", 16)).toBe(true);
  });
  it("fails when the element could not be observed", () => {
    expect(styleMatches("line-height", "1.6", null, 18)).toBe(false);
  });
});
