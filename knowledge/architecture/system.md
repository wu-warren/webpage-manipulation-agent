---
type: Architecture
title: Remote browser architecture
description: Serverless app orchestrating an isolated Chromium page through fixed in-page tools.
tags: [architecture, browser, deployment]
sources:
  - resource: https://docs.browserbase.com/integrations/vercel/quickstart
    id: browserbase
  - resource: https://docs.browserbase.com/features/keep-alive
    id: bb-keepalive
x-wma-status: implemented
---

Next.js route handlers (Node runtime) own all credentials. Three modes (`APP_MODE`): `local` (dev), `server` (exactly one always-on public container — the free Hugging Face Spaces deployment), `production` (serverless + Browserbase + Upstash). `lib/browser/` has two adapters behind one interface:

- **local** — Playwright Chromium held in process memory, one BrowserContext per session, capped (`MAX_BROWSER_SESSIONS`) and swept when idle. Used in `local` and `server` modes; refuses to run on Vercel.
- **browserbase** — `@browserbasehq/sdk` creates a `keepAlive` session; each request reconnects over CDP with `playwright-core`, re-installs the egress guard, runs, and disconnects without ending the session[^bb-keepalive]. Not verified against a live account yet.

State: session records, transactions, OKF run records, locks, idempotency keys and rate counters live in the KV store (`lib/store`): Upstash REST in production, in-memory for local only. DOM state, element refs and the undo journal live inside the page runtime (`lib/runtime/page-runtime.src.ts`), reachable through a per-session secret property name.

Run flow: `prepareRun` (ownership, idempotency, budget, recipe retrieval) → `executeRun` (lock, `syncDocument`: record navigation or restore a disallowed page, `runAgent`) → record transaction + OKF run → save sanitized recipe for reuse. The agent's final status is computed from verified tool outcomes and an end-of-run `step_status` check, never from model text.

Preview is the **live view** (`lib/session/live.ts`, added 2026-12-03): CDP `Page.startScreencast` frames streamed as Server-Sent Events from `GET /api/session/[id]/live`, and pointer/wheel/key input sent back as small batches to `POST /api/session/[id]/input`, replayed with Playwright `page.mouse`/`page.keyboard`. It uses ordinary route handlers (no custom server or WebSocket upgrade), so ownership, Origin and lock checks are the same as every other route, and the deployment entrypoint is unchanged. The person browses inside the same egress guard as the agent; Browserbase's own live-view URL is still never exposed (it would bypass the navigation policy). Adapters without `live()` (Browserbase) fall back to real screenshots. See the [threat model](../security/threat-model.md) for the input rules.

MIT Parley is the runtime model provider. Its protocol could not be read (docs behind MIT login), so `PARLEY_API_STYLE` selects OpenAI-style or Anthropic-style wire format explicitly; the base URL must be https on an mit.edu host.

See [tool contract](../tools/contracts.md), [threat model](../security/threat-model.md) and [acceptance tests](../evals/acceptance.md).

[^bb-keepalive]: keepAlive requires a paid Browserbase plan; without it a disconnect ends the session and the app reports the session ended.
