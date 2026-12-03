// URL and IP policy. Pure logic + DNS check. Application-side checks do not stop DNS rebinding by
// themselves; the browser adapter re-checks every request at egress (see lib/browser/guard.ts).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const FIXTURE_HOST = "fixtures.wma.invalid"; // .invalid never resolves; served by request interception
export const FIXTURE_ORIGIN = `https://${FIXTURE_HOST}`;

export type UrlCheck = { ok: true; url: URL; fixture: boolean } | { ok: false; reason: string };

export function isPrivateIPv4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51) || (a === 203 && b === 0) || a >= 224
  );
}

export function isPrivateIP(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return isPrivateIPv4(ip);
  if (v === 6) {
    const x = ip.toLowerCase().replace(/^\[|\]$/g, "");
    if (x === "::" || x === "::1") return true;
    const mapped = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIPv4(mapped[1]!);
    if (/^::ffff:/.test(x)) return true;
    if (/^(fc|fd)/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x) || /^2001:db8/.test(x) || /^64:ff9b/.test(x) || /^2002:/.test(x) || /^100::/.test(x)) return true;
    return false;
  }
  return true;
}

export function hostAllowed(host: string, approved: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (approved.includes("*")) return true;
  return approved.some((d) => h === d || h.endsWith("." + d));
}

/** Static checks on a user-supplied URL (no network). */
export function checkUrlSyntax(raw: string, approved: string[]): UrlCheck {
  if (typeof raw !== "string" || raw.length > 2048) return { ok: false, reason: "URL too long" };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "Not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "Only https:// URLs are allowed" };
  if (url.username || url.password) return { ok: false, reason: "Credentials in URLs are not allowed" };
  if (url.port && url.port !== "443") return { ok: false, reason: "Non-standard ports are not allowed" };
  const host = url.hostname.toLowerCase();
  if (host === FIXTURE_HOST) return { ok: true, url, fixture: true };
  if (isIP(host.replace(/^\[|\]$/g, ""))) return { ok: false, reason: "IP-address URLs are not allowed" };
  if (!host.includes(".") || /\.(local|localhost|internal|invalid|test|home|lan|corp)$/.test(host) || host === "localhost") {
    return { ok: false, reason: "Internal hostnames are not allowed" };
  }
  if (!hostAllowed(host, approved)) return { ok: false, reason: `Domain not on the reviewed allowlist (${approved.join(", ") || "none configured"})` };
  return { ok: true, url, fixture: false };
}

const dnsCache = new Map<string, { at: number; ok: boolean }>();
/** Resolve a hostname and require every address to be public. Cached for 60s. */
export async function hostResolvesPublic(host: string): Promise<boolean> {
  const h = host.toLowerCase();
  const c = dnsCache.get(h);
  if (c && Date.now() - c.at < 60_000) return c.ok;
  let ok = false;
  try {
    const addrs = await lookup(h, { all: true, verbatim: true });
    ok = addrs.length > 0 && addrs.every((a) => !isPrivateIP(a.address));
  } catch {
    ok = false;
  }
  dnsCache.set(h, { at: Date.now(), ok });
  if (dnsCache.size > 2000) dnsCache.clear();
  return ok;
}

/** Strip query and fragment for logs, traces and OKF sources. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}
