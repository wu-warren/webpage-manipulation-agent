import { describe, it, expect, afterAll } from "vitest";
import { chromium, type Browser } from "playwright";
import { settlePage } from "@/lib/browser/settle";

// A page whose DOM is ready at once but whose `load` event waits on a slow image.
const HTML = `<!doctype html><title>slow</title><h1>hello</h1><img src="https://slow.test/a.png">`;

let browser: Browser | undefined;
afterAll(async () => browser?.close());

async function slowPage(delayMs: number) {
  browser ??= await chromium.launch();
  const page = await browser.newPage();
  await page.route("https://slow.test/**", async (r) => {
    if (r.request().resourceType() === "document") return r.fulfill({ contentType: "text/html", body: HTML });
    await new Promise((res) => setTimeout(res, delayMs));
    await r.fulfill({ status: 404, body: "" }).catch(() => {});
  });
  await page.goto("https://slow.test/", { waitUntil: "domcontentloaded" });
  return page;
}

describe("settlePage (pages are handed over at DOM ready)", () => {
  it("waits for a still-loading page to finish", async () => {
    const page = await slowPage(1200);
    expect(await page.evaluate(() => document.readyState)).not.toBe("complete");
    await settlePage(page);
    expect(await page.evaluate(() => document.readyState)).toBe("complete");
  });

  it("returns at once when the page already loaded", async () => {
    const page = await slowPage(0);
    await page.waitForLoadState("load");
    const t0 = Date.now();
    await settlePage(page);
    expect(Date.now() - t0).toBeLessThan(300);
  });

  it("gives up on a page that never finishes loading (bounded)", async () => {
    const page = await slowPage(60_000);
    const t0 = Date.now();
    await settlePage(page);
    expect(Date.now() - t0).toBeLessThan(8_000);
  }, 15_000);
});
