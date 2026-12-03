// Live MIT Parley smoke test. Reads .env; never prints the key.
//   npx tsx scripts/parley-smoke.ts            # tests the configured PARLEY_API_STYLE / PARLEY_TOOL_MODE
//   npx tsx scripts/parley-smoke.ts --probe    # also tries the other wire format, to help pick PARLEY_API_STYLE
import path from "node:path";
import { ParleyProvider, parleyConfigFromEnv, type ParleyConfig } from "../lib/agent/providers/parley";
import { ProviderError, type Message } from "../lib/agent/provider";

try {
  process.loadEnvFile?.(path.resolve(__dirname, "../.env"));
} catch {
  /* no .env */
}

const tools = [
  { name: "add_numbers", description: "Add two numbers and return the sum.", parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"], additionalProperties: false } },
  { name: "finish", description: "Finish with the final answer.", parameters: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false } },
];

async function check(cfg: ParleyConfig) {
  const label = `${cfg.style}/${cfg.toolMode}`;
  const p = new ParleyProvider(cfg);
  const signal = new AbortController().signal;
  const out: string[] = [];
  try {
    const t0 = Date.now();
    const c1 = await p.complete({ system: "Reply briefly.", messages: [{ role: "user", content: "Say OK." }], tools: [], signal });
    out.push(`completion ok (${Date.now() - t0} ms, model=${c1.model}, text="${c1.text.slice(0, 40)}")`);
    const msgs: Message[] = [{ role: "user", content: "Use add_numbers to compute 17.5 + 24.25, then call finish with the result." }];
    const c2 = await p.complete({ system: "You must use the tools.", messages: msgs, tools, signal });
    const call = c2.toolCalls[0];
    if (!call || call.name !== "add_numbers" || call.argsError) {
      out.push(`tool call FAILED: got ${JSON.stringify(c2.toolCalls)} text="${c2.text.slice(0, 120)}"${cfg.toolMode === "native" ? " -> try PARLEY_TOOL_MODE=json" : ""}`);
      return { label, ok: false, out };
    }
    out.push(`tool call ok: ${call.name}(${JSON.stringify(call.args)})`);
    const a = call.args as { a: number; b: number };
    msgs.push({ role: "assistant", content: c2.text, toolCalls: [call] }, { role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify({ result: (a.a ?? 0) + (a.b ?? 0) }) });
    const c3 = await p.complete({ system: "You must use the tools.", messages: msgs, tools, signal });
    const fin = c3.toolCalls.find((t) => t.name === "finish");
    const ok = !!fin && /41\.75/.test(JSON.stringify(fin.args));
    out.push(ok ? `continuation ok: finish(${JSON.stringify(fin!.args)})` : `continuation FAILED: ${JSON.stringify(c3.toolCalls)} "${c3.text.slice(0, 120)}"`);
    out.push(`usage: ${JSON.stringify(c3.usage)}`);
    return { label, ok, out };
  } catch (e) {
    const pe = e as ProviderError;
    const hint = pe.code === "auth" ? " -> check PARLEY_API_KEY / auth style" : pe.code === "unavailable" ? " -> 404/5xx: check PARLEY_BASE_URL path and PARLEY_API_STYLE" : "";
    out.push(`ERROR ${pe.code ?? ""}: ${pe.message}${hint}`);
    return { label, ok: false, out };
  }
}

async function main() {
  let base: ParleyConfig;
  try {
    base = parleyConfigFromEnv(process.env);
  } catch (e) {
    console.error(`Config: ${(e as Error).message}`);
    process.exit(2);
  }
  const variants: ParleyConfig[] = [base];
  if (process.argv.includes("--probe")) {
    const other = base.style === "openai" ? "anthropic" : "openai";
    variants.push({ ...base, style: other }, { ...base, toolMode: base.toolMode === "native" ? "json" : "native" });
  }
  for (const v of variants) {
    const r = await check(v);
    console.log(`\n[${r.ok ? "PASS" : "FAIL"}] ${r.label}`);
    for (const l of r.out) console.log("  " + l);
  }
}
main();
