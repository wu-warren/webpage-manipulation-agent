// Dev helper: run one instruction on a fixture path (dev/x.html) or any URL with the configured provider (or MOCK with --mock) and print the trace.
import { LocalAdapter } from "../lib/browser/local";
import { runAgent } from "../lib/agent/loop";
import { MockScriptedProvider } from "../lib/agent/providers/mock";
import { getProvider } from "../lib/agent/providers";
import { FIXTURE_ORIGIN } from "../lib/security/urls";
import path from "node:path";
import { getConfig } from "../lib/config";

try {
  process.loadEnvFile?.(path.resolve(__dirname, "../.env"));
} catch {
  /* no .env */
}

async function main() {
  const [fixture, instruction] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const provider = process.argv.includes("--mock") ? new MockScriptedProvider() : getProvider();
  const adapter = new LocalAdapter();
  const { handle } = await adapter.open(/^https?:/.test(fixture!) ? fixture! : `${FIXTURE_ORIGIN}/${fixture}`);
  const s = await adapter.withPage(handle, (page) =>
    runAgent({ page, runtimeKey: "__wma_" + "ef".repeat(12), txId: "dbg", instruction: instruction!, recipeHints: [], provider,
      limits: getConfig().limits,
      emit: (e) => { if (e.type !== "final") console.log(JSON.stringify(e).slice(0, 400)); }, signal: new AbortController().signal }));
  console.log("STATUS", s.status, "|", s.message, "|", s.toolCalls.length, "tools", (s.durationMs / 1000).toFixed(1) + "s");
  if (process.argv.includes("--check")) console.log("CHECK", await adapter.withPage(handle, (p) => p.evaluate(process.argv[process.argv.indexOf("--check") + 1]!)));
  await adapter.close(handle);
  process.exit(0);
}
main();
