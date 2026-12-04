import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { LocalAdapter } from "@/lib/browser/local";
import { callRuntime } from "@/lib/runtime/bridge";
import { runAgent } from "@/lib/agent/loop";
import type { Completion, ModelProvider } from "@/lib/agent/provider";
import { FIXTURE_ORIGIN } from "@/lib/security/urls";

const KEY = "__wma_" + "cd".repeat(12);
const adapter = new LocalAdapter();
let handle = "";

beforeEach(async () => {
  handle = (await adapter.open(`${FIXTURE_ORIGIN}/dev/article-a.html`)).handle;
});
afterEach(async () => adapter.close(handle));

/** Scripted provider: runs one run_script call, then finishes. */
function scriptProvider(code: string): ModelProvider {
  let n = 0;
  return {
    id: "test-script",
    isMock: true,
    async complete(): Promise<Completion> {
      n++;
      if (n === 1) return { text: "", toolCalls: [{ id: "t1", name: "run_script", args: { code } }], model: "test" };
      return { text: "", toolCalls: [{ id: "t2", name: "finish", args: { outcome: "done", summary: "done" } }], model: "test" };
    },
  };
}

const run = (provider: ModelProvider, runTimeoutMs: number) =>
  adapter.withPage(handle, (page) =>
    runAgent({ page, runtimeKey: KEY, txId: "tx_t", instruction: "x", recipeHints: [], provider, preInspect: false, limits: { maxRounds: 5, maxToolCalls: 5, maxRepairs: 2, runTimeoutMs, maxObservationBytes: 50_000 }, emit: () => {}, signal: new AbortController().signal }),
  );

const responsive = () => adapter.withPage(handle, (p) => callRuntime<{ title: string }>(p, KEY, "inspect_page", {}, 5_000));

describe("page calls cannot hang forever", () => {
  it("callRuntime times out on a frozen page and the page answers again afterwards", async () => {
    await adapter.withPage(handle, (p) => p.evaluate("setTimeout(() => { for (;;) {} }, 0)"));
    const t0 = Date.now();
    const r = await adapter.withPage(handle, (p) => callRuntime(p, KEY, "inspect_page", {}, 1_500));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("page_timeout");
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect((await responsive()).ok).toBe(true);
  }, 30_000);

  it("a run stops at its time limit when a tool freezes the page (endless loop)", async () => {
    const t0 = Date.now();
    const s = await run(scriptProvider("for (;;) {}"), 3_000);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(s.stopReason).toMatch(/time limit .* during run_script/);
    expect(s.status).toBe("failed");
    expect((await responsive()).ok).toBe(true);
  }, 30_000);

  it("a run stops at its time limit when a tool never resolves (no busy page), and later calls still work", async () => {
    const t0 = Date.now();
    const s = await run(scriptProvider("await new Promise(() => {});"), 3_000);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(s.stopReason).toMatch(/time limit/);
    expect((await responsive()).ok).toBe(true);
  }, 30_000);
});
