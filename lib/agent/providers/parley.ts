// MIT Parley runtime provider. Parley's docs (parley-docs.mit.edu) require MIT login and were not readable
// by the implementation agent, so the wire protocol is an explicit configuration choice:
//   PARLEY_API_STYLE=openai     -> POST {PARLEY_BASE_URL}/chat/completions (Bearer auth, function tools)
//   PARLEY_API_STYLE=anthropic  -> POST {PARLEY_BASE_URL}/v1/messages (x-api-key, tool_use blocks)
// Set it to whatever the Parley documentation specifies. Missing configuration fails closed.
import { ProviderError, type Completion, type Message, type ModelProvider, type ToolSpec, type ToolCall } from "../provider";

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";
const EFFORTS: readonly ReasoningEffort[] = ["none", "minimal", "low", "medium", "high"];
export interface ParleyConfig { apiKey: string; baseUrl: string; model: string; style: "openai" | "anthropic"; timeoutMs: number; toolMode: "native" | "json"; reasoningEffort?: ReasoningEffort }

export function parleyConfigFromEnv(env: Record<string, string | undefined> = process.env): ParleyConfig {
  const missing = ["PARLEY_API_KEY", "PARLEY_BASE_URL", "PARLEY_MODEL", "PARLEY_API_STYLE"].filter((n) => !env[n]);
  if (missing.length) throw new ProviderError("config", `Missing required environment variables: ${missing.join(", ")}`);
  const style = env.PARLEY_API_STYLE;
  if (style !== "openai" && style !== "anthropic") throw new ProviderError("config", "PARLEY_API_STYLE must be 'openai' or 'anthropic' (see Parley API docs)");
  let u: URL;
  try {
    u = new URL(env.PARLEY_BASE_URL!);
  } catch {
    throw new ProviderError("config", "PARLEY_BASE_URL is not a valid URL");
  }
  if (u.protocol !== "https:" || !(u.hostname === "mit.edu" || u.hostname.endsWith(".mit.edu"))) {
    throw new ProviderError("config", "PARLEY_BASE_URL must be an https URL on an mit.edu host");
  }
  const toolMode = env.PARLEY_TOOL_MODE === "json" ? "json" : "native";
  if (env.PARLEY_TOOL_MODE && env.PARLEY_TOOL_MODE !== "json" && env.PARLEY_TOOL_MODE !== "native") throw new ProviderError("config", "PARLEY_TOOL_MODE must be 'native' or 'json'");
  // Optional: OpenAI-style `reasoning_effort` for reasoning models (lower = faster rounds). Unset = provider default.
  const effort = env.PARLEY_REASONING_EFFORT?.trim();
  if (effort && !EFFORTS.includes(effort as ReasoningEffort)) throw new ProviderError("config", `PARLEY_REASONING_EFFORT must be one of ${EFFORTS.join(", ")}`);
  return { apiKey: env.PARLEY_API_KEY!, baseUrl: u.href.replace(/\/+$/, ""), model: env.PARLEY_MODEL!, style, timeoutMs: Number(env.PARLEY_TIMEOUT_MS) || 45_000, toolMode, ...(effort ? { reasoningEffort: effort as ReasoningEffort } : {}) };
}

function parseArgs(raw: unknown): { args: unknown; error?: string } {
  if (typeof raw !== "string") return { args: raw ?? {} };
  if (raw.length > 20_000) return { args: {}, error: "arguments too large" };
  try {
    return { args: raw.trim() ? JSON.parse(raw) : {} };
  } catch {
    return { args: {}, error: "arguments were not valid JSON" };
  }
}

export class ParleyProvider implements ModelProvider {
  readonly isMock = false;
  readonly id: string;
  constructor(private cfg: ParleyConfig, private fetchImpl: typeof fetch = fetch) {
    this.id = `parley:${cfg.model}`;
  }

  async complete(req: { system: string; messages: Message[]; tools: ToolSpec[]; signal: AbortSignal }): Promise<Completion> {
    if (this.cfg.toolMode === "json") return this.completeJson(req);
    return this.send(req);
  }

