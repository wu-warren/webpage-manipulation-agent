import { getConfig } from "@/lib/config";

export const runtime = "nodejs";

// Liveness probe for hosting platforms. Reports configuration *presence* only, never values.
export async function GET() {
  let ok = true;
  let mode = "unknown";
  const missing: string[] = [];
  try {
    const c = getConfig();
    mode = c.mode;
    if (c.public && !(process.env.SESSION_SIGNING_SECRET && process.env.SESSION_SIGNING_SECRET.length >= 32)) missing.push("SESSION_SIGNING_SECRET");
    for (const n of ["PARLEY_API_KEY", "PARLEY_BASE_URL", "PARLEY_MODEL", "PARLEY_API_STYLE"]) if (!process.env[n]) missing.push(n);
  } catch {
    ok = false;
  }
  return Response.json({ ok, mode, missingConfig: missing }, { headers: { "Cache-Control": "no-store" } });
}
