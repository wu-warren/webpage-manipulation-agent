// Pipeline tests with the MOCK scripted planner. These exercise tools, verification, rollback and the loop.
// They are NOT end-to-end model evidence.
import { describe, it, expect, afterEach } from "vitest";
import { LocalAdapter } from "@/lib/browser/local";
import { runAgent, type RunEvent } from "@/lib/agent/loop";
import { MockScriptedProvider } from "@/lib/agent/providers/mock";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";
import { callRuntime } from "@/lib/runtime/bridge";

const KEY = "__wma_" + "cd".repeat(12);
const adapter = new LocalAdapter();
const limits = { maxRounds: 12, maxToolCalls: 20, maxRepairs: 2, runTimeoutMs: 30000, maxObservationBytes: 50000 };
let handle = "";
afterEach(async () => { if (handle) await adapter.close(handle); handle = ""; });

async function run(fixture: string, instruction: string) {
  handle = (await adapter.open(`${FIXTURE_ORIGIN}/${fixture}`)).handle;
  const events: RunEvent[] = [];
  const summary = await adapter.withPage(handle, (page) =>
    runAgent({ page, runtimeKey: KEY, txId: "tx1", instruction, recipeHints: [], provider: new MockScriptedProvider(), limits, emit: (e) => events.push(e), signal: new AbortController().signal }),
  );
  return { summary, events };
}

describe("agent loop (mock planner)", () => {
  it("unit prices: labels and sorts grocery cards", async () => {
    const { summary } = await run("dev/grocery-a.html", "Add unit prices per oz and sort by best value");
    expect(summary.status).toBe("verified");
    expect(summary.steps.map((s) => s.tool)).toEqual(["add_labels", "reorder_group"]); // via compare_unit_prices
    const titles = await adapter.withPage(handle, (p) => p.$$eval(".product-card h3", (els) => els.map((e) => e.textContent)));
    expect(titles[0]).toBe("Dark Roast Value Can"); // 19.49/32oz = 0.609
    expect(titles[1]).toBe("Espresso Roast"); // 11.49/16 = 0.718
    const prices = await adapter.withPage(handle, (p) => p.$$eval(".price", (els) => els.map((e) => e.textContent)));
    expect(prices).toContain("$12.99");
    expect(summary.isMock).toBe(true);
  });

  it("article cleanup hides ads and modal but keeps article", async () => {
    const { summary } = await run("dev/article-a.html", "Remove the ads and distractions");
    expect(summary.status).toBe("verified");
    const vis = await adapter.withPage(handle, (p) => p.evaluate(() => ({
      article: (document.querySelector("article") as HTMLElement).checkVisibility(),
      modal: (document.querySelector(".newsletter-modal") as HTMLElement).checkVisibility(),
      ad: (document.querySelector("#top-ad") as HTMLElement).checkVisibility(),
      nav: (document.querySelector("nav") as HTMLElement).checkVisibility(),
    })));
    expect(vis).toEqual({ article: true, modal: false, ad: false, nav: true });
  });

  it("catalog becomes a table with links", async () => {
    const { summary } = await run("dev/catalog-a.html", "Turn the course catalog into a table");
    expect(summary.status).toBe("verified");
    const rows = await adapter.withPage(handle, (p) => p.$$eval("[data-wma-generated=table] tbody tr", (trs) => trs.map((tr) => Array.from(tr.children).map((c) => c.textContent))));
    expect(rows.length).toBe(5);
    expect(rows[0]).toEqual(["15.773", "Hands-on Deep Learning", "6", "TR 10:00-11:30"]);
    expect(rows[3]![3]).toBe("TBA");
  });

  it("readability styles pass contrast guard", async () => {
    const { summary } = await run("dev/article-a.html", "Make the text bigger and easier to read");
    expect(summary.status).toBe("verified");
    const fs = await adapter.withPage(handle, (p) => p.$eval("article", (e) => getComputedStyle(e).fontSize));
    expect(fs).toBe("18px");
  });

  it("undo of the whole run restores original order", async () => {
    const { summary } = await run("dev/grocery-a.html", "Add unit prices per oz and sort by best value");
    const r = await adapter.withPage(handle, (p) => callRuntime<any>(p, KEY, "undo_steps", { stepIds: summary.steps.map((s) => s.stepId) }));
    expect(r.ok && r.data.every((x: any) => x.ok)).toBe(true);
    const titles = await adapter.withPage(handle, (p) => p.$$eval(".product-card h3", (els) => els.map((e) => e.textContent)));
    expect(titles[0]).toBe("House Blend Ground Coffee");
    const labels = await adapter.withPage(handle, (p) => p.$$eval("[data-wma-generated]", (els) => els.length));
    expect(labels).toBe(0);
  });

  it("reduce_motion that leaves something moving is kept but reported partial, never verified", async () => {
    const { summary } = await run("dev/motion.html", "I have photosensitive epilepsy, stop every animation");
    expect(summary.steps.map((s) => s.tool)).toEqual(["reduce_motion"]);
    expect(summary.steps[0]!.verified).toBe(false); // the CSS background GIF still changes between screenshots
    expect(summary.status).toBe("partial");
    expect(summary.message).toMatch(/not fully verified/);
    const kept = await adapter.withPage(handle, (p) => p.evaluate(() => document.querySelectorAll('[data-wma-generated="motion"]').length));
    expect(kept).toBe(1); // not rolled back
  });
});