  /**
   * JSON-action fallback for models/endpoints without native tool calling: tools are described in the
   * system prompt; the model must answer with exactly one JSON object {"tool": "...", "args": {...}}.
   * Parsing is strict (allowlisted names; args validated later by zod in the executor).
   */
  private async completeJson(req: { system: string; messages: Message[]; tools: ToolSpec[]; signal: AbortSignal }): Promise<Completion> {
    const catalog = req.tools.map((t) => `- ${t.name}: ${t.description}\n  args JSON schema: ${JSON.stringify(t.parameters)}`).join("\n");
    const system = `${req.system}\n\nTOOL PROTOCOL: You cannot call tools natively. Reply with EXACTLY ONE JSON object and nothing else: {"tool": "<name>", "args": {...}}. One tool per reply. Tool results arrive in the next user message as TOOL_RESULT. Available tools:\n${catalog}`;
    const messages: Message[] = req.messages.map((m) => {
      if (m.role === "assistant") return { role: "assistant", content: m.toolCalls.length ? JSON.stringify({ tool: m.toolCalls[0]!.name, args: m.toolCalls[0]!.args ?? {} }) : m.content, toolCalls: [] };
      if (m.role === "tool") return { role: "user", content: `TOOL_RESULT ${m.name}: ${m.content}` };
      return m;
    });
    // merge consecutive user messages (some APIs require alternation)
    const merged: Message[] = [];
    for (const m of messages) {
      const last = merged[merged.length - 1];
      if (last && last.role === "user" && m.role === "user") last.content += "\n\n" + m.content;
      else merged.push({ ...m } as Message);
    }
    const c = await this.send({ system, messages: merged, tools: [], signal: req.signal });
    return { ...c, toolCalls: parseJsonAction(c.text, new Set(req.tools.map((t) => t.name))) };
  }

  private async send(req: { system: string; messages: Message[]; tools: ToolSpec[]; signal: AbortSignal }, retries = 0): Promise<Completion> {
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs);
    const signal = AbortSignal.any([req.signal, timeout]);
    const { url, headers, body } = this.cfg.style === "openai" ? this.openaiRequest(req) : this.anthropicRequest(req);
    if (this.cfg.style === "openai" && REASONING_STYLE_MODELS.has(this.cfg.model)) {
      // Newer OpenAI reasoning models accept only the default temperature and use max_completion_tokens
      // (which also covers hidden reasoning tokens, so the budget is larger).
      delete (body as any).temperature;
      delete (body as any).max_tokens;
      (body as any).max_completion_tokens = 8000;
    }
    if (this.cfg.style === "openai" && this.cfg.reasoningEffort && !NO_EFFORT_MODELS.has(this.cfg.model)) (body as any).reasoning_effort = this.cfg.reasoningEffort;
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal, cache: "no-store" });
    } catch (e) {
      if (timeout.aborted) throw new ProviderError("timeout", "Parley request timed out");
      if (req.signal.aborted) throw new ProviderError("timeout", "Run aborted");
      throw new ProviderError("unavailable", "Parley request failed (network)");
    }
    if (res.status === 401 || res.status === 403) throw new ProviderError("auth", `Parley rejected credentials (HTTP ${res.status})`);
    if (res.status === 429) throw new ProviderError("rate_limited", "Parley rate limit or budget reached (HTTP 429)");
    if (!res.ok) {
      let detail = "";
      try {
        const j = await res.json();
        detail = String(j?.error?.message ?? "").replace(/[\r\n]+/g, " ").slice(0, 200);
      } catch {
        /* no body */
      }
      if (res.status === 400 && retries < 2 && this.cfg.style === "openai") {
        // Each fallback is remembered for this process, so only the first request pays for it.
        if (/reasoning_effort/i.test(detail) && (body as any).reasoning_effort && !NO_EFFORT_MODELS.has(this.cfg.model)) {
          NO_EFFORT_MODELS.add(this.cfg.model);
          return this.send(req, retries + 1);
        }
        if (/temperature|max_tokens|max_completion_tokens/i.test(detail) && !REASONING_STYLE_MODELS.has(this.cfg.model)) {
          REASONING_STYLE_MODELS.add(this.cfg.model);
          return this.send(req, retries + 1);
        }
      }
      throw new ProviderError("unavailable", `Parley error (HTTP ${res.status})${detail ? ": " + detail : ""}`);
    }
    let json: any;
    try {
      json = await res.json();
    } catch {
      throw new ProviderError("bad_response", "Parley returned non-JSON");
    }
    return this.cfg.style === "openai" ? this.openaiParse(json) : this.anthropicParse(json);
  }

  private openaiRequest(req: { system: string; messages: Message[]; tools: ToolSpec[] }) {
    const messages: any[] = [{ role: "system", content: req.system }];
    for (const m of req.messages) {
      if (m.role === "user") messages.push({ role: "user", content: m.content });
      else if (m.role === "assistant")
        messages.push({
          role: "assistant",
          content: m.content || null,
          ...(m.toolCalls.length ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args ?? {}) } })) } : {}),
        });
      else messages.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    }
    return {
      url: `${this.cfg.baseUrl}/chat/completions`,
      headers: { Authorization: `Bearer ${this.cfg.apiKey}`, "Content-Type": "application/json" },
      body: { model: this.cfg.model, messages, ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: "function", function: t })), tool_choice: "auto" } : {}), temperature: 0, max_tokens: 1500 },
    };
  }
  private openaiParse(j: any): Completion {
    const msg = j?.choices?.[0]?.message;
    if (!msg) throw new ProviderError("bad_response", "Parley response missing choices[0].message");
    const toolCalls: ToolCall[] = (msg.tool_calls ?? []).slice(0, 8).map((t: any, i: number) => {
      const p = parseArgs(t?.function?.arguments);
      return { id: String(t?.id ?? `call_${i}`), name: String(t?.function?.name ?? ""), args: p.args, argsError: p.error };
    });
    return { text: typeof msg.content === "string" ? msg.content : "", toolCalls, usage: { inputTokens: j?.usage?.prompt_tokens, outputTokens: j?.usage?.completion_tokens, reasoningTokens: j?.usage?.completion_tokens_details?.reasoning_tokens }, model: String(j?.model ?? this.cfg.model) };
  }

  private anthropicRequest(req: { system: string; messages: Message[]; tools: ToolSpec[] }) {
    const messages: any[] = [];
    for (const m of req.messages) {
      if (m.role === "user") messages.push({ role: "user", content: m.content });
      else if (m.role === "assistant") {
        const content: any[] = [];
        if (m.content) content.push({ type: "text", text: m.content });
        for (const t of m.toolCalls) content.push({ type: "tool_use", id: t.id, name: t.name, input: t.args ?? {} });
        messages.push({ role: "assistant", content });
      } else {
        const block = { type: "tool_result", tool_use_id: m.toolCallId, content: m.content };
        const last = messages[messages.length - 1];
        if (last && last.role === "user" && Array.isArray(last.content) && last.content.every((c: any) => c.type === "tool_result")) last.content.push(block);
        else messages.push({ role: "user", content: [block] });
      }
    }
    return {
      url: `${this.cfg.baseUrl}/v1/messages`,
      headers: { "x-api-key": this.cfg.apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: { model: this.cfg.model, system: req.system, messages, ...(req.tools.length ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {}), max_tokens: 1500, temperature: 0 },
    };
  }
  private anthropicParse(j: any): Completion {
    if (!Array.isArray(j?.content)) throw new ProviderError("bad_response", "Parley response missing content[]");
    const text = j.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
    const toolCalls: ToolCall[] = j.content.filter((c: any) => c.type === "tool_use").slice(0, 8).map((c: any) => ({ id: String(c.id), name: String(c.name), args: c.input ?? {} }));
    return { text, toolCalls, usage: { inputTokens: j?.usage?.input_tokens, outputTokens: j?.usage?.output_tokens }, model: String(j?.model ?? this.cfg.model) };
  }
}

