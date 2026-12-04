// Dev helper: run one instruction on a real public page with the configured provider, the same way the app does
// (curated recipe hints + configured limits), print the trace and save before/after screenshots.
// npx tsx scripts/run-real.ts <url> "<instruction>" [--out <dir>] [--scroll]
import { LocalAdapter } from "../lib/browser/local";
import { runAgent } from "../lib/agent/loop";
import { getProvider } from "../lib/agent/providers";
import { getConfig } from "../lib/config";
import { curatedRecipes, selectRecipes, recipeHint } from "../lib/okf/recipes";
import path from "node:path";
import fs from "node:fs";

try {
  process.loadEnvFile?.(path.resolve(__dirname, "../.env"));
} catch {
  /* no .env */
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const out = outIdx >= 0 ? args[outIdx + 1]! : null;
  const positional = args.filter((a, i) => !a.startsWith("--") && (outIdx < 0 || i !== outIdx + 1));
  const [url, instruction] = positional;
  if (!url || !instruction) throw new Error('usage: run-real.ts <url> "<instruction>" [--out dir] [--scroll]');
  const provider = getProvider();
  const L = getConfig().limits;
  const adapter = new LocalAdapter();
  const { handle, title } = await adapter.open(url);
  console.log("OPENED", title);
  const chosen = selectRecipes(instruction, [...curatedRecipes()], 2);
  if (chosen.length) console.log("RECIPES", chosen.map((r) => r.title).join(", "));
  const s = await adapter.withPage(handle, async (page) => {
    if (args.includes("--scroll")) {
      for (let i = 0; i < 6; i++) {
        await page.mouse.wheel(0, 1200);
        await page.waitForTimeout(400);
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(500);
    }
    if (out) {
      fs.mkdirSync(out, { recursive: true });
      await page.screenshot({ path: path.join(out, "before.png") });
    }
    const motion = async () => {
      const shots: string[] = [];
      for (let i = 0; i < 4; i++) {
        shots.push((await page.screenshot()).toString("base64"));
        await page.waitForTimeout(500);
      }
      return new Set(shots).size;
    };
    if (args.includes("--motion")) console.log("MOTION before: distinct frames in 2s =", await motion());
    const summary = await runAgent({
      page, runtimeKey: "__wma_" + "ef".repeat(12), txId: "real", instruction, recipeHints: chosen.map(recipeHint), provider, limits: L,
      emit: (e) => {
        if (e.type === "tool_started") console.log("  →", e.name, JSON.stringify(e.args ?? {}).slice(0, 220));
        else if (e.type === "tool_result") console.log("  ←", e.name, e.ok ? "ok" : "FAIL", JSON.stringify(e.error ?? e.summary ?? "").slice(0, 220));
        else if (e.type === "model" && typeof e.text === "string" && e.text) console.log("  model:", e.text.slice(0, 300));
        else if (e.type === "error") console.log("  error:", JSON.stringify(e).slice(0, 300));
      },
      signal: new AbortController().signal,
    });
    if (out) await page.screenshot({ path: path.join(out, "after.png") });
    if (args.includes("--motion")) console.log("MOTION after: distinct frames in 2s =", await motion());
    return summary;
  });
  console.log(`STATUS ${s.status} | rounds ${s.rounds} | tools ${s.toolCalls.length} | ${(s.durationMs / 1000).toFixed(1)}s | stop ${s.stopReason} | rolledBack ${s.rolledBack}`);
  console.log("MESSAGE", s.message);
  if (s.question) console.log("QUESTION", s.question);
  for (const v of s.verifications.slice(0, 20)) console.log("  verify", JSON.stringify(v).slice(0, 200));
  await adapter.close(handle);
  process.exit(0);
}
main().catch((e) => {
  console.error("ERROR", (e as Error).message);
  process.exit(1);
});
