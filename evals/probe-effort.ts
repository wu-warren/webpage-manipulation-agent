// One-off probe: does the Parley endpoint accept reasoning_effort, and what usage does it report?
// Prints status, latency and usage only (never the key). Usage: npx tsx evals/probe-effort.ts
import path from "node:path";
import { parleyConfigFromEnv } from "../lib/agent/providers/parley";
process.loadEnvFile?.(path.resolve(__dirname, "../.env"));
async function main() {
  const cfg = parleyConfigFromEnv();
  for (const effort of (process.argv[2] ?? ",none,minimal,low,medium,high").split(",").map((x) => x || undefined)) {
    const body: any = { model: cfg.model, messages: [{ role: "user", content: process.env.PROBE_PROMPT ?? "A shop sells 12 oz for $3.60 and 1 lb for $4.40. Which is cheaper per ounce? Answer in one sentence." }] };
    if (effort) body.reasoning_effort = effort;
    const t0 = Date.now();
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j: any = await res.json().catch(() => null);
    console.log(effort ?? "(unset)", res.status, `${Date.now() - t0}ms`, res.ok ? JSON.stringify(j?.usage) + " model=" + j?.model : String(j?.error?.message ?? "").slice(0, 160));
  }
}
main();
