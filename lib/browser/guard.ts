// Egress policy enforced on the browser context itself (every request, redirect hop, frame, popup).
import type { BrowserContext, Route } from "playwright-core";
import { FIXTURE_HOST, hostAllowed, hostResolvesPublic, isPrivateIP } from "../security/urls";
import { FIXTURES } from "../fixtures/fixtures.generated";
import { isIP } from "node:net";

export interface GuardStats { blocked: { url: string; reason: string }[]; killed?: boolean }

export interface GuardOptions { approvedDomains: string[]; allowFixtures: boolean }

function fixtureResponse(route: Route, pathname: string) {
  const key = pathname.replace(/^\//, "");
  const html = /^(dev|heldout|blind)\/[a-z0-9-]+\.html$/.test(key) ? FIXTURES[key] : undefined;
  if (!html) return route.fulfill({ status: 404, contentType: "text/plain", body: "fixture not found" });
  return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html, headers: { "Cache-Control": "no-store" } });
}

export async function decide(rawUrl: string, isNav: boolean, opts: GuardOptions): Promise<{ allow: true } | { allow: false; reason: string } | { fixture: string }> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { allow: false, reason: "unparseable" };
  }
  if (u.protocol === "data:" || u.protocol === "blob:") return isNav ? { allow: false, reason: "data/blob navigation" } : { allow: true };
  if (u.protocol !== "https:" && u.protocol !== "http:") return { allow: false, reason: `scheme ${u.protocol}` };
  const host = u.hostname.toLowerCase();
  if (host === FIXTURE_HOST) return opts.allowFixtures ? { fixture: u.pathname } : { allow: false, reason: "fixtures disabled" };
  if (u.protocol === "http:") return { allow: false, reason: "plain http" };
  if (u.username || u.password) return { allow: false, reason: "credentials in URL" };
  if (u.port && u.port !== "443") return { allow: false, reason: "non-standard port" };
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) return isPrivateIP(bare) ? { allow: false, reason: "private IP" } : isNav ? { allow: false, reason: "IP navigation" } : { allow: true };
  if (isNav && !hostAllowed(host, opts.approvedDomains)) return { allow: false, reason: "navigation outside allowlist" };
  if (!(await hostResolvesPublic(host))) return { allow: false, reason: "host resolves to non-public address" };
  return { allow: true };
}

export async function installGuard(context: BrowserContext, opts: GuardOptions, stats: GuardStats) {
  await context.route("**/*", async (route) => {
    const req = route.request();
    const isNav = req.isNavigationRequest();
    const d = await decide(req.url(), isNav, opts);
    if ("fixture" in d) return fixtureResponse(route, d.fixture);
    if (!d.allow) {
      if (stats.blocked.length < 50) stats.blocked.push({ url: req.url().split("?")[0]!.slice(0, 200), reason: d.reason });
      return route.abort("blockedbyclient");
    }
    return route.continue();
  });
  // Second line of defense against DNS rebinding: the route check above resolves DNS itself, but Chromium
  // resolves again. serverAddr() is the IP the browser actually connected to; if any response came from a
  // private address, the whole session is killed (its page may already hold that response).
  context.on("response", (res) => {
    res
      .serverAddr()
      .then((addr) => {
        if (addr && isPrivateIP(addr.ipAddress.replace(/^\[|\]$/g, ""))) {
          if (stats.blocked.length < 50) stats.blocked.push({ url: res.url().split("?")[0]!.slice(0, 200), reason: "connected to private IP (rebinding?) - session closed" });
          stats.killed = true;
          context.close().catch(() => {});
        }
      })
      .catch(() => {});
  });
  // WebSockets are not needed for read-and-transform and are a common exfiltration/SSRF channel.
  await context.routeWebSocket(/.*/, (ws) => ws.close({ code: 1008, reason: "blocked by policy" }));
  context.on("page", (p) => {
    // popups / new windows are closed immediately; only the first page is used
    if (context.pages().length > 1) p.close().catch(() => {});
  });
}
