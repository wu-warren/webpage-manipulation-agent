// Signed, opaque owner cookie + origin (CSRF) checks. No accounts: ownership = possession of this cookie.
import { createHmac, randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { getConfig, ConfigError } from "../config";

export const OWNER_COOKIE = "wma_owner";
const g = globalThis as unknown as { __wmaEphemeralSecret?: string };

function secret(): string {
  const s = process.env.SESSION_SIGNING_SECRET;
  if (s && s.length >= 32) return s;
  if (getConfig().public) throw new ConfigError("Missing required environment variables: SESSION_SIGNING_SECRET (32+ chars)");
  g.__wmaEphemeralSecret ??= randomBytes(32).toString("hex"); // local only; cookies reset on restart
  return g.__wmaEphemeralSecret;
}

function sign(v: string) {
  return createHmac("sha256", secret()).update(v).digest("base64url");
}

export function newOwnerCookieValue(): { ownerId: string; value: string } {
  const ownerId = randomBytes(16).toString("hex");
  return { ownerId, value: `${ownerId}.${sign(ownerId)}` };
}

export function verifyOwnerCookie(value: string | undefined): string | null {
  if (!value) return null;
  const [id, mac] = value.split(".");
  if (!id || !mac || !/^[a-f0-9]{32}$/.test(id)) return null;
  const want = Buffer.from(sign(id));
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got) ? id : null;
}

export function cookieHeader(value: string, maxAgeSec: number): string {
  const secure = getConfig().public ? "; Secure" : "";
  return `${OWNER_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

/** Same-origin check for state-changing requests. */
export function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  const pinned = getConfig().publicOrigin;
  if (pinned) return origin === pinned; // behind a proxy, compare with the configured public origin
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function clientIpHash(req: Request): string {
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim() || req.headers.get("x-real-ip") || "local";
  return createHash("sha256").update(ip).digest("hex").slice(0, 16);
}
