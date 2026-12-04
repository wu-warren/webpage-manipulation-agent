import { describe, it, expect } from "vitest";
import type { Page } from "playwright-core";
import { LocalAdapter } from "@/lib/browser/local";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";
import { ToolExecutor, newRunState } from "@/lib/tools/executor";
import { FX_SNAPSHOT } from "@/lib/tools/fx-rates";

const KEY = "__wma_" + "c0".repeat(12);
const URL = `${FIXTURE_ORIGIN}/dev/swedish-store.html`;

async function withFixture<T>(fn: (ex: ToolExecutor, page: Page) => Promise<T>): Promise<T> {
  const adapter = new LocalAdapter();
  const { handle } = await adapter.open(URL);
  try {
    return await adapter.withPage(handle, (page) => fn(new ToolExecutor(page, KEY, newRunState("tx_cv" + Math.random().toString(36).slice(2, 8))), page));
  } finally {
    await adapter.close(handle);
  }
}
const labels = (page: Page) =>
  page.evaluate(() => Array.from(document.querySelectorAll("[data-wma-generated=conversion]")).map((s) => ({ owner: (s.previousElementSibling ?? s.parentElement)?.className ?? "", ownerText: s.parentElement!.textContent!.replace(s.textContent!, "").replace(/\s+/g, " ").trim(), text: s.textContent })));
const html = (page: Page) => page.evaluate(() => document.body.innerHTML);
// Expected dollars computed here from the bundled ECB rates, independently of the tool's code.
const usd = (sek: number) => `$${(Math.round(((sek * FX_SNAPSHOT.rates.USD!) / FX_SNAPSHOT.rates.SEK!) * 100) / 100).toFixed(2)}`;

describe("convert_units on a Swedish store fixture", () => {
  it("adds verified, exact, cited labels next to unchanged originals, and undo restores the page exactly", async () => {
    await withFixture(async (ex, page) => {
      const before = await html(page);
      const r: any = await ex.execute("convert_units", { targetCurrency: "usd", system: "imperial" });
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      expect(r.data.converted).toEqual({ total: 16, byKind: { currency: 6, length: 4, mass: 3, volume: 1, temperature: 2 } });
      expect(r.data.skipped.byReason).toEqual({ already_target: 1, zero: 1 });
      expect(r.data.rates).toMatchObject({ date: FX_SNAPSHOT.date, url: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml" });
      expect(r.data.verified).toEqual(["conversion_labels(16): pass", "source_unchanged(converted values): pass"]);
      const ecb = ` · ECB ${FX_SNAPSHOT.date}`;
      const texts = (await labels(page)).map((l) => l.text);
      expect(texts).toEqual([
        `500 kr ≈ ${usd(500)}${ecb}`,
        "80x28x202 cm ≈ 31.5×11×79.5 in",
        `≈ ${usd(1295)}${ecb}`, // split markup <span>1 295</span><span>:-</span>; the screen-reader text is not labeled
        "32,5 kg ≈ 71.7 lb",
        "77 × 39 × 147 cm ≈ 30.3×15.4×57.9 in",
        `≈ ${usd(1495)}${ecb}`,
        `≈ ${usd(1295)}${ecb}`,
        "31 kg ≈ 68.3 lb",
        "40 - 59 cm ≈ 15.7–23.2 in",
        `≈ ${usd(2495)}${ecb}`,
        "7 dl ≈ 3 cups",
        `≈ ${usd(199.5)}${ecb}`,
        "15 kg ≈ 33.1 lb",
        "10x10 cm ≈ 3.9×3.9 in",
        "40 °C ≈ 104°F",
        "20–25 °C ≈ 68–77°F",
      ]);
      // originals untouched: visible text minus the labels is the original text
      const visible = await page.evaluate(() => {
        const c = document.body.cloneNode(true) as HTMLElement;
        c.querySelectorAll("[data-wma-generated]").forEach((x) => x.remove());
        return c.innerHTML;
      });
      expect(visible).toBe(before);
      // labels cite the rate and source in their tooltip; nothing was added inside <select>
      const title = await page.evaluate(() => document.querySelector("#p1 [data-wma-generated=conversion][title*=SEK]")?.getAttribute("title"));
      expect(title).toContain("ECB euro foreign exchange reference rates");
      expect(await page.evaluate(() => document.querySelectorAll("select [data-wma-generated], .sr + [data-wma-generated]").length)).toBe(0);

      const u: any = await ex.execute("undo_last_step", { reason: "test" });
      expect(u.ok).toBe(true);
      expect(await html(page)).toBe(before);
    });
  });

  it("refuses to guess an ambiguous currency, then converts with an explicit sourceCurrency", async () => {
    await withFixture(async (ex, page) => {
      await page.evaluate(() => document.documentElement.removeAttribute("lang")); // no lang, fixture host has no country
      const groups: any = await ex.execute("find_repeated_groups", {});
      const cards = groups.data.groups.find((g: any) => g.itemCount === 5);
      expect(cards.samples[0]).toMatch(/^BILLY/);
      const p1Ref: string = cards.itemRefs[0];
      const amb: any = await ex.execute("convert_units", { ref: p1Ref, targetCurrency: "USD" });
      expect(amb.ok).toBe(false);
      expect(amb.error.code).toBe("ambiguous_currency");
      expect(amb.error.message).toMatch(/sourceCurrency/);
      expect(await labels(page)).toEqual([]);
      const ok: any = await ex.execute("convert_units", { ref: p1Ref, targetCurrency: "USD", sourceCurrency: "SEK" });
      expect(ok.ok, JSON.stringify(ok.error)).toBe(true);
      expect((await labels(page)).map((l) => l.text)).toEqual([`≈ ${usd(1295)} · ECB ${FX_SNAPSHOT.date}`]); // scoped to the BILLY card
    });
  });

  it("does not label twice, and converts the other way to metric", async () => {
    await withFixture(async (ex, page) => {
      const first: any = await ex.execute("convert_units", { system: "metric" });
      expect(first.ok, JSON.stringify(first.error)).toBe(true);
      expect((await labels(page)).map((l) => l.text)).toEqual(["30 in ≈ 76.2 cm"]);
      const again: any = await ex.execute("convert_units", { system: "metric" });
      expect(again.ok).toBe(false);
      expect(again.error.code).toBe("nothing_to_convert");
      expect(again.data.skipped.byReason.already_converted).toBe(1);
      expect(await labels(page)).toHaveLength(1);
      const bad: any = await ex.execute("convert_units", { targetCurrency: "XYZ" });
      expect(bad.error.code).toBe("unsupported_currency");
      const none: any = await ex.execute("convert_units", {});
      expect(none.error.code).toBe("invalid_args");
    });
  });

  it("rolls back when the page tampers with the labels (verification re-reads the live DOM)", async () => {
    await withFixture(async (ex, page) => {
      const before = await html(page);
      await page.evaluate(() => {
        new MutationObserver((recs) => {
          for (const r of recs) for (const n of Array.from(r.addedNodes)) if (n instanceof HTMLElement && n.dataset.wmaGenerated === "conversion") n.textContent = "≈ $1.00";
        }).observe(document.body, { childList: true, subtree: true });
      });
      const r: any = await ex.execute("convert_units", { targetCurrency: "USD", system: "imperial" });
      expect(r.ok).toBe(false);
      expect(r.error.code).toBe("verification_failed");
      expect(r.error.message).toMatch(/Change rolled back: conversion_labels/);
      expect(await labels(page)).toEqual([]);
      expect(await html(page)).toBe(before);
    });
  });
});
