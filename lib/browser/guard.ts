// Egress policy enforced on the browser context itself. Any public site is allowed; the only block is
// loopback/private-network/metadata addresses (protects the machine running the browser).
import type { BrowserContext, Route } from "playwright-core";
import { FIXTURE_HOST, hostResolvesPublic, isPrivateIP } from "../security/urls";
import { FIXTURES } from "../fixtures/fixtures.generated";
import { SEARCH_HOST, searchPageHtml } from "../search/brave";
import { isIP } from "node:net";

export interface GuardStats { blocked: { url: string; reason: string }[]; killed?: boolean }

export interface GuardOptions { allowFixtures: boolean }

function fixtureResponse(route: Route, pathname: string) {
  const key = pathname.replace(/^\//, "");
  const html = /^(dev|heldout|blind)\/[a-z0-9-]+\.html$/.test(key) ? FIXTURES[key] : undefined;
  if (!html) return route.fulfill({ status: 404, contentType: "text/plain", body: "fixture not found" });
  return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html, headers: { "Cache-Control": "no-store" } });
}

export async function decide(rawUrl: string, isNav: boolean, opts: GuardOptions): Promise<{ allow: true } | { allow: false; reason: string } | { fixture: string } | { search: string }> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { allow: false, reason: "unparseable" };
  }
  if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "about:") return { allow: true };
  if (u.protocol !== "https:" && u.protocol !== "http:" && u.protocol !== "wss:" && u.protocol !== "ws:") return { allow: false, reason: `scheme ${u.protocol}` };
  const host = u.hostname.toLowerCase();
  if (host === FIXTURE_HOST) return opts.allowFixtures ? { fixture: u.pathname } : { allow: false, reason: "fixtures disabled" };
  if (host === SEARCH_HOST) return { search: u.href };
  void isNav;
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) return isPrivateIP(bare) ? { allow: false, reason: "private IP" } : { allow: true };
  if (!(await hostResolvesPublic(host))) return { allow: false, reason: "host resolves to non-public address" };
  return { allow: true };
}

/**
 * Runs in every document before page scripts: links with target=_blank open in the same tab, because the
 * view shows a single tab. Forms submit normally (GET and POST), like in a regular browser.
 */
export const FORM_GUARD_SCRIPT = `(() => {
  if (window.__wmaTabGuard) return;
  Object.defineProperty(window, "__wmaTabGuard", { value: true });
  document.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[target]") : null;
    if (a && a.target !== "_self") a.target = "_self";
  }, true);
})();`;

// Network-level ad/popup blocking, switched on per browser context by block_ads. Requests to these
// hosts (and their subdomains) are aborted, so late popups (timed "subscribe" walls, ad overlays,
// push-notification prompts) never load at all. Page navigations are never blocked.
const AD_HOST_SUFFIXES = [
  "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com", "googletagservices.com",
  "amazon-adsystem.com", "adnxs.com", "taboola.com", "outbrain.com", "criteo.com", "criteo.net", "pubmatic.com",
  "rubiconproject.com", "openx.net", "teads.tv", "casalemedia.com", "indexww.com", "smartadserver.com", "adsrvr.org",
  "moatads.com", "3lift.com", "sharethrough.com", "yieldmo.com", "media.net", "connatix.com", "primis.tech", "aniview.com",
  "zephr.com", "onesignal.com", "optinmonster.com", "privy.com", "wisepops.com", "poptin.com", "justuno.com", "sumo.com",
  "pushnami.com", "popads.net", "propellerads.com", "mgid.com", "revcontent.com", "adthrive.com", "mediavine.com",
];
const adBlocked = new WeakSet<BrowserContext>();
export function enableNetworkAdBlock(context: BrowserContext) {
  adBlocked.add(context);
}
export function isAdHost(rawUrl: string): boolean {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return AD_HOST_SUFFIXES.some((d) => host === d || host.endsWith("." + d));
}

export async function installGuard(context: BrowserContext, opts: GuardOptions, stats: GuardStats) {
  await context.addInitScript({ content: FORM_GUARD_SCRIPT });
  await context.route("**/*", async (route) => {
    const req = route.request();
    const isNav = req.isNavigationRequest();
    if (!isNav && adBlocked.has(context) && isAdHost(req.url())) return route.abort("blockedbyclient");
    const d = await decide(req.url(), isNav, opts);
    if ("fixture" in d) return fixtureResponse(route, d.fixture);
    if ("search" in d) {
      if (!isNav) return route.fulfill({ status: 404, contentType: "text/plain", body: "" });
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: await searchPageHtml(d.search), headers: { "Cache-Control": "no-store" } });
    }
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
  // WebSockets: allowed to public hosts, same private-network rule as HTTP.
  await context.routeWebSocket(/.*/, async (ws) => {
    const d = await decide(ws.url(), false, opts);
    if ("allow" in d && d.allow) ws.connectToServer();
    else ws.close({ code: 1008, reason: "blocked: private network" });
  });
  // New windows / target=_blank: open in the single visible tab instead.
  context.on("page", (p) => {
    const first = context.pages()[0];
    if (!first || first === p) return;
    p.waitForLoadState("domcontentloaded", { timeout: 10_000 })
      .catch(() => {})
      .then(() => {
        const u = p.url();
        p.close().catch(() => {});
        if (!u || !/^https?:/.test(u)) return;
        void decide(u, true, opts).then((d) => {
          if (!("allow" in d) || d.allow) first.goto(u, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
        });
      });
  });
}
