// Dev helper: run one instruction on a fixture with the configured provider (or MOCK with --mock) and print the trace.
import { LocalAdapter } from "../lib/browser/local";
import { runAgent } from "../lib/agent/loop";
import { MockScriptedProvider } from "../lib/agent/providers/mock";
import { getProvider } from "../lib/agent/providers";
import { FIXTURE_ORIGIN } from "../lib/security/urls";
import path from "node:path";

try {
  process.loadEnvFile?.(path.resolve(__dirname, "../.env"));
} catch {
  /* no .env */
}

async function main() {
  const [fixture, instruction] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const provider = process.argv.includes("--mock") ? new MockScriptedProvider() : getProvider();
  const adapter = new LocalAdapter(["example.com"]);
  const { handle } = await adapter.open(`${FIXTURE_ORIGIN}/${fixture}`);
  const s = await adapter.withPage(handle, (page) =>
    runAgent({ page, runtimeKey: "__wma_" + "ef".repeat(12), txId: "dbg", instruction: instruction!, recipeHints: [], provider,
      limits: { maxRounds: 8, maxToolCalls: 20, maxRepairs: 2, runTimeoutMs: 60000, maxObservationBytes: 50000 },
      emit: (e) => { if (e.type !== "final") console.log(JSON.stringify(e).slice(0, 400)); }, signal: new AbortController().signal }));
  console.log("STATUS", s.status, "|", s.message);
  await adapter.close(handle);
  process.exit(0);
}
main();
