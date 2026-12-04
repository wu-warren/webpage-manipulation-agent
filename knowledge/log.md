# Change history

## 2026-12-04
* **Fix (teammate reports)**: "Too many sessions this hour" came from a hard-coded 20 page-opens/hour per user; now `RATE_LIMIT_SESSIONS_PER_HOUR` (default 1000). Run limits raised to 500/hour and 20000/day; concurrent browser contexts to 20 (server) / 50 (local), max 500. The "round limit (8) … rolled back" report on the article page ("remove the ads. Move the pop up to the bottom") came from the old deployed code; with current code it ends `verified` in 4 tool calls / 13 s (live Parley).
* **Known limit**: sites behind bot protection (e.g. sephora.com, Akamai) return their own "Access Denied" page to the automated browser. Not worked around.
* **Create**: address bar treats non-URL text as a search (`SEARCH_URL`; default switched to Google at the owner's request, who accepts solving its CAPTCHA by hand). Tested 2026-12-04 with headless Chromium: Google, DuckDuckGo, Brave, Startpage, Mojeek and Ecosia returned CAPTCHA/403/challenge pages; Bing loaded results but kept them `visibility:hidden`. Disguising the browser to pass these checks was not done. Pages now also wait up to 2.5 s for network idle after navigation so client-rendered content is in the screenshot.
* **Decision (owner request)**: removed all content guardrails; the only limit is technical ability. Removed the domain allowlist, protected regions, price/label filters, CSS allowlist, contrast guard and automatic source-unchanged rollback. Kept the private-network/metadata block, session ownership, rate limits and the undo journal. Budgets raised to 25 rounds / 80 tool calls / 240 s.
* **Create**: new tools `replace_text` (cross-node, whitespace/quote/dash tolerant, regex), `set_text`, `set_html`, `insert_html`, `remove_elements`, `set_attributes`, `add_css`, `read_text`, `run_script`, `click`, `type_text`, `press_key`, `scroll`, `navigate`, `go_back`, `go_forward`, `reload`, `wait`. All DOM edits are journaled and undoable; scripts, input and navigation are not.
* **Create**: browser-style UI (tab, back/forward/reload, address bar, click and typing forwarded to the remote page) with a 300px chat sidebar; default page is Wikipedia; fixture picker removed. New routes `/api/session/[id]/navigate` and `/input`.
* **Fix**: forwarded clicks missed on Wikipedia because `scroll-behavior:smooth` moved the page under the click; scrolling is now `behavior:"instant"`.
* **Verify**: live Parley gpt-5.6-luna on en.wikipedia.org/wiki/Alan_Turing: text replacement `verified` (5 tools, 15 s), click to Bletchley Park + inserted banner `verified` (6 tools, 17 s), page-wide dark mode `verified` (5 tools, 32 s; the model's first two add_css calls had malformed JSON and it recovered). Unit 52/52 and browser 29/29 tests pass; lint, typecheck and build pass.

## 2026-12-03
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
