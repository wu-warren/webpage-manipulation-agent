// Multi-part request benchmark: rounds/tool calls/time for requests with several independent parts.
// Usage: npx tsx evals/bench-multipart.ts [--repeat 3] [--label x]. Uses the configured Parley model.
import path from "node:path";
import { createHash } from "node:crypto";
import { LocalAdapter } from "../lib/browser/local";
import { runAgent } from "../lib/agent/loop";
import { getProvider } from "../lib/agent/providers";
import { FIXTURE_ORIGIN } from "../lib/security/urls";

process.loadEnvFile?.(path.resolve(__dirname, "../.env"));

const TASKS = [
  { fixture: "dev/article-a.html", instruction: "Hide the cookie banner and any ads, make the article text 19px with 1.7 line height, and make the main heading dark blue." },
  { fixture: "heldout/news-b.html", instruction: "Remove the newsletter popup and the sidebar, set the page background to #fafaf5, and make all headings serif." },
  { fixture: "blind/recipe-site.html", instruction: "Hide the cookie notice and newsletter box, put the recipe title in bold red, and increase the ingredient list font size to 18px." },
];

async function main() {
  const arg = (k: string) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : undefined);
  const repeat = Number(arg("--repeat") ?? 3);
  const label = arg("--label") ?? "";
  const provider = getProvider();
  const adapter = new LocalAdapter({ maxSessions: 4 });
  const limits = { maxRounds: 25, maxToolCalls: 80, maxRepairs: 6, runTimeoutMs: 120_000, maxObservationBytes: 120_000 };
  const rows: { rounds: number; tools: number; ms: number; status: string }[] = [];
  for (let r = 0; r < repeat; r++) {
    for (const t of TASKS) {
      const { handle } = await adapter.open(`${FIXTURE_ORIGIN}/${t.fixture}`);
      const key = "__wma_" + createHash("sha256").update(t.fixture + r + Date.now()).digest("hex").slice(0, 24);
      const s = await adapter.withPage(handle, (page) => runAgent({ page, runtimeKey: key, txId: `mp_${r}`, instruction: t.instruction, recipeHints: [], provider, limits, emit: () => {}, signal: new AbortController().signal }));
      await adapter.close(handle);
      rows.push({ rounds: s.rounds, tools: s.toolCalls.length, ms: s.durationMs, status: s.status });
      console.log(`${label} ${t.fixture.padEnd(24)} ${s.status.padEnd(9)} rounds=${s.rounds} tools=${s.toolCalls.length} ${s.durationMs}ms ${s.stopReason !== "finish" ? s.stopReason : ""}`);
    }
  }
  const sum = (k: "rounds" | "tools" | "ms") => rows.reduce((a, x) => a + x[k], 0);
  console.log(`${label} TOTAL runs=${rows.length} rounds=${sum("rounds")} tools=${sum("tools")} time=${(sum("ms") / 1000).toFixed(1)}s mean=${(sum("ms") / rows.length / 1000).toFixed(1)}s/run tools/round=${(sum("tools") / sum("rounds")).toFixed(2)}`);
  process.exit(0);
}
main();
