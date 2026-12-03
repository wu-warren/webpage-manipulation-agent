import { z } from "zod";
import { cookies } from "next/headers";
import { OWNER_COOKIE, verifyOwnerCookie, newOwnerCookieValue, cookieHeader, originAllowed, clientIpHash } from "./session/auth";
import { HttpError } from "./session/service";
import { ConfigError } from "./config";

const NO_STORE = { "Cache-Control": "no-store" };

export async function owner(create: boolean): Promise<{ ownerId: string; setCookie?: string }> {
  const jar = await cookies();
  const id = verifyOwnerCookie(jar.get(OWNER_COOKIE)?.value);
  if (id) return { ownerId: id };
  if (!create) throw new HttpError(404, "not_found", "Session not found");
  const { ownerId, value } = newOwnerCookieValue();
  return { ownerId, setCookie: cookieHeader(value, 60 * 60 * 24) };
}

export function requireSameOrigin(req: Request) {
  if (!originAllowed(req)) throw new HttpError(403, "bad_origin", "Cross-origin request rejected");
}

export async function readJson<T>(req: Request, schema: z.ZodType<T>, maxBytes = 40_000): Promise<T> {
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) throw new HttpError(415, "bad_content_type", "Use application/json");
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, "too_large", "Request body too large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json", "Body is not valid JSON");
  }
  const p = schema.safeParse(body);
  if (!p.success) throw new HttpError(400, "invalid", p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300));
  return p.data;
}

export function json(data: unknown, status = 200, setCookie?: string) {
  const headers: Record<string, string> = { ...NO_STORE, "Content-Type": "application/json" };
  if (setCookie) headers["Set-Cookie"] = setCookie;
  return new Response(JSON.stringify(data), { status, headers });
}

export function errorResponse(e: unknown) {
  if (e instanceof HttpError) return json({ error: { code: e.code, message: e.message } }, e.status);
  if (e instanceof ConfigError) return json({ error: { code: "config", message: e.message } }, 503);
  console.error("[wma] unhandled", (e as Error)?.message?.split("\n")[0]);
  return json({ error: { code: "internal", message: "Internal error" } }, 500);
}

export const ipHash = clientIpHash;
export const ID = z.string().regex(/^[a-f0-9]{32}$/);
