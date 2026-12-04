# Change history

## 2026-12-03
* **Create**: interactive live view (branch `live-browser`). Frames via CDP screencast over Server-Sent Events (`GET /api/session/[id]/live`), input via `POST /api/session/[id]/input`, replayed with Playwright mouse/keyboard. UI: live surface with click, scroll and typing; screenshot fallback.
* **Decision**: SSE + POST instead of the planned custom Node server with WebSockets. Same live result, but no new entrypoint or Dockerfile change, and every input request reuses the existing ownership, Origin, schema and lock checks. Needs `Cache-Control: no-transform` so compression does not buffer the stream (verified on `next start`).
* **Decision**: proposed owner rules adopted as defaults, still to confirm with the owner: typing into password, card/sensitive, file and embedded-frame fields is blocked; form submits are stopped (GET site-search forms allowed); non-GET navigations are aborted at egress; navigating to a new document discards earlier agent edits, and the person is told.
* **Fix**: after a page navigated to another allowed URL, the session kept the old URL and title, so exports and recipe titles named the wrong page. `syncDocument` (on status, run and undo) now records the new page, and marks edits undone when the document changed.
* **Verify**: `tests/browser/live.test.ts` 10/10 (input, blocked fields, blocked submits, search allowed, target=_blank, blocked link, navigation and reload discard edits, lock, ownership, stream). Full suite: unit 57/57, browser 36/36. Production build smoke: frames arrive incrementally, scroll produces new frames, cross-origin input gets 403. Manual check in local dev (mock planner): live agent edits, clicks, typing, password block, blocked submit, link navigation then a verified run on the new page.
* **Eval**: mock held-out rerun after these changes: 11/12, same as before (H01 is the known mock phrase-parsing failure). Not held-out; pipeline evidence only.
* **Decision**: default runtime model switched to gpt-5.6-luna, the cheapest GPT-5.6 tier (~$0.20/$1.20 per 1M tokens per third-party pricing pages). Verified on 3 demo fixtures locally, then deployed via `az containerapp update --set-env-vars`.
* **Verify**: Parley lists 48 models via GET /models. Full agent runs `verified` with claude-sonnet-5-5 and gpt-5.5 (in addition to gpt-5.4-mini); gemini-3.5-flash passed the smoke test.
* **Fix**: OpenAI reasoning models (gpt-5.5) reject temperature=0/max_tokens. The provider now retries once with max_completion_tokens (remembered per model), and 400 errors include Parley's message.
* **Verify**: first Azure deploy via GitHub Actions succeeded; public URL healthy. Real Parley runs verified on fixture A (11.9 s) and bbc.com (15.8 s); the metadata IP URL was refused. The OIDC subject needed GitHub's new ID-based format.
* **Decision**: HF now requires PRO for any Docker Space (personal accounts too), so hosting moved to Azure Container Apps on Azure for Students ($100, no card). GitHub Actions builds the image (ACR Tasks are blocked on student subscriptions) and deploys via OIDC. The environment must be WorkloadProfiles mode, because Express lacks managed identity. The HF workflow was removed.
* **Decision**: HF org-owned Docker Spaces need a paid plan, so the Space is on a personal account (wuwarren). Teammates deploy by pushing to GitHub `main`; a GitHub Action uploads HEAD to the Space (`scripts/deploy-hf-space.sh`).
* **Verify**: Parley live: https://parley.api.mit.edu/v1, gpt-5.4-mini, OpenAI chat/completions with native tools (anthropic style 404s).
* **Fix**: union tool schemas (add_labels, reorder_group, filter_group) emitted top-level anyOf, which Parley/OpenAI reject (HTTP 400). They are now flattened to one object, and zod still validates the exact union.
* **Fix**: an explicit `verify` after intended edits falsely failed protected_visible (main-text fingerprint). A failed final verify now downgrades the run to `partial`.
* **Decision**: owner enabled `APPROVED_DOMAINS=*` for the public demo; added a serverAddr rebinding kill switch (see security/threat-model.md).
* **Create**: `compare_unit_prices` composite tool (extract→calc→label/table→sort in one verified call); table output survives re-rendering lists. Found by simulating LLM latency (1.5 s/round) on `heldout/rerender.html`: granular tools hit stale refs; end-of-run check correctly rolled back.
* **Fix**: real-page probes (Wikipedia, books.toscrape.com) showed card `<article>`s taken as main content and nav lists outranking product grids; both fixed.
* **Create**: `scripts/parley-smoke.ts` live check (auth, completion, tool call, continuation; `--probe` for wire format).
* **Decision**: Avoid paid Browserbase — add `APP_MODE=server` (single always-on container with in-process Chromium and in-memory store) and a Dockerfile for free Hugging Face Spaces hosting. Upstash only needed for multi-instance.
* **Create**: Parley JSON-action fallback (`PARLEY_TOOL_MODE=json`), `/api/health`, browser-session cap + idle sweeper, origin pinning via `PUBLIC_ORIGIN`.
* **Create**: Implemented vertical slice — in-page runtime, typed tools, auto-verification with rollback, undo journal, agent loop, Parley provider (configurable wire format), MOCK planner, session API, UI, OKF parser/retrieval/export/import.
* **Decision**: Model never handles raw numbers — datasets/calcs are server-side and referenced by id; free-text labels cannot state prices.
* **Decision**: Screenshot preview instead of Browserbase live view (live view is interactive and bypasses navigation policy).
* **Decision**: Parley protocol unknown (docs require MIT login) → `PARLEY_API_STYLE` must be set explicitly; no silent fallback to mock.
* **Fix**: quantity extraction ignored elements without class/id; style undo left empty `style=""`; overlays with inputs were wrongly soft-protected; blocked page navigation left a dead session (now restored on next run); hidden prices were extractable.
* **Eval**: mock held-out baseline 6/12 → 11/12 after fixes; blind set (8) created and reserved for first Parley run.
* Initialized planning bundle and starter recipe.
