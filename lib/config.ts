// Server-only configuration. Never import from client components. Errors name variables, never values.

export class ConfigError extends Error {}

function int(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new ConfigError(`${name} must be a number`);
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * local      — developer machine: in-process Chromium, in-memory store, mock planner allowed.
 * server     — ONE always-on public instance (e.g. Hugging Face Spaces, a VM): in-process Chromium and
 *              in-memory store are allowed because there is exactly one process; signing secret required,
 *              mock planner refused, Secure cookies.
 * production — serverless/multi-instance (e.g. Vercel): Browserbase + Upstash required.
 */
export type AppMode = "local" | "server" | "production";

export interface AppConfig {
  mode: AppMode;
  /** true for any internet-facing mode */
  public: boolean;
  publicOrigin: string | null;
  maxBrowserSessions: number;
  disabled: boolean;
  limits: {
    maxRounds: number;
    maxToolCalls: number;
    maxRepairs: number;
    runTimeoutMs: number;
    sessionTtlSec: number;
    runsPerHour: number;
    sessionsPerHour: number;
    globalRunsPerDay: number;
    maxInstructionChars: number;
    maxObservationBytes: number;
  };
}

export function getConfig(): AppConfig {
  const raw = process.env.APP_MODE;
  const mode: AppMode = raw === "production" ? "production" : raw === "server" ? "server" : "local";
  if (process.env.NODE_ENV === "production" && process.env.VERCEL && mode !== "production") {
    throw new ConfigError("APP_MODE must be 'production' on Vercel");
  }
  let publicOrigin: string | null = null;
  if (process.env.PUBLIC_ORIGIN) {
    try {
      const u = new URL(process.env.PUBLIC_ORIGIN);
      publicOrigin = u.origin;
    } catch {
      throw new ConfigError("PUBLIC_ORIGIN must be an origin like https://example.hf.space");
    }
  }
  return {
    mode,
    public: mode !== "local",
    publicOrigin,
    maxBrowserSessions: int("MAX_BROWSER_SESSIONS", mode === "local" ? 100 : 50, 1, 1000),
    disabled: process.env.WMA_DISABLED === "1" || process.env.WMA_DISABLED === "true",
    limits: {
      maxRounds: int("AGENT_MAX_ROUNDS", 25, 1, 60),
      maxToolCalls: int("AGENT_MAX_TOOL_CALLS", 80, 1, 200),
      maxRepairs: 6,
      runTimeoutMs: int("AGENT_RUN_TIMEOUT_MS", 240_000, 5_000, 900_000),
      sessionTtlSec: int("SESSION_TTL_SECONDS", 1800, 60, 21_600),
      runsPerHour: int("RATE_LIMIT_RUNS_PER_HOUR", 500, 1, 100_000),
      sessionsPerHour: int("RATE_LIMIT_SESSIONS_PER_HOUR", 1000, 1, 100_000),
      globalRunsPerDay: int("GLOBAL_RUNS_PER_DAY", 20_000, 1, 10_000_000),
      maxInstructionChars: 20_000,
      maxObservationBytes: 120_000,
    },
  };
}

export function requireEnv(names: string[]): Record<string, string> {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new ConfigError(`Missing required environment variables: ${missing.join(", ")}`);
  return Object.fromEntries(names.map((n) => [n, process.env[n] as string]));
}
