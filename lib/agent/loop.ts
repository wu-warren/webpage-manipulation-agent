// The runtime agent loop: bounded rounds/tool calls/time, server-validated tools, honest final status.
import type { Page } from "playwright-core";
import { z } from "zod";
import { SYSTEM_PROMPT, userMessage } from "./prompt";
import { ProviderError, type Message, type ModelProvider, type ToolSpec } from "./provider";
import { TOOL_SCHEMAS, TOOL_DESCRIPTIONS, TOOL_NAMES, type ToolName } from "../tools/schemas";
import { ToolExecutor, newRunState, isMutating, type RunState, type StepRecord, type VerificationRecord } from "../tools/executor";
import { callRuntime, evaluateWithTimeout } from "../runtime/bridge";
import { settlePage } from "../browser/settle";
import { ModelTranslator, type Translator } from "../tools/translate";

export type RunStatus = "verified" | "applied" | "no_change" | "needs_clarification" | "refused" | "failed" | "partial";

export interface RunEvent {
  type: "started" | "model" | "tool_started" | "tool_result" | "verification" | "final" | "error";
  at: number;
  [k: string]: unknown;
}

export interface RunSummary {
  status: RunStatus;
  message: string;
  question?: string;
  steps: StepRecord[];
  verifications: VerificationRecord[];
  toolCalls: { name: string; ok: boolean; ms: number; error?: string }[];
  rounds: number;
  durationMs: number;
  usage: { inputTokens: number; outputTokens: number; reasoningTokens: number };
  /** Where the run's wall-clock time went (ms). modelMs + toolMs + settleMs + the final check ≈ durationMs. */
  timing: { settleMs: number; modelMs: number; toolMs: number; roundModelMs: number[] };
  model: string;
  isMock: boolean;
  rolledBack: boolean;
  stopReason: string;
}

export interface RunLimits { maxRounds: number; maxToolCalls: number; maxRepairs: number; runTimeoutMs: number; maxObservationBytes: number }

