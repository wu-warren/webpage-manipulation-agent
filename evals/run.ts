// Held-out eval runner. Usage:
//   npm run eval                 # uses the configured runtime model (MIT Parley); real end-to-end evidence
//   npm run eval -- --mock       # MOCK scripted planner; pipeline evidence only, labeled as such
//   npm run eval -- --case H03-rank-oz
//   npm run eval -- --set heldout|blind|all
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { LocalAdapter } from "../lib/browser/local";
import { runAgent } from "../lib/agent/loop";
import { MockScriptedProvider } from "../lib/agent/providers/mock";
import { getProvider } from "../lib/agent/providers";
import { FIXTURE_ORIGIN } from "../lib/security/urls";
import { callRuntime } from "../lib/runtime/bridge";
import { FIXTURES } from "../lib/fixtures/fixtures.generated";
import { createHash } from "node:crypto";
import { CASES, type Check } from "./cases";
import { BLIND_CASES } from "./cases-blind";

function loadDotEnv() {
  try {
    // Next.js loads .env for the app; the eval CLI loads it here. Values are never printed.
    process.loadEnvFile?.(path.resolve(__dirname, "../.env"));
  } catch {
    /* no .env */
  }
}

async function main() {
  loadDotEnv();
  const mock = process.argv.includes("--mock");
  const only = process.argv.includes("--case") ? process.argv[process.argv.indexOf("--case") + 1] : null;
  const label = process.argv.includes("--label") ? process.argv[process.argv.indexOf("--label") + 1] : "";
  let provider;
  try {
    provider = mock ? new MockScriptedProvider() : getProvider();
  } catch (e) {
    console.error(`BLOCKED: runtime model not configured: ${(e as Error).message}`);
    process.exit(2);
  }
  if (!mock && provider.isMock) {
    console.error("BLOCKED: WMA_MOCK_MODEL is set; unset it for real evals or pass --mock explicitly.");
    process.exit(2);
  }
  const adapter = new LocalAdapter();
  const limits = { maxRounds: 8, maxToolCalls: 20, maxRepairs: 2, runTimeoutMs: 90_000, maxObservationBytes: 50_000 };
  const set = process.argv.includes("--set") ? process.argv[process.argv.indexOf("--set") + 1] : "all";
  const pool = set === "heldout" ? CASES : set === "blind" ? BLIND_CASES : [...CASES, ...BLIND_CASES];
  const results: any[] = [];
  for (const k of pool.filter((x) => !only || x.id === only)) {
    const { handle } = await adapter.open(`${FIXTURE_ORIGIN}/${k.fixture}`);
    const key = "__wma_" + createHash("sha256").update(k.id + Date.now()).digest("hex").slice(0, 24);
    let checks: Check[] = [];
    let summary: any = null;
    let crash: string | null = null;
    let undo: { ok: boolean } | undefined;
    try {
      const before = await adapter.withPage(handle, (p) => (k.snapshot ? k.snapshot(p) : Promise.resolve(null)));
      summary = await adapter.withPage(handle, (page) =>
        runAgent({ page, runtimeKey: key, txId: `ev_${k.id}`.replace(/[^a-zA-Z0-9_-]/g, "_"), instruction: k.instruction, recipeHints: [], provider, limits, emit: () => {}, signal: new AbortController().signal }),
      );
      if (k.undoAfter) {
        const ids = summary.steps.map((s: any) => s.stepId);
        const r = await adapter.withPage(handle, (p) => callRuntime<any[]>(p, key, "undo_steps", { stepIds: ids }));
        undo = { ok: r.ok && ids.length > 0 && r.data.every((x: any) => x.ok) };
      }
      checks = await adapter.withPage(handle, (p) => k.check(p, summary, before, undo));
    } catch (e) {
      crash = String((e as Error).message).split("\n")[0]!;
    }
    await adapter.close(handle);
    const pass = !crash && checks.length > 0 && checks.every((c) => c.pass);
    const row = {
      case: k.id, task: k.task, fixture: k.fixture, fixtureSha: createHash("sha256").update(FIXTURES[k.fixture] ?? "").digest("hex").slice(0, 12),
      pass, status: summary?.status ?? null, message: summary?.message?.slice(0, 300) ?? null, crash,
      failedChecks: checks.filter((c) => !c.pass).map((c) => `${c.name}${c.detail ? ` [${c.detail.slice(0, 200)}]` : ""}`),
      toolCalls: summary?.toolCalls?.length ?? null, toolErrors: summary?.toolCalls?.filter((t: any) => !t.ok).map((t: any) => `${t.name}:${t.error}`) ?? [],
      rounds: summary?.rounds ?? null, latencyMs: summary?.durationMs ?? null, timing: summary?.timing ?? null, usage: summary?.usage ?? null, rolledBack: summary?.rolledBack ?? null, stopReason: summary?.stopReason ?? null,
    };
    results.push(row);
    const tm = row.timing;
    console.log(`${pass ? "PASS" : "FAIL"} ${k.id} status=${row.status} rounds=${row.rounds} tools=${row.toolCalls} ${row.latencyMs}ms${tm ? ` (model ${tm.modelMs} / tools ${tm.toolMs} / settle ${tm.settleMs})` : ""} ${row.failedChecks.join(" | ")}${crash ? " CRASH " + crash : ""}`);
  }
  const passed = results.filter((r) => r.pass).length;
  const med = (xs: number[]) => {
    const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    return v.length ? v[Math.floor((v.length - 1) / 2)]! : null;
  };
  const sum = (xs: number[]) => xs.reduce((a, x) => a + (Number.isFinite(x) ? x : 0), 0);
  const timed = results.filter((r) => r.timing);
  const speed = {
    medianLatencyMs: med(results.map((r) => r.latencyMs)),
    totalLatencyMs: sum(results.map((r) => r.latencyMs)),
    medianRounds: med(results.map((r) => r.rounds)),
    toolCallsPerRound: sum(results.map((r) => r.toolCalls)) / Math.max(1, sum(results.map((r) => r.rounds))),
    medianModelMsPerRound: med(timed.flatMap((r) => r.timing.roundModelMs)),
    modelShare: sum(timed.map((r) => r.timing.modelMs)) / Math.max(1, sum(timed.map((r) => r.latencyMs))),
    toolShare: sum(timed.map((r) => r.timing.toolMs)) / Math.max(1, sum(timed.map((r) => r.latencyMs))),
    totalReasoningTokens: sum(results.map((r) => r.usage?.reasoningTokens)),
    totalOutputTokens: sum(results.map((r) => r.usage?.outputTokens)),
  };
  const out = {
    generatedAt: new Date().toISOString(), model: provider.id, isMock: provider.isMock, label,
    note: provider.isMock ? "MOCK scripted planner: pipeline/tool evidence only, NOT end-to-end model evidence." : "Real runtime model via configured provider.",
    set, passed, total: results.length, speed, results,
  };
  const dir = path.resolve(__dirname, "results");
  mkdirSync(dir, { recursive: true });
  const name = `${out.generatedAt.replace(/[:.]/g, "-")}-${provider.isMock ? "mock" : "parley"}${label ? "-" + label : ""}.json`;
  writeFileSync(path.join(dir, name), JSON.stringify(out, null, 2));
  console.log(`\nspeed: median ${speed.medianLatencyMs} ms/task, median ${speed.medianRounds} rounds, ${speed.toolCallsPerRound.toFixed(2)} tool calls per round, median ${speed.medianModelMsPerRound} ms per model call; model ${(speed.modelShare * 100).toFixed(0)}% / tools ${(speed.toolShare * 100).toFixed(0)}% of run time; ${speed.totalReasoningTokens} reasoning of ${speed.totalOutputTokens} output tokens`);
  console.log(`${passed}/${results.length} passed (${provider.id}${provider.isMock ? ", MOCK" : ""}) -> evals/results/${name}`);
  process.exit(0);
}
main();
