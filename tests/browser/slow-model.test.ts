// Realistic latency on a page that re-renders every 4 s: changes made by a slow (LLM-speed) agent get
// wiped by the site. The run must end honestly (no "verified" with missing changes).
import { describe, it, expect } from "vitest";
import { LocalAdapter } from "@/lib/browser/local";
import { runAgent } from "@/lib/agent/loop";
import { MockScriptedProvider } from "@/lib/agent/providers/mock";
import type { ModelProvider } from "@/lib/agent/provider";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

class SlowProvider implements ModelProvider {
  readonly id = "mock-slow";
  readonly isMock = true;
  private inner = new MockScriptedProvider();
  constructor(private ms: number) {}
  async complete(req: Parameters<ModelProvider["complete"]>[0]) {
    await new Promise((r) => setTimeout(r, this.ms));
    return this.inner.complete(req);
  }
}

describe("slow agent vs re-rendering page", () => {
  it("never reports verified while changes are gone", async () => {
    const a = new LocalAdapter([]);
    const { handle } = await a.open(`${FIXTURE_ORIGIN}/heldout/rerender.html`);
    const s = await a.withPage(handle, (page) =>
      runAgent({ page, runtimeKey: "__wma_" + "5a".repeat(12), txId: "slow", instruction: "Add the price per 100 ml to each olive oil", recipeHints: [], provider: new SlowProvider(1500),
        limits: { maxRounds: 10, maxToolCalls: 20, maxRepairs: 2, runTimeoutMs: 60000, maxObservationBytes: 50000 }, emit: () => {}, signal: new AbortController().signal }),
    );
    const labels = await a.withPage(handle, (p) => p.$$eval("[data-wma-generated=label]", (e) => e.length));
    console.log("status", s.status, "| labels", labels, "|", s.message.slice(0, 200), "| tool errors", s.toolCalls.filter((t) => !t.ok).map((t) => t.name + ":" + t.error));
    if (s.status === "verified") expect(labels).toBe(4);
    else expect(labels).toBe(0);
    await a.close(handle);
  }, 90_000);
});

describe("table fallback survives re-rendering", () => {
  it("verified table stays after the list re-renders", async () => {
    const a = new LocalAdapter([]);
    const { handle } = await a.open(`${FIXTURE_ORIGIN}/heldout/rerender.html`);
    const s = await a.withPage(handle, (page) =>
      runAgent({ page, runtimeKey: "__wma_" + "5b".repeat(12), txId: "slow2", instruction: "Compare the price per 100 ml of these olive oils as a table", recipeHints: [], provider: new SlowProvider(1500),
        limits: { maxRounds: 10, maxToolCalls: 20, maxRepairs: 2, runTimeoutMs: 60000, maxObservationBytes: 50000 }, emit: () => {}, signal: new AbortController().signal }),
    );
    await a.withPage(handle, (p) => p.waitForTimeout(4500)); // let the page re-render at least once more
    const rows = await a.withPage(handle, (p) => p.$$eval("[data-wma-generated=table] tbody tr", (e) => e.map((r) => r.textContent)));
    console.log("table status", s.status, "| rows", rows.length, "|", rows[0]);
    expect(s.status).toBe("verified");
    expect(rows.length).toBe(4);
    expect(rows[0]).toContain("Value Tin"); // 24.99/3000 ml = $0.833/100ml is cheapest
    await a.close(handle);
  }, 90_000);
});