let cachedSpecs: ToolSpec[] | null = null;
export function toolSpecs(): ToolSpec[] {
  if (cachedSpecs) return cachedSpecs;
  cachedSpecs = TOOL_NAMES.map((name) => {
    const schema = z.toJSONSchema(TOOL_SCHEMAS[name], { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete schema.$schema;
    return { name, description: TOOL_DESCRIPTIONS[name], parameters: flattenUnion(schema) };
  });
  return cachedSpecs;
}

/**
 * OpenAI-style function calling requires a top-level `type: "object"` schema; zod unions emit a top-level
 * anyOf. Merge the variants into one object (properties united, only common keys required) and describe the
 * alternatives. The server still validates the exact union with zod before anything runs.
 */
export function flattenUnion(schema: Record<string, unknown>): Record<string, unknown> {
  const variants = schema.anyOf as Record<string, any>[] | undefined;
  if (schema.type === "object" || !Array.isArray(variants)) return schema;
  const properties: Record<string, unknown> = {};
  for (const v of variants) Object.assign(properties, v.properties ?? {});
  const req = variants.map((v) => new Set<string>(v.required ?? []));
  const required = [...req[0]!].filter((k) => req.every((r) => r.has(k)));
  const alts = variants.map((v) => `{${Object.keys(v.properties ?? {}).join(", ")}}`).join(" OR ");
  return { type: "object", description: `Use exactly one argument shape: ${alts}`, properties, required, additionalProperties: false };
}

function sanitizeArgsForTrace(args: unknown): unknown {
  const s = JSON.stringify(args ?? {});
  return s.length > 600 ? s.slice(0, 600) + "…" : JSON.parse(s);
}

function summarizeResult(name: string, r: { ok: boolean; data?: any; error?: any }): string {
  if (!r.ok) return `${r.error?.code}: ${r.error?.message}`.slice(0, 300);
  const d = r.data ?? {};
  switch (name) {
    case "inspect_page":
      return `"${d.title}" — ${d.landmarks?.length ?? 0} landmarks, ${d.distractionCandidates?.length ?? 0} distraction candidates, ${d.repeatedGroups?.length ?? 0} repeated groups`;
    case "find_elements":
      return `${d.matches?.length ?? 0} match(es)`;
    case "find_repeated_groups":
      return (d.groups ?? []).map((g: any) => `${g.groupRef}: ${g.itemCount}× ${g.itemSignature}`).join("; ") || "no groups";
    case "extract_records":
      return `${d.recordCount} records; missing ${JSON.stringify(d.missingByField)}`;
    case "calculate_unit_prices":
      return `per ${d.targetUnit}: ${d.rankedCount} ranked, ${d.unrankable?.length ?? 0} not comparable`;
    case "verify":
      return d.allPassed ? "all assertions passed" : `${(d.results ?? []).filter((x: any) => !x.pass).length} assertion(s) failed`;
    default:
      return d.summary ?? (typeof d === "object" ? Object.keys(d).slice(0, 6).join(", ") : String(d));
  }
}

const ABORTED = Symbol("aborted");
/** Resolves with p, or with ABORTED as soon as the signal fires (p keeps running in the background). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ ok: false, error: { code: "tool_exception", message: String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 300) } } as T);
      },
    );
  });
}

export async function runAgent(opts: {
  page: Page;
  runtimeKey: string;
  txId: string;
  instruction: string;
  recipeHints: string[];
  provider: ModelProvider;
  limits: RunLimits;
  emit: (e: RunEvent) => void;
  signal: AbortSignal;
  state?: RunState;
  /** Run inspect_page before the first model call and hand the result over as if the model had called it
   * (saves one model round). Default on; AGENT_PRE_INSPECT=0 turns it off. */
  preInspect?: boolean;
  /** Override the translator for translate_page (tests inject a deterministic one; null = none). */
  translator?: Translator | null;
}): Promise<RunSummary> {
  const t0 = Date.now();
  const { provider, limits, emit } = opts;
  const state = opts.state ?? newRunState(opts.txId);
  const timeout = AbortSignal.timeout(limits.runTimeoutMs);
  const signal = AbortSignal.any([opts.signal, timeout]);
  // translate_page uses the same model through tool-less sub-calls; the mock planner has no translator.
  const translator = opts.translator !== undefined ? opts.translator ?? undefined : provider.isMock ? undefined : new ModelTranslator(provider);
  const exec = new ToolExecutor(opts.page, opts.runtimeKey, state, { translator, signal, deadline: t0 + limits.runTimeoutMs });
  const subUsage0 = { ...state.subUsage };
  const messages: Message[] = [{ role: "user", content: userMessage(opts.instruction, opts.recipeHints) }];
  const toolCalls: RunSummary["toolCalls"] = [];
  const usage = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  const timing: RunSummary["timing"] = { settleMs: 0, modelMs: 0, toolMs: 0, roundModelMs: [] };
  let rounds = 0;
  let repairs = 0;
  let nudged = false;
  let lastVerifyFailed = false; // result of the most recent explicit verify call
  let model = provider.id;
  let finish: { outcome: string; summary: string; question?: string } | null = null;
  let stopReason = "";

  emit({ type: "started", at: Date.now(), model: provider.id, isMock: provider.isMock, recipeHints: opts.recipeHints.length });
  // Pages are handed over as soon as their DOM is ready; let a still-loading page finish before inspecting it.
  const s0 = Date.now();
  await settlePage(opts.page, signal);
  timing.settleMs = Date.now() - s0;

  const observation = (r: { ok: boolean; data?: unknown; error?: unknown }) => {
    const content = JSON.stringify({ untrusted_page_data: true, result: r });
    if (content.length <= limits.maxObservationBytes) return content;
    return JSON.stringify({ untrusted_page_data: true, result: { ok: r.ok, error: r.error, truncated: true, preview: JSON.stringify(r.data).slice(0, limits.maxObservationBytes - 500) } });
  };

  if ((opts.preInspect ?? process.env.AGENT_PRE_INSPECT !== "0") && !signal.aborted) {
    const id = "pre_inspect";
    const started = Date.now();
    emit({ type: "tool_started", at: started, name: "inspect_page", args: {}, auto: true });
    const r = await exec.execute("inspect_page", {});
    const ms = Date.now() - started;
    timing.toolMs += ms;
    toolCalls.push({ name: "inspect_page", ok: r.ok, ms, ...(r.ok ? {} : { error: r.error?.code }) });
    emit({ type: "tool_result", at: Date.now(), name: "inspect_page", ok: r.ok, ms, summary: summarizeResult("inspect_page", r), mutating: false, auto: true });
    messages.push({ role: "assistant", content: "", toolCalls: [{ id, name: "inspect_page", args: {} }] });
    messages.push({ role: "tool", toolCallId: id, name: "inspect_page", content: observation(r) });
  }

  outer: while (!finish) {
    if (rounds >= limits.maxRounds) {
      stopReason = `model round limit (${limits.maxRounds}) reached`;
      break;
    }
    if (signal.aborted) {
      stopReason = timeout.aborted ? `time limit (${limits.runTimeoutMs} ms) reached` : "cancelled";
      break;
    }
    rounds++;
    let completion;
    const m0 = Date.now();
    try {
      completion = await provider.complete({ system: SYSTEM_PROMPT, messages, tools: toolSpecs(), signal });
    } catch (e) {
      timing.modelMs += Date.now() - m0;
      timing.roundModelMs.push(Date.now() - m0);
      const pe = e instanceof ProviderError ? e : new ProviderError("unavailable", "Model call failed");
      stopReason = `model error: ${pe.message}`;
      emit({ type: "error", at: Date.now(), code: pe.code, message: pe.message });
      break;
    }
    model = completion.model ? `${provider.isMock ? "" : "parley:"}${completion.model}`.replace(/^parley:parley:/, "parley:") : provider.id;
    usage.inputTokens += completion.usage?.inputTokens ?? 0;
    usage.outputTokens += completion.usage?.outputTokens ?? 0;
    usage.reasoningTokens += completion.usage?.reasoningTokens ?? 0;
    const modelMs = Date.now() - m0;
    timing.modelMs += modelMs;
    timing.roundModelMs.push(modelMs);
    emit({ type: "model", at: Date.now(), round: rounds, ms: modelMs, text: completion.text.slice(0, 500), toolCalls: completion.toolCalls.map((t) => t.name) });
    messages.push({ role: "assistant", content: completion.text, toolCalls: completion.toolCalls });

    if (completion.toolCalls.length === 0) {
      if (!nudged) {
        nudged = true;
        messages.push({ role: "user", content: "Use the tools to act, then call finish. Do not reply with plain text only." });
        continue;
      }
      finish = { outcome: "done", summary: completion.text.slice(0, 4000) || "Model ended without calling finish." };
      stopReason = "model replied without tools twice";
      break;
    }

    for (const tc of completion.toolCalls) {
      if (tc.name === "finish") {
        const p = TOOL_SCHEMAS.finish.safeParse(tc.args);
        if (!p.success) {
          messages.push({ role: "tool", toolCallId: tc.id, name: tc.name, content: JSON.stringify({ result: { ok: false, error: { code: "invalid_args", message: "finish needs outcome and summary" } } }) });
          continue;
        }
        finish = p.data;
        stopReason = "finish";
        messages.push({ role: "tool", toolCallId: tc.id, name: tc.name, content: JSON.stringify({ result: { ok: true } }) });
        // answer any remaining tool calls so native protocols stay well-formed; ignore their effects
        continue;
      }
      if (finish) {
        messages.push({ role: "tool", toolCallId: tc.id, name: tc.name, content: JSON.stringify({ result: { ok: false, error: { code: "ignored", message: "called after finish" } } }) });
        continue;
      }
      if (toolCalls.length >= limits.maxToolCalls) {
        stopReason = `tool call limit (${limits.maxToolCalls}) reached`;
        break outer;
      }
      if (signal.aborted) {
        stopReason = timeout.aborted ? `time limit (${limits.runTimeoutMs} ms) reached` : "cancelled";
        break outer;
      }
      const started = Date.now();
      emit({ type: "tool_started", at: started, name: tc.name, args: sanitizeArgsForTrace(tc.args) });
      const vBefore = state.verifications.length;
      // A tool must not hold the run past its time limit (e.g. a page that stopped answering).
      const r = tc.argsError ? { ok: false, error: { code: "invalid_args", message: tc.argsError } } : await untilAborted(exec.execute(tc.name, tc.args), signal);
      if (r === ABORTED) {
        const ms = Date.now() - started;
        timing.toolMs += ms;
        toolCalls.push({ name: tc.name, ok: false, ms, error: "aborted" });
        emit({ type: "tool_result", at: Date.now(), name: tc.name, ok: false, ms, summary: "stopped: run time limit reached while the tool was running", mutating: isMutating(tc.name) });
        stopReason = timeout.aborted ? `time limit (${limits.runTimeoutMs} ms) reached during ${tc.name}` : "cancelled";
        // If the page stopped answering, this stops its running script so the session stays usable.
        await evaluateWithTimeout(opts.page, "1", 2_000).catch(() => {});
        break outer;
      }
      const ms = Date.now() - started;
      timing.toolMs += ms;
      toolCalls.push({ name: tc.name, ok: r.ok, ms, ...(r.ok ? {} : { error: r.error?.code }) });
      emit({ type: "tool_result", at: Date.now(), name: tc.name, ok: r.ok, ms, summary: summarizeResult(tc.name, r), mutating: isMutating(tc.name) });
      const vs = state.verifications.slice(vBefore, vBefore + 40);
      if (vs.length) emit({ type: "verification", at: Date.now(), tool: tc.name, results: vs.map((v) => ({ assertion: `${v.tool !== tc.name ? v.tool + ": " : ""}${v.assertion}`, pass: v.pass, expected: v.expected, actual: v.actual })) });
      if (tc.name === "verify") lastVerifyFailed = !(r.ok && (r.data as { allPassed?: boolean } | undefined)?.allPassed);
      else if (isMutating(tc.name) && r.ok) lastVerifyFailed = false; // a later change supersedes an earlier failed check
      if (!r.ok && r.error?.code === "verification_failed") {
        repairs++;
        if (repairs > limits.maxRepairs) {
          stopReason = `verification failed after ${limits.maxRepairs} repair attempts`;
          break outer;
        }
      }
      messages.push({ role: "tool", toolCallId: tc.id, name: tc.name, content: observation(r) });
    }
  }

  // ---- final status (decided by tool outcomes and a fresh DOM check, never by model opinion alone) ----
  const rolledBack = false;
  let status: RunStatus;
  let message = finish?.summary ?? "";
  const stepIds = state.steps.map((s) => s.stepId);
  let intact = true;
  if (stepIds.length) {
    const st = await callRuntime<{ stepId: string; intact: boolean; reason?: string }[]>(opts.page, opts.runtimeKey, "step_status", { stepIds });
    const broken = st.ok ? st.data.filter((x) => !x.intact) : [];
    if (!st.ok || broken.length) {
      // a navigation clears steps, so anything left here belongs to the current document
      intact = false;
      message += ` [Server check: ${st.ok ? broken.length + " change(s) no longer present: " + broken.map((b) => b.reason).join("; ") : "could not read page state (" + st.error.code + ")"}]`;
    }
  }
  const acted = stepIds.length > 0 || state.unjournaled.length > 0;
  if (!finish) {
    status = acted ? "partial" : "failed";
    message = `Stopped: ${stopReason}. ${acted ? "Changes made so far were kept (use Undo to revert journaled edits)." : "No changes were made."}${message ? " " + message : ""}`;
  } else if (!intact) {
    status = "partial";
    message += " The page re-rendered and replaced some edits; try again or use add_css/insert_html which survive re-renders better.";
  } else if (finish.outcome === "needs_clarification") {
    status = "needs_clarification";
  } else if (finish.outcome === "cannot_do") {
    status = acted ? "partial" : "refused";
  } else if (stepIds.length && lastVerifyFailed) {
    status = "partial";
    message += " [Server check: the final verify call reported failed assertions.]";
  } else if (state.steps.some((s) => !s.verified)) {
    // kept-but-unverified steps (reduce_motion keeps its changes when motion remains instead of rolling back)
    status = "partial";
    message += ` [Server check: kept but not fully verified: ${state.steps.filter((s) => !s.verified).map((s) => s.summary).join("; ").slice(0, 300)}.]`;
  } else {
    status = stepIds.length ? "verified" : state.unjournaled.length ? "applied" : "no_change";
  }
  usage.inputTokens += state.subUsage.inputTokens - subUsage0.inputTokens;
  usage.outputTokens += state.subUsage.outputTokens - subUsage0.outputTokens;

  const summary: RunSummary = {
    status,
    message: message.trim().slice(0, 4000),
    question: finish?.question,
    steps: state.steps,
    verifications: state.verifications,
    toolCalls,
    rounds,
    durationMs: Date.now() - t0,
    usage,
    timing,
    model,
    isMock: provider.isMock,
    rolledBack,
    stopReason: stopReason || "finish",
  };
  emit({ type: "final", at: Date.now(), status, message: summary.message, question: summary.question, steps: state.steps.length, toolCalls: toolCalls.length, rounds, durationMs: summary.durationMs, timing, rolledBack, model, isMock: provider.isMock, usage });
  return summary;
}

export type { ToolName };
