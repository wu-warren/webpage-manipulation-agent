// URL and IP policy. Pure logic + DNS check. Application-side checks do not stop DNS rebinding by
// themselves; the browser adapter re-checks every request at egress (see lib/browser/guard.ts).
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { SEARCH_HOST, braveConfigured, searchPageUrl } from "../search/brave";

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

/**
 * Search for non-URL address-bar text. If BRAVE_SEARCH_API_KEY is set (and SEARCH_URL is not), results come
 * from the Brave Search API and are shown on a page we render (see lib/search/brave.ts) - no CAPTCHA.
 * Otherwise the query goes to SEARCH_URL (query appended, URL-encoded), default Google, which shows repeated
 * CAPTCHAs to the headless browser. Google's own search API is closed to new customers (checked 2026-12-04).
 */
export function searchUrlPrefix(): string {
  const v = process.env.SEARCH_URL;
  return v && /^https:\/\/[^\s]+$/.test(v) ? v : "https://www.google.com/search?q=";
}

/** True when address-bar text is a search query rather than a URL (like Chrome's omnibox). */
export function looksLikeSearch(t: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^(about|data|javascript|mailto|file):/i.test(t)) return false;
  if (/\s/.test(t)) return true;
  const host = t.split(/[/?#]/)[0]!;
  return !host.includes(".") && !/^localhost(:\d+)?$/i.test(host) && !/^\[[0-9a-f:]+\]/i.test(host);
}

/** Accepts what a browser address bar accepts: search text becomes a web search; adds https:// when the scheme is missing. */
export function normalizeUrlInput(raw: string): string {
  const t = (raw ?? "").trim();
  if (!t) return t;
  if (looksLikeSearch(t)) return braveConfigured() && !process.env.SEARCH_URL ? searchPageUrl(t) : searchUrlPrefix() + encodeURIComponent(t);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^(about|data|javascript|mailto|file):/i.test(t)) return t;
  return "https://" + t;
}

/**
 * Static checks on a user- or agent-supplied URL (no network). Any public http(s) site is allowed.
 * The only rule kept: no loopback / private-network / cloud-metadata hosts, so a typed URL cannot read
 * data from inside the server that runs the browser.
 */
export function checkUrlSyntax(raw: string): UrlCheck {
  if (typeof raw !== "string" || raw.length > 4096) return { ok: false, reason: "URL too long" };
  let url: URL;
  try {
    url = new URL(normalizeUrlInput(raw));
  } catch {
    return { ok: false, reason: "Not a valid URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: "Only http(s) URLs can be opened" };
  const host = url.hostname.toLowerCase();
  if (host === FIXTURE_HOST || host === SEARCH_HOST) return { ok: true, url, fixture: true }; // virtual hosts served by us
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) return isPrivateIP(bare) ? { ok: false, reason: "Private-network addresses are blocked" } : { ok: true, url, fixture: false };
  if (!host.includes(".") || /\.(local|localhost|internal|invalid|test|home|lan|corp)$/.test(host) || host === "localhost") {
    return { ok: false, reason: "Private-network hostnames are blocked" };
  }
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
