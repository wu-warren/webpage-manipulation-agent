import { json } from "@/lib/http";
import { getConfig } from "@/lib/config";

export const runtime = "nodejs";

const DEFAULT_URL = "https://en.wikipedia.org/wiki/Alan_Turing";

// Public, non-secret configuration for the UI.
export async function GET() {
  const c = getConfig();
  const mock = !c.public && (process.env.WMA_MOCK_MODEL === "1" || process.env.WMA_MOCK_MODEL === "true");
  const parley = !!(process.env.PARLEY_API_KEY && process.env.PARLEY_BASE_URL && process.env.PARLEY_MODEL && process.env.PARLEY_API_STYLE);
  return json({
    mode: c.mode,
    disabled: c.disabled,
    defaultUrl: process.env.DEFAULT_URL || DEFAULT_URL,
    model: mock ? "mock" : parley ? "parley" : "unconfigured",
    modelName: mock ? "MOCK scripted planner (not an LLM)" : parley ? process.env.PARLEY_MODEL : null,
    browser: process.env.BROWSERBASE_API_KEY || c.mode === "production" ? "browserbase" : c.mode === "server" ? "server" : "local",
    sessionTtlSec: c.limits.sessionTtlSec,
  });
}
