import type { BrowserAdapter } from "./adapter";
import { getConfig, requireEnv, ConfigError } from "../config";

const g = globalThis as unknown as { __wmaAdapter?: BrowserAdapter };

export async function getBrowserAdapter(): Promise<BrowserAdapter> {
  if (g.__wmaAdapter) return g.__wmaAdapter;
  const cfg = getConfig();
  // production => Browserbase; local/server use in-process Chromium unless Browserbase keys are present
  if (process.env.BROWSERBASE_API_KEY || cfg.mode === "production") {
    const env = requireEnv(["BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID"]);
    const { BrowserbaseAdapter } = await import("./browserbase");
    g.__wmaAdapter = new BrowserbaseAdapter(env.BROWSERBASE_API_KEY!, env.BROWSERBASE_PROJECT_ID!, cfg.approvedDomains, cfg.limits.sessionTtlSec, process.env.BROWSERBASE_RISK_POLICY_ID || undefined);
  } else {
    if (process.env.VERCEL) throw new ConfigError("Local browser adapter cannot run on Vercel");
    const { LocalAdapter } = await import("./local");
    g.__wmaAdapter = new LocalAdapter(cfg.approvedDomains, { maxSessions: cfg.maxBrowserSessions, idleTtlMs: (cfg.limits.sessionTtlSec + 60) * 1000 });
  }
  return g.__wmaAdapter;
}
