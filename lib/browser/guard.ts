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

/**
 * Runs in every document before page scripts. With the live view a person can click and type in the
 * page, so form submissions are stopped here: only GET forms that look like a site search may submit.
 * Links with target=_blank open in the same tab (popups are closed below). A hostile page can work around
 * this script; the route handler below independently aborts every non-GET navigation (classic POST forms).
 */
export const FORM_GUARD_SCRIPT = `(() => {
  if (window.__wmaFormGuard) return;
  Object.defineProperty(window, "__wmaFormGuard", { value: true });
  const SEARCH_NAME = /^(q|query|search|search_query|s|k|kw|keyword|keywords|term|terms|text|wd)$/i;
  function allowed(form, submitter) {
    try {
      const method = String((submitter && submitter.getAttribute && submitter.getAttribute("formmethod")) || form.method || "get").toLowerCase();
      if (method !== "get") return false;
      if (form.querySelector("input[type=password], input[type=file], input[type=email], input[type=tel], textarea")) return false;
      if (form.getAttribute("role") === "search" || form.closest("[role=search]") || form.querySelector("input[type=search]")) return true;
      if (/search/i.test((form.getAttribute("action") || "") + " " + form.id + " " + form.className)) return true;
      return Array.from(form.elements).some((el) => el.name && el.type !== "hidden" && SEARCH_NAME.test(el.name));
    } catch (e) {
      return false;
    }
  }
  window.addEventListener("submit", (e) => {
    const f = e.target;
    if (!(f instanceof HTMLFormElement) || !allowed(f, e.submitter)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  const P = HTMLFormElement.prototype;
  const nativeSubmit = P.submit;
  P.submit = function () {
    if (allowed(this, null)) return nativeSubmit.call(this);
  };
  document.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[target]") : null;
    if (a && a.target !== "_self") a.target = "_self";
  }, true);
})();`;

export async function installGuard(context: BrowserContext, opts: GuardOptions, stats: GuardStats) {
  await context.addInitScript({ content: FORM_GUARD_SCRIPT });
  await context.route("**/*", async (route) => {
    const req = route.request();
    const isNav = req.isNavigationRequest();
    if (isNav && req.method() !== "GET") {
      // form POSTs (and any other non-GET navigation) would send data to the site: never allowed
      if (stats.blocked.length < 50) stats.blocked.push({ url: req.url().split("?")[0]!.slice(0, 200), reason: "non-GET navigation (form submission)" });
      return route.abort("blockedbyclient");
    }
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
