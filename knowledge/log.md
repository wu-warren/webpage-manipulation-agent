# Change history

## 2026-12-03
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
