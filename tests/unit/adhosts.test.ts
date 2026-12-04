import { describe, it, expect } from "vitest";
import { isAdHost } from "@/lib/browser/guard";

describe("network ad blocklist", () => {
  it("matches ad networks and popup vendors, including subdomains", () => {
    expect(isAdHost("https://securepubads.g.doubleclick.net/tag/js/gpt.js")).toBe(true);
    expect(isAdHost("https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js")).toBe(true);
    expect(isAdHost("https://euw2.production.ai.zephr.com/x")).toBe(true);
    expect(isAdHost("https://cdn.taboola.com/libtrc/loader.js")).toBe(true);
  });
  it("does not match ordinary sites or lookalikes", () => {
    expect(isAdHost("https://www.bbcgoodfood.com/recipes/easy-pancakes")).toBe(false);
    expect(isAdHost("https://images.immediate.co.uk/a.jpg")).toBe(false);
    expect(isAdHost("https://notdoubleclick.net/")).toBe(false);
    expect(isAdHost("https://www.google.com/search?q=x")).toBe(false);
    expect(isAdHost("not a url")).toBe(false);
  });
});
