// block_ads: one call removes inline ads, ad iframes, cookie bars, modals with an x, backdrops, and popups
// that appear after the call; keeps the article, header and navigation; one undo restores everything.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Page } from "playwright-core";
import { LocalAdapter } from "@/lib/browser/local";
import { ToolExecutor, newRunState } from "@/lib/tools/executor";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "f".repeat(24);
const visible = (page: Page, sel: string) =>
  page.$eval(sel, (el) => {
    const r = el.getBoundingClientRect();
    return getComputedStyle(el).display !== "none" && r.width > 0 && r.height > 0;
  });

describe("block_ads (dev/popups.html)", () => {
  const adapter = new LocalAdapter();
  let handle = "";
  beforeAll(async () => {
    handle = (await adapter.open(`${FIXTURE_ORIGIN}/dev/popups.html`)).handle;
  });
  afterAll(() => adapter.close(handle));

  it("hides ads and popups (including late ones), keeps content, and undoes cleanly", () =>
    adapter.withPage(handle, async (page) => {
      const state = newRunState("tx_ads1");
      const ex = new ToolExecutor(page, KEY, state);
      const r: any = await ex.execute("block_ads", {});
      expect(r.ok).toBe(true);

      for (const sel of ["ins.adsbygoogle", ".placeholder-box", ".ad-slot iframe", ".cookie-bar", ".modal-backdrop", ".newsletter"]) expect(await visible(page, sel), sel).toBe(false);
      for (const sel of ["article h1", "article p", "header.site", "header.site nav"]) expect(await visible(page, sel), sel).toBe(true);
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe("hidden");

      // the exit-intent popup is added 400 ms after load; it must be caught by the watcher
      await page.waitForSelector(".exit-intent", { state: "attached", timeout: 3000 });
      await page.waitForTimeout(600);
      expect(await visible(page, ".exit-intent")).toBe(false);

      const u: any = await ex.execute("undo_last_step", { reason: "test" });
      expect(u.ok).toBe(true);
      for (const sel of [".cookie-bar", ".newsletter", ".exit-intent", "ins.adsbygoogle", ".placeholder-box"]) expect(await visible(page, sel), `${sel} after undo`).toBe(true);
    }));
});