/** Models that rejected temperature/max_tokens once; their requests use the reasoning-model parameters. */
const REASONING_STYLE_MODELS = new Set<string>();
/** Models whose endpoint rejected `reasoning_effort`; requests to them omit it. */
const NO_EFFORT_MODELS = new Set<string>();

let jsonCallCounter = 0;
/** Extract one {"tool","args"} object from model text (optionally fenced). Invalid -> argsError, never executed. */
export function parseJsonAction(text: string, allowed: Set<string>): ToolCall[] {
  const t = (text || "").trim();
  if (!t) return [];
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1]! : t;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  const id = `json_${++jsonCallCounter}`;
  if (start === -1 || end <= start) return [];
  if (end - start > 20_000) return [{ id, name: "invalid", args: {}, argsError: "action too large" }];
  let obj: any;
  try {
    obj = JSON.parse(body.slice(start, end + 1));
  } catch {
    return [{ id, name: "invalid", args: {}, argsError: 'reply was not a single valid JSON object {"tool": ..., "args": {...}}' }];
  }
  const name = typeof obj?.tool === "string" ? obj.tool : "";
  if (!allowed.has(name)) return [{ id, name: name.slice(0, 40) || "invalid", args: {}, argsError: `unknown tool; allowed: ${[...allowed].join(", ")}` }];
  return [{ id, name, args: obj.args && typeof obj.args === "object" ? obj.args : {} }];
}
