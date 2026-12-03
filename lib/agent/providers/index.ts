import type { ModelProvider } from "../provider";
import { ProviderError } from "../provider";
import { ParleyProvider, parleyConfigFromEnv } from "./parley";
import { MockScriptedProvider } from "./mock";
import { getConfig } from "../../config";

/** Parley by default. The mock planner is opt-in, local-only, and never a silent fallback. */
export function getProvider(): ModelProvider {
  const mockRequested = process.env.WMA_MOCK_MODEL === "1" || process.env.WMA_MOCK_MODEL === "true";
  if (mockRequested) {
    if (getConfig().mode === "production") throw new ProviderError("config", "WMA_MOCK_MODEL is not allowed in production mode");
    return new MockScriptedProvider();
  }
  return new ParleyProvider(parleyConfigFromEnv());
}
