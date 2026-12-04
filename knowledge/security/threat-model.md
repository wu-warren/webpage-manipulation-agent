---
type: Threat Model
title: Security controls and red-team evidence
description: What is enforced where, what was tested, and what remains open.
tags: [security, red-team, ssrf, prompt-injection, privacy]
x-wma-status: implemented
---

# Controls (enforced in code)

| Threat | Control | Test |
|---|---|---|
| SSRF via user URL | https only, no creds/ports/IP literals/internal TLDs, allowlist, DNS all-public, final URL re-check | `tests/unit/security.test.ts` |
| SSRF/exfil from page JS | context route guard on every request (nav allowlist; private/metadata IP block), WebSockets closed, popups closed, downloads denied, service workers blocked | `tests/browser/security.test.ts` (hostile fixture) |
| Prompt injection | untrusted-data delimiting; no code/navigation/click tools; protected content; label filter; computed values only via calcId; hidden text not extracted | blind B06, held-out H11, unit label tests |
| Price/fact falsification | no text-edit tool; label filter rejects prices/discounts/"free"; refuse path | B08, unit tests |
| Cross-user access | signed HttpOnly SameSite=Strict cookie; 404 on foreign sessions; origin check on writes | `tests/browser/service.test.ts`, curl smoke |
| Races / duplicates | KV lock per session (409 busy); requestId idempotency (409 duplicate) | service test |
| Cost blow-up | rounds/tool-call/time/repair caps; per-owner, per-IP, global daily caps; 4K instruction cap; 50 KB observation cap; kill switch | service test, oversized-DOM test |
| Secret leakage | env only server-side; errors name variables not values; provider handles/runtime key never sent to client; logs avoid URLs with queries | unit test (Parley config), service test |
| Live view: person types secrets or submits data | input replayed only through `POST …/input` (owner cookie, Origin check, zod schema: normalized pointer coords, single printable chars or 13 named keys, ≤60 events); typing blocked when focus is a password, file, card/CVV/IBAN/OTP-like or embedded-frame field; submit events stopped in the page unless the form is a GET site search; every non-GET navigation aborted at egress; target=_blank opens in the same tab | `tests/browser/live.test.ts` |
| Live view: input races the agent | input takes the session lock (409 busy during runs); the UI drains queued input before starting a run | `tests/browser/live.test.ts` |
| Live view: stale edits after navigation | `syncDocument` on status, run and undo: new document ⇒ earlier edits marked undone and the person is told; disallowed or error page ⇒ original URL reloaded | `tests/browser/live.test.ts` |
| Live view: frame stream leakage | SSE stream requires the owner cookie (SameSite=Strict); one viewer per session; stream ends on expiry | `tests/browser/live.test.ts` |

# Known gaps

* DNS rebinding between our lookup and Chromium's own resolution is not fully closed.
* With Browserbase, Playwright routes exist only while a request is connected; idle-time page script navigation is caught on the next request (page restored) and provider Navigation Policies are recommended.
* Page scripts can find the runtime property via `Object.getOwnPropertyNames(window)`; the key prevents collisions, not a determined hostile page.
* Visible-but-tiny text (1px) can still reach the model as data; it cannot grant capabilities.
* Live view: a click handler that sends data with `fetch`/XHR (no form submit event) is not blocked. The session is anonymous (no logins: password typing is blocked), so the exposure is what an anonymous visitor can do, such as adding to a guest cart.
* Live view: the focused-field check and the form guard run in the page's main world, so a hostile page can defeat them for its own fields. They protect the person from typing secrets, not the page from itself. The egress abort of non-GET navigations does not depend on page cooperation.
* Live view: frames are rate-limited to about 10 per second and show the viewport only; the full-page screenshot is the fallback.

## Any-public-site mode (`APPROVED_DOMAINS=*`), decided 2026-12-03

The project owner chose to open the public demo to any public https site. This departs from the CLAUDE.md default of a reviewed allowlist.

**Still enforced:**
- every request's host must resolve only to public IPs;
- no IP literals, internal names, credentials or non-443 ports;
- https only;
- WebSockets, popups, downloads and service workers are blocked.

**Added for this mode:** after each response, the IP the browser actually connected to (`serverAddr`) is checked. A private address kills the whole browser context.

**Residual risk:**
- DNS rebinding can still deliver one private response before the kill.
- The demo acts as a general-purpose browser running from the host's IP.
- Extra model spend is bounded by the rate limits.

The kill path is untested, because rebinding can't be simulated locally.
