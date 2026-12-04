// Provider-neutral chat + tool-calling interface.
export interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }
export interface ToolCall { id: string; name: string; args: unknown; argsError?: string }
export type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };
export interface Completion { text: string; toolCalls: ToolCall[]; usage?: { inputTokens?: number; outputTokens?: number; reasoningTokens?: number }; model: string }
/** maxTokens: optional output budget for this call (e.g. translation batches); providers use their default otherwise. */
export interface CompletionRequest { system: string; messages: Message[]; tools: ToolSpec[]; signal: AbortSignal; maxTokens?: number }
export interface ModelProvider {
  readonly id: string; // e.g. "parley:<model>" or "mock-scripted"
  readonly isMock: boolean;
  complete(req: CompletionRequest): Promise<Completion>;
}
export class ProviderError extends Error {
  constructor(public code: "auth" | "rate_limited" | "timeout" | "bad_response" | "unavailable" | "config", message: string) {
    super(message);
  }
}
