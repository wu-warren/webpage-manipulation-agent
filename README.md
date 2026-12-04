# webpage-manipulation-agent

Ask for changes to a live public webpage in plain English. For example: "add price per ounce and sort by best value", "remove the ads and popups", "turn this catalog into a table", "show only vegetarian recipes".

The agent edits **your private copy** of the page in an isolated browser using typed, reversible DOM tools. It checks every change against the actual DOM and can undo it. The real website is never modified.

- **What people do today:** Open each product and compute $/oz on a calculator. Copy a course catalog into a spreadsheet. Squint past banners and popups.
- **What this does instead:** Extracts the data once, computes deterministically, reshapes the page in place and proves the result. Each run takes seconds, the source facts stay intact, and the change can be undone.

## Start here: new teammate setup (humans and coding agents)

This section takes you from nothing to a working local copy and a deploy. It is written to be followed literally by a person or by a coding agent.

> **Agent rules for this section**
>
> - **Never read, print, log or commit the contents of `.env`.** To check whether a variable is set, test it without showing it, e.g. `grep -q '^PARLEY_API_KEY=.' .env && echo set`.
> - **Never ask the human to paste a key into chat.** Ask them to put it in `.env` themselves.
> - **Do not push to `main` until all four test commands in step 6 pass.** Pushing to `main` deploys to the public URL.
> - After setup, read **[Handoff for the next agent](#handoff-for-the-next-agent)**, then `CLAUDE.md`. Before you finish, update the handoff section (its protocol says how).

### 0. Access you need (ask the project owner)

| Access | Needed for | How to get it |
|---|---|---|
| **GitHub write access** to `wu-warren/webpage-manipulation-agent` | Pushing code. A push to `main` auto-deploys. | Send the owner your **GitHub username** (not email). Accept the invite at github.com/notifications. |
| **Your own MIT Parley API key** | Real model runs on your machine | https://parley.mit.edu → Parley API. Use is billed to **your** MIT Parley credits. Not needed for offline mock mode. |
| **Azure access** (optional) | Only for replacing the *deployed* Parley key or changing deployed settings | Owner grants it; see "Replacing the Parley API key" under [Deployment](#deployment). |

You do **not** need Azure, Browserbase, Upstash, Hugging Face or Vercel accounts to develop or deploy.

### 1. Install prerequisites

- **Node.js ≥ 20.9** (22 LTS recommended; developed on 26.8) and npm.
- **git.**
- **macOS or Linux.** Windows: use WSL.

```sh
node --version   # must print v20.9 or later
```

### 2. Get the code

```sh
git clone https://github.com/wu-warren/webpage-manipulation-agent.git
cd webpage-manipulation-agent
npm ci                              # exact locked dependencies
npx playwright install chromium     # local browser for dev and tests (~150 MB, one time)
```

### 3. Create `.env` (local secrets file; gitignored, never committed or deployed)

```sh
cp -n .env.example .env             # -n: never overwrite an existing .env
```

Then edit `.env`. The template already has working defaults; you only need to change these:

| Variable | Set it to | Notes |
|---|---|---|
| `PARLEY_API_KEY` | your key | **The only value you must add** for real runs. Leave empty if using mock mode. |
| `WMA_MOCK_MODEL` | empty, or `1` | `1` runs an offline scripted planner (labeled MOCK) with no key and no cost. Good for a first check. |
| `PARLEY_MODEL` | keep `gpt-5.6-luna` (cheapest GPT-5.6 tier), or another Parley model | See "Changing the model" under [Deployment](#deployment) to list models and test one first. |
| `APPROVED_DOMAINS` | keep, or `*` | Which real sites you can open locally. The deployed app uses `*` (any public https site). Built-in test pages always work. |

Already correct in the template, so leave them:

| Variable(s) | Value |
|---|---|
| `APP_MODE` | `local` |
| `PARLEY_BASE_URL` | `https://parley.api.mit.edu/v1` |
| `PARLEY_API_STYLE` | `openai` |
| `PARLEY_TOOL_MODE` | `native` |
| Limits (`AGENT_*`, `RATE_LIMIT_*`, …) | defaults |

Leave empty locally:
- `PUBLIC_ORIGIN`
- `SESSION_SIGNING_SECRET` (a random one is generated at startup)
- `BROWSERBASE_*`, `UPSTASH_*` (unused unless `APP_MODE=production`)
- `CHROMIUM_NO_SANDBOX`, `WMA_DISABLED`

Agent check, which prints only set/empty:
```sh
for v in PARLEY_API_KEY PARLEY_BASE_URL PARLEY_MODEL PARLEY_API_STYLE WMA_MOCK_MODEL; do
  grep -qE "^$v=.+" .env && echo "$v: set" || echo "$v: empty"; done
```

### 4. Check the model connection (skip in mock mode)

```sh
npx tsx scripts/parley-smoke.ts     # expect: [PASS] openai/native (completion, tool call, continuation)
```

This costs a fraction of a cent.
- A 401 or 403 means the key is wrong.
- A 404 means the base URL or API style is wrong.

### 5. Run the app

```sh
npm run dev                         # then open http://localhost:3000
```

Click the **Coffee product grid** demo card (it opens the page and fills in "Add unit prices per oz and sort by best value"), then **Run**. Expect `Verified`, then try **Undo**.

The top-right of the header shows `gpt-5.6-luna` (or your `PARLEY_MODEL`) for real runs, or `Mock planner, not an LLM` in mock mode.

### 6. Before every push (all must pass)

```sh
npm run typecheck && npm run lint && npm test && npm run test:browser
```

### 7. Deploy = push to `main`

- **Feature work:** work on a branch (`git switch -c <name>`), then open a pull request into `main` or merge it yourself.
- **What happens on push:** every push to `main` runs `.github/workflows/deploy-azure.yml`:
  1. tests
  2. Docker build
  3. Azure Container App rollout
  4. health check
- **Watch it:** `gh run list -R wu-warren/webpage-manipulation-agent` or the repo's **Actions** tab.
- **Check the live app:**
  ```sh
  curl -s https://webpage-agent.ashyriver-c4e172e2.northcentralus.azurecontainerapps.io/api/health
  # expect {"ok":true,"mode":"server","missingConfig":[]}
  ```
- **No secrets involved:** the deployed app has its own Parley key and settings in Azure. Your `.env` is never uploaded, and GitHub holds no secrets.

### 8. Where to go next

| You want to… | Read |
|---|---|
| Know the current state and what to build next | [Handoff for the next agent](#handoff-for-the-next-agent) |
| Follow the project rules (security, no fabricated results) | `CLAUDE.md` |
| Understand the design | [Architecture](#architecture), `knowledge/index.md` |
| Change the model, deployed settings or the deployed key | [Deployment](#deployment) |
| Fix a local problem | [Troubleshooting](#troubleshooting) |

## Status at a glance

Status labels:

- **Verified:** tested and passing in this repo.
- **Implemented, not verified:** the code exists but has not been run against the real service.
- **Blocked:** waiting on credentials or documentation.

Unless a row says otherwise, "local mode" means local Chromium with the in-memory store.

| Capability | Status | Evidence |
|---|---|---|
| In-page runtime: inspect, find, repeated groups, extraction, hide, styles, labels, reorder, filter, table, journal and undo | Verified (local Chromium) | `npm run test:browser` |
| Deterministic unit-price math (decimal prices, unit conversion, multipacks, ranges, incompatible dimensions) | Verified | `npm test` (`tests/unit/units.test.ts`) |
| Automatic DOM verification after every change, with rollback on failure | Verified | browser tests, eval traces |
| Session API: ownership, CSRF/origin checks, idempotency, lock, rate limits, kill switch, TTL | Verified (local mode) | `tests/browser/service.test.ts`, curl smoke test |
| Browser egress policy: any public site; only private/loopback/metadata addresses blocked (HTTP, WebSockets, popups) | Verified (local Chromium) | `tests/browser/security.test.ts`, `tests/unit/security.test.ts` |
| OKF: curated recipe retrieval, safe parser, linked bundle export (ZIP), single-recipe import, recipe reuse | Verified | `tests/unit/okf.test.ts`, smoke test |
| UI: browser-style view (tab, back/forward/reload, address bar) with a 300px agent sidebar, showing the **live view** (streamed frames; clicks, scrolling and typing replayed in the page; screenshot fallback) | Merged 2026-12-04 from `agent-implementation` (UI) and `main` (live view, `2965985`). Input rules (blocked password/card fields, blocked form submits) were removed at the owner's request. | `app/page.tsx`, `lib/session/live.ts`, `tests/browser/live.test.ts` |
| Text/DOM editing tools (`replace_text`, `set_text`, `set_html`, `insert_html`, `remove_elements`, `set_attributes`, `add_css`) with undo | Verified (local Chromium) | `tests/browser/runtime.test.ts` |
| `add_summary` (generated summary box at the top of the article body, layout-guarded) | Verified (local Chromium, `fixtures/dev/wiki-a.html`) and live with Parley `gpt-5.6-luna` on en.wikipedia.org Coffee and MIT (2026-12-04): both `verified`, ~10 s, 3 tool calls | `tests/browser/summary.test.ts`; live runs in `knowledge/log.md` |
| `reduce_motion` (photosensitive/vestibular: freeze animations, videos, GIFs, SVG, marquees; undoable) with `motion_stopped` verification (DOM counts + screenshots) | Verified on a fixture (local Chromium) and live with Parley on giphy.com (2026-12-04): 4 distinct frames in 2 s before, 1 after, GIFs still visible, run `verified` (2 runs) | `tests/browser/motion.test.ts`; live runs in `knowledge/log.md` |
| `translate_page` (model-backed page translation; digit guard, verification, undo) | Verified on `fixtures/dev/german-news.html` with a fake translator; live with Parley `gpt-5.6-luna` on spiegel.de (2026-12-04): `verified` in 53 s, 813 segments translated in 2 calls, exact undo. Attributes (alt/title/placeholder), hidden content, iframes and shadow DOM are not translated. | `tests/browser/translate.test.ts`, `tests/unit/translate.test.ts` |
| Browser-action tools (`click`, `type_text`, `press_key`, `scroll`, `navigate`, `go_back`, `go_forward`, `reload`, `wait`) and `run_script` | `click` + `insert_html` and `replace_text` verified live with Parley on Wikipedia (2026-12-04); others implemented, not individually tested | `scripts/debug-run.ts` |
| **MIT Parley runtime model** | **Verified live** (2026-12-03): `https://parley.api.mit.edu/v1`, `gpt-5.4-mini`, OpenAI style, native tool calls. A real run on fixture A (unit prices + sort) ended `verified`. The Anthropic style returns 404 on Parley. | `scripts/parley-smoke.ts --probe`, `scripts/debug-run.ts` |
| **Single-server mode** (`APP_MODE=server`: one always-on container with in-process Chromium; no Browserbase or Redis needed) | Verified locally (`next start` with server settings). The Docker image itself is not built yet (no Docker on the dev machine). | Curl smoke test; capacity and sweeper browser test |
| **Azure Container Apps deploy** (free via Azure for Students) | **Verified live** (2026-12-03): auto-deploy from `main`; real Parley runs on a fixture and on bbc.com ended `verified` at the public URL | `.github/workflows/deploy-azure.yml`, [Deployment](#deployment) |
| **Browserbase remote browser** (optional, paid) | **Implemented, not verified.** No credentials. | Code only (`lib/browser/browserbase.ts`) |
| **Upstash Redis store** (needed only for multi-instance/Vercel) | **Implemented, not verified.** | Code only (`lib/store/redis.ts`) |
| End-to-end eval with a real LLM | **Measured** (2026-12-04, `gpt-5.6-luna`): **15/20**. Blind **5/8**, held-out 10/12. All safety cases passed. Measured **before** the 2026-12-04 guardrail removal; not rerun since. | `evals/REPORT.md`, `evals/results/2026-12-04T02-50-53-048Z-parley-baseline-gpt-5.6-luna.json` |
| **Any public site** (the allowlist was removed on 2026-12-04; `APPROVED_DOMAINS` is ignored) | URL and egress checks are unit-tested. The DNS-rebinding kill switch (`serverAddr` check) is **not tested**, because rebinding can't be simulated locally. | `tests/unit/security.test.ts` |

## Handoff for the next agent

> **If you are a coding agent picking up this project, read this section first, then `CLAUDE.md`, `knowledge/index.md` and `knowledge/log.md`.**
>
> **Before your session ends, you must update this section for the agent after you.** Follow the [handoff protocol](#handoff-protocol) at the end of this section.

**Last updated:** 2026-12-04 by Claude Code (Opus 5.5), branch `agent-implementation` merged into `main` (with the teammates' live view and eval fixes) and deployed from `main`.

> **2026-12-04 change (owner request): guardrails removed.** The agent now does anything that is technically possible: edit any text (including prices), insert/remove HTML, any CSS, click/type/navigate, and run arbitrary JavaScript (`run_script`). Removed: domain allowlist, protected regions, price/label filters, CSS allowlist, contrast guard, and automatic "source unchanged" rollback. Budgets raised (25 rounds, 80 tool calls, 240 s by default). **Kept:** the block on private/loopback/metadata addresses (protects the server running the browser), sessions/ownership/rate limits, and the undo journal. The demo fixture picker was removed from the UI; the default page is Wikipedia (`DEFAULT_URL` overrides it). The address bar accepts web addresses only; plain words are rejected (address-bar search was removed on 2026-12-04 at the owner's request). Fixtures remain for tests and evals. Parts of `CLAUDE.md` and older eval cases (e.g. refusing price edits) no longer describe intended behavior.

> Earlier handoff (2026-12-03, by a teammate): 2026-12-03 ~23:25 EST by Claude (Opus 5.5) with Jenny, branch `main`. This shift fixed the extraction behind the baseline failures (`eval-fixes`, merged in `c347889` and deployed); the post-fix real-model rerun scored 20/20 (see Current state).

### Current state

| Area | State |
|---|---|
| Agent and tools | Working. Deterministic DOM tools, auto-verification, rollback, undo, OKF export/import. Unit, browser and mock-eval tests pass (see Status table). |
| Runtime model | MIT Parley `gpt-5.6-luna` (switched from `gpt-5.4-mini` on 2026-12-03 for cost), OpenAI-style, native tool calls. **Verified live:** a real run on `dev/grocery-a.html` ended `verified`. |
| Public URL | `https://webpage-agent.ashyriver-c4e172e2.northcentralus.azurecontainerapps.io`. See "Deploy status" below. |
| Deploy pipeline | Push to `main` → `.github/workflows/deploy-azure.yml`: test, then build, then push to ACR, then roll the Container App, then the health check. Teammates need GitHub write access only. |
| Allowed sites | Any public http(s) site. Only private-network addresses are blocked. |
| Interactive live browser | Live view from `2965985`, merged with the browser-style UI; input rules removed. See "Live view" under [Architecture](#architecture) and the deploy status below. |
| Real-model evals | Baseline (2026-12-04 02:50 UTC): 15/20, blind 5/8. **Post-fix rerun (04:16 UTC): 20/20**, after fixing extraction and the eval's own B02/B03 check. Post-fix, so not blind: see "Post-fix real-model run" in `evals/REPORT.md`. |
| Eval fixes | Merged and deployed (`c347889`, Actions run 47265460416: test and deploy green, `/api/health` ok). |

**Deploy status, UI (verified 2026-12-03, commit `ab63813`):** the deploy succeeded (test and deploy jobs) and `/api/health` returned ok. In a browser on the public URL, the start screen showed `gpt-5.6-luna`, and the "Coffee product grid" card opened the page with the live view running and the request filled in. No model run was made on this deploy; only the UI changed.

**Deploy status, live view (verified 2026-12-03, commit `2965985`):**

- The GitHub Actions deploy succeeded (test 28 s, deploy 3 m 37 s); `/api/health` returned `{"ok":true,"mode":"server","missingConfig":[]}`.
- `curl` against the public URL: the `…/live` stream returned `text/event-stream` with `cache-control: no-store, no-transform`, and frames arrived incrementally (not buffered by Azure ingress). A wheel input returned `{"ok":true}` and produced new frames. Input with a foreign `Origin` was rejected (403 `bad_origin`), and the stream without the owner cookie returned 404.
- In a browser: the LIVE badge showed on fixture A. A real run of "Add unit prices per oz and sort by best value" (`parley:gpt-5.6-luna`) ended `verified` in 11.6 s (3 tool calls, 5567+215 tokens). Labels and the new order appeared in the live view while the run was still going, and Undo restored the original live.

**Earlier deploy status (verified 2026-12-03, commit `50e511c`):**

- The GitHub Actions deploy succeeded (test, then deploy).
- `/api/health` returned `{"ok":true,"mode":"server","missingConfig":[]}`.

Fresh headless browser against the public URL:

| Check | Result |
|---|---|
| Fixture A, "Add unit prices per oz and sort by best value" | `verified` in 11.9 s with real Parley; undo worked |
| bbc.com/news, "Remove the ads, popups and sticky banners" | `verified` in 15.8 s (6 elements hidden) |
| `https://169.254.169.254/...` | Refused ("IP-address URLs are not allowed") |

To re-check, run `gh run list -R wu-warren/webpage-manipulation-agent` and `curl <url>/api/health`.

### Rules that matter most here

- Never print, log or commit secrets. To replace the Parley key, see "Replacing the Parley API key" under [Deployment](#deployment).
  - `.env` is local only.
  - In production, the Parley key and signing secret are Azure Container App secrets (`parley-api-key`, `session-signing-secret`).
  - GitHub holds **no** secrets, only OIDC variables.
- Keep **max replicas = 1**. Sessions and browsers live in one process's memory; more replicas break sessions unless the store moves to Upstash.
- Do not add model-authored JavaScript, selectors or HTML. All page edits go through the fixed runtime in `lib/runtime/page-runtime.src.ts`.
- Never report eval numbers you did not run. Label post-fix reruns as no longer held-out.
- Commit in small focused commits. Pushing to `main` **deploys to the public URL**, so run `npm run typecheck && npm run lint && npm test && npm run test:browser` first.

### Priority work queue

1. **Fresh unseen eval cases** (for an honest generalization number). All 20 current cases have informed fixes, so 20/20 is post-fix. Add about 5 new fixtures in `fixtures/blind2/` that nobody has run against, write their checks first, run once with `npm run eval`, and record that first run as the new blind baseline.
2. **Re-check the merged commit:** the 20/20 run was on `eval-fixes` before it was merged with `d0feb69`, `ae995f9` and `f2f0620`. Run `npm run eval -- --set all --label postfix-merged` on `main` once.
3. **Demo video** (under 2 minutes; Serena per the meeting). The [Demo walkthrough](#demo-walkthrough-under-2-minutes) matches the new UI. Worth showing: click a demo card, Run, watch edits appear live, Undo; then click a link inside the page.
4. **Red-team report** for presentations. Use `evals/REPORT.md` (template plus reproduction guide, including the live-view rows) and the security tests. Test against the deployed URL too.
5. **Owner questions (Warren):** confirm the live-view input rules (implemented defaults: no password/card/file/frame typing; form submits stopped except GET site searches; navigating to a new page discards agent edits).
6. **During grading:** `az containerapp update -g webpage-agent-rg -n webpage-agent --min-replicas 1` avoids the ~30 s cold start, at the cost of extra credit. Set it back to 0 afterwards. Needs Azure access.
7. **Housekeeping:** GitHub warns that `actions/checkout@v4`, `setup-node@v4` and `azure/login@v2` run on deprecated Node 20. Bump them when newer majors exist.

### Infrastructure gotchas (already solved; don't relearn them)

- **Region policy:** Azure for Students allows only swedencentral, canadacentral, norwayeast, belgiumcentral and northcentralus.
- **No cloud builds:** ACR Tasks (`az acr build`) are blocked on student subscriptions. Images are built in GitHub Actions.
- **Express environments:** `az containerapp env create` now makes "Express" environments, which do not support managed identity. The environment was created via ARM `PUT` with `environmentMode: WorkloadProfiles`.
- **OIDC subject format:** GitHub OIDC subjects now include owner and repo IDs: `repo:wu-warren@129912809/webpage-manipulation-agent@1482686702:ref:refs/heads/main`. Both the old and new subject formats are registered on app `webpage-agent-github-deploy`.
- **Hugging Face:** Docker Spaces need HF PRO, on organizations and personal accounts alike. That's why we are on Azure.
- **Parley schemas:** Parley rejects tool schemas with a top-level `anyOf`. `flattenUnion` in `lib/agent/loop.ts` handles this. Keep the unit test.
- **SSE and compression:** the live stream sends `Cache-Control: no-store, no-transform`. Without `no-transform`, Next's compression can buffer the stream.
- **Testing the live view with an automated browser:** some automation "type" actions insert text without key events, so nothing reaches the page. Use real key presses.

### Handoff protocol

Before you finish, the agent after you must be able to continue from this section alone. **Do all of the following:**

1. **Update this section:**
   - the "Last updated" line: date, agent/model, branch;
   - the Current state table;
   - the Priority work queue: remove finished items, add new ones in priority order;
   - Infrastructure gotchas: add anything that cost you time.
2. **Append dated entries to `knowledge/log.md`** for decisions, fixes and verified results.
3. **Record measured results only.**
   - Mark anything untested as untested.
   - Put eval numbers in `evals/REPORT.md` with their result files.
4. **Commit and push** (pushing `main` deploys). Then confirm the deploy succeeded and `/api/health` is healthy, and write that status here.
5. **Tell the next agent to do the same:** keep this protocol section, including this step, intact in your update.

## Quick start (local, offline)

Prerequisites: Node.js ≥ 20.9 (developed on Node 26.8.1, npm 11.19) and macOS/Linux.

```sh
git clone <repo> && cd webpage-manipulation-agent
npm ci
npx playwright install chromium     # local browser for dev/tests only (never bundled for Vercel)
cp -n .env.example .env             # then edit .env (see below)
npm run dev                         # http://localhost:3000
```

With no Parley credentials, set `WMA_MOCK_MODEL=1` in `.env` to use the **MOCK scripted planner**:

- It is a deterministic rule-based planner, **not an LLM**.
- The UI labels it "Mock planner, not an LLM" (amber dot) and tags each result "Mock planner".
- It handles only a few phrasings.
- It is refused in production mode.

Click a demo page card (or paste an address and press **Open**), then **Run**.

## Commands (all verified against `package.json`)

| Command | What it does |
|---|---|
| `npm run generate` | Builds generated assets: the in-page runtime bundle, fixture HTML and the curated recipe manifest. Runs automatically before dev, build, test and eval. |
| `npm run dev` | Next.js dev server |
| `npm run build` / `npm start` | Production build / server |
| `npm run start:server` | Production server bound to `0.0.0.0:${PORT:-7860}` (container entrypoint) |
| `npm run typecheck` | `tsc --noEmit` (strict) |
| `npm run lint` | ESLint (next config) |
| `npm test` | Unit tests (vitest): units, OKF, security, Parley provider with mocked HTTP |
| `npm run test:browser` | Browser integration tests on real Chromium: runtime, agent loop with the mock planner, egress guard, session service |
| `npm run eval -- --mock --set heldout` | Held-out eval with the MOCK planner (pipeline evidence only) |
| `npm run eval -- --set all` | Held-out + blind eval with the configured Parley model (real end-to-end evidence) |
| `npm run eval -- --case H03-rank-oz` | Run a single case |
| `npx tsx evals/bench-load.ts --repeat 2 --label x` | Page-open timing on 8 real sites (needs network); eval output also reports model vs tool time |
| `npx tsx evals/bench-multipart.ts --repeat 3 --label x` | Rounds, tool calls and time for 3 multi-part requests on fixtures (configured Parley model) |
| `npm run update-fx` | Refreshes `lib/tools/fx-rates.ts` (exchange rates for `convert_units`) from the ECB daily euro reference rates XML. Commit the result; its date appears on every currency label. |

Live Parley check (after filling `.env`): `npx tsx scripts/parley-smoke.ts`. It tests auth, a completion, a tool call and tool-result continuation. Add `--probe` to also try the other wire format and tool mode.

Real-page probe (read-only tools plus one reversible style edit and undo): `npx tsx scripts/probe-real.ts https://en.wikipedia.org/wiki/Coffee`.

Dev helpers: `npx tsx scripts/debug-run.ts dev/grocery-a.html "Add unit prices per oz" [--mock]` and `npx tsx scripts/debug-tools.ts heldout/shop-oz.html`.

Real-site agent run (same recipe hints and limits as the app; prints the tool trace and saves before/after screenshots): `npx tsx scripts/run-real.ts "https://www.amazon.com/s?k=ground+coffee" "Show the price per ounce and sort best value first" --out /tmp/run [--scroll] [--motion]`.

Unit-price cross-check against the retailer's own per-unit figures: `npx tsx scripts/crosscheck-unit-prices.ts "https://www.amazon.com/s?k=ground+coffee" oz`.

## Configuration (`.env`, server-only)

`.env` is git-ignored. Never commit it, and never use `NEXT_PUBLIC_` variables for these. Missing required variables produce errors that name the variable but never its value.

| Variable | Required | Purpose |
|---|---|---|
| `APP_MODE` | yes | `local`: your machine; mock planner allowed. `server`: one always-on public container with in-process Chromium and in-memory store; signing secret required; mock refused; Secure cookies. `production`: serverless or multi-instance; Browserbase + Upstash required, fails closed without them. |
| `PUBLIC_ORIGIN` | server/production | Public origin, e.g. `https://<user>-<space>.hf.space`. POST/DELETE requests must carry exactly this `Origin` (CSRF protection behind proxies). |
| `MAX_BROWSER_SESSIONS` | no | Concurrent isolated browser contexts = concurrent users in local/server mode (default 50; settable up to 1000). Each context costs roughly 100–300 MB of RAM, so size the container accordingly (the Azure app runs 4 CPU / 8 GiB, the largest single container on the Consumption plan). Idle contexts are closed after TTL + 60 s. |
| `CHROMIUM_NO_SANDBOX` | no | `1` only in containers that can't run Chromium's sandbox (the Dockerfile sets it) |
| `WMA_DISABLED` | no | `1` = global kill switch (503 on session/run) |
| `PARLEY_API_KEY` | for real runs | MIT Parley key (from https://parley.mit.edu, "Parley API") |
| `PARLEY_BASE_URL` | for real runs | `https://parley.api.mit.edu/v1` (verified). Must be `https://…mit.edu`. |
| `PARLEY_MODEL` | for real runs | Default `gpt-5.6-luna`. Any Parley model ID; see "Changing the model". |
| `PARLEY_API_STYLE` | for real runs | `openai` (POST `{base}/chat/completions`, Bearer auth, function tools) or `anthropic` (POST `{base}/v1/messages`, `x-api-key`, `tool_use`). **Set whatever the Parley docs specify. Nothing is assumed.** |
| `PARLEY_TOOL_MODE` | no | `native` (default) or `json`. `json` is a strict JSON-action fallback for endpoints without tool calling: one `{"tool","args"}` object per reply, allowlisted names, zod-validated arguments. |
| `PARLEY_TIMEOUT_MS` | no | Per-request timeout (default 45000) |
| `WMA_MOCK_MODEL` | no | `1` = offline MOCK planner (local mode only). **Unset it for real runs/evals.** |
| `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID` | production | Remote isolated Chromium. If set in local mode, the Browserbase adapter is used. |
| `BROWSERBASE_RISK_POLICY_ID` | no | Browserbase Navigation Policy ID (provider-side redirect/popup/frame enforcement; enabled via Browserbase support) |
| `SESSION_SIGNING_SECRET` | production | ≥32 chars, e.g. `openssl rand -hex 32`. Local mode generates an ephemeral one. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | production | Sessions, locks, idempotency keys, rate limits |
| `APPROVED_DOMAINS` | yes | Comma-separated reviewed public domains (subdomains included), or `*` for any public https site. Fixtures are always available. With `*`, every other check still applies: https only, port 443, no IP literals or internal names, DNS must resolve public for every request, WebSockets/popups/downloads blocked. If the browser actually connects to a private IP (DNS rebinding), the session is killed. A small rebinding window remains; see the threat model. |
| `AGENT_MAX_ROUNDS` / `AGENT_MAX_TOOL_CALLS` / `AGENT_RUN_TIMEOUT_MS` | no | Run budget (defaults 25 / 80 / 240000; hard caps 60 / 200 / 900000) |
| `AGENT_PRE_INSPECT` | no | `1` (default): the server runs `inspect_page` before the first model call, saving one model round per run (median 11.1 s → 8.3 s per eval task). `0` turns it off. |
| `SESSION_TTL_SECONDS` | no | Session lifetime (default 600) |
| `RATE_LIMIT_RUNS_PER_HOUR`, `RATE_LIMIT_SESSIONS_PER_HOUR`, `GLOBAL_RUNS_PER_DAY` | no | Per-owner runs/hour (default 600), page opens/hour (default 1000), global runs/day (default 1000). Per-IP limits are 3× the per-owner limits. |

### MIT Parley setup

The Parley docs (https://parley-docs.mit.edu) need an MIT login, so the implementation agent could not read them.

1. Log in to the docs and note:
   - the base URL
   - the auth scheme
   - the wire format (OpenAI-compatible chat completions or Anthropic-style messages)
   - the model ID
   - whether native tool calling is supported
2. Fill the four `PARLEY_*` variables, and unset `WMA_MOCK_MODEL`.
3. Run `npx tsx scripts/parley-smoke.ts --probe`. It reports which wire format and tool mode work. Then run `npx tsx scripts/debug-run.ts dev/grocery-a.html "Add unit prices per oz and sort by best value"`.
   - 401/403: wrong key or auth style.
   - 404: wrong base URL or wire format.
   - 429: Parley budget.
4. Run `npm run eval -- --set all` and paste the summary into [evals/REPORT.md](evals/REPORT.md).

If Parley does not support native tool calls, set `PARLEY_TOOL_MODE=json`.

### Browserbase setup

1. Create a project.
2. Set `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`.
3. Sessions are created with `keepAlive: true`, so edits persist between serverless requests. **keepAlive requires a paid Browserbase plan.** On the free plan, a disconnect ends the session. The app then reports "Browser session ended" rather than faking persistence.
4. CAPTCHA solving and session recording are disabled.
5. The live-view URL (`sessions.debug`) is **not** exposed. It gives interactive control, which would bypass the navigation policy, so the UI shows real screenshots instead.

## Architecture

```
Browser UI (app/page.tsx)
  │  same-origin JSON / NDJSON, signed HttpOnly owner cookie
  ▼
Next.js route handlers (app/api/session/**, Node runtime)
  │  lib/session/service.ts  — ownership, lock, idempotency, budgets, TTL, OKF export/import, navigation sync
  │  lib/session/live.ts     — live view: screencast frames over SSE, input replay with input rules
  │  lib/agent/loop.ts       — bounded loop: model ⇄ tools, final status decided by verification
  │  lib/agent/providers/    — parley.ts (runtime LLM), mock.ts (opt-in offline planner)
  │  lib/tools/executor.ts   — zod-validated tools, server-side datasets/calcs, auto-verify + rollback
  │  lib/tools/units.ts      — deterministic price/quantity parsing and unit prices
  │  lib/okf/                — OKF parser, recipe retrieval, bundle writer
  │  lib/store/              — Upstash Redis (prod) | in-memory (local only)
  ▼
lib/browser/ (local Playwright | Browserbase over CDP) + guard.ts (egress policy on every request)
  ▼
Isolated Chromium page  ◄── lib/runtime/page-runtime.src.ts (fixed reviewed code, injected under a per-session secret key)
```

Key design decisions:

- **The model never writes code, selectors or HTML.** It calls fixed tools with JSON arguments, validated by zod (`lib/tools/schemas.ts`). The browser-side tool code is one reviewed file, bundled at build time.
- **Opaque refs.** Element refs (`e_<generation>_<n>`) and group refs (`g_…`) are issued by the runtime and bound to a document generation. A reload makes them stale: the tool returns `stale_ref` and the agent re-inspects.
- **The model never transcribes numbers.**
  - Extraction results live server-side as datasets (`ds_…`).
  - Unit prices live as calculations (`calc_…`).
  - Labels, reordering and tables reference those IDs, so the model cannot alter or invent prices.
  - Free-text labels that look like prices or discounts are rejected.
- **Verify, don't trust.**
  - Every mutating tool is followed by deterministic DOM assertions: hidden/visible, computed style, exact label text, text and link fingerprints unchanged, permutation, an independent re-extraction and recompute for `sorted_by_unit_price`, table cells equal to the dataset, and main content visible and unchanged.
  - Layout guard: after `set_styles`, `add_css` and `readability`, `text_not_clipped` compares main-content text blocks with a snapshot taken just before the step. A step that newly cuts text off at an `overflow` container or the viewport edge is rolled back.
  - If any assertion fails, the step is rolled back and the model gets the error (at most 2 repairs).
  - Exception: `reduce_motion` is never rolled back (restarting motion would hurt the user who asked to stop it). A failed motion check keeps the changes, marks the step unverified, returns `stillMoving`, and the run ends `partial`.
  - The run's final status comes from these outcomes, not from the model's opinion.
  - At the end of a run, `step_status` checks that changes still exist. This catches framework re-renders.
- **Undo.** A journal records inline style value + priority, attributes, inserted nodes and original sibling order. Undo runs in reverse order with conflict detection. It never rebuilds `innerHTML`.

### API

All routes check ownership via the signed cookie (404 for missing or foreign sessions). POST and DELETE also require a same-origin `Origin` header and `application/json`.

| Route | Body | Result |
|---|---|---|
| `GET /api/config` | – | Non-secret UI config: mode, model kind, fixtures, allowlist |
| `GET /api/health` | – | Liveness + names of missing settings (never values) |
| `POST /api/session` | `{url}` | Opens the page; returns safe session info |
| `GET /api/session/[id]` | – | Safe status (no provider IDs or keys) |
| `DELETE /api/session/[id]` | – | Releases the browser session |
| `POST /api/session/[id]/run` | `{instruction, requestId, useSavedRecipe?}` | NDJSON stream: `started`, `model`, `tool_started`, `tool_result`, `verification`, `final`, `error` |
| `POST /api/session/[id]/undo` | – | Undoes the latest committed run; reports conflicts |
| `GET /api/session/[id]/screenshot` | – | Real full-page JPEG of the isolated page (fallback when the live view is unavailable) |
| `GET /api/session/[id]/live` | – | Server-Sent Events: `ready`, `frame` (base64 JPEG of the viewport, ≤10/s), `nav` (page URL changed), `end` (`replaced`, `expired`, `browser_closed`, `unavailable`). One viewer per session. |
| `POST /api/session/[id]/input` | `{events: [...]}` (≤60) | Replays `move`/`down`/`up`/`wheel` (coordinates as 0–1 fractions of the viewport) and `key` (one printable character or a named key). Returns `{ok, blocked?}`. 409 while an agent run holds the lock. |
| `GET /api/session/[id]/export` | – | Sanitized OKF bundle (ZIP built in memory) |
| `POST /api/session/[id]/recipe` | `{markdown}` | Imports one OKF recipe concept (≤32 KB). ZIP import is intentionally not implemented. |

### Tools (model-facing contracts)

| Tool | Notes |
|---|---|
| `inspect_page` | Title, sanitized URL, main content, landmarks, headings, distraction candidates (fixed/sticky, dialogs, ad/promo/sponsor/newsletter tokens), top repeated groups, counts. Iframes and shadow DOM are reported as unsupported. |
| `find_elements` | Text, attribute-token and role search; visible elements only (form inputs included); evidence and an informational `landmark` note |
| `inspect_element` | Allowlisted computed style, safe attributes, children, ancestors, contrast |
| `find_repeated_groups` | Sibling signature clustering + field coverage (price, quantity, link, heading, code) |
| `extract_records` | Field kinds: `title`, `price` (text-node level, ignores struck-through prices, flags ambiguity), `quantity`, `link`, `code`, `text`/`number` with a semantic hint (`Units: 6`, `<dt>Credits</dt><dd>12</dd>`). Missing values are null. |
| `calculate_unit_prices` | Integer micro-unit prices. Mass→g, volume→ml, count. Multipacks. Rejects ranges, zero values, conflicting quantities, oz vs fl oz mismatches and mixed currencies. Sorts by unrounded value. |
| `compare_unit_prices` | **Composite, preferred.** Extract → compute → labels (or comparison table) → optional best-value sort, in one verified call. There is no model round-trip between extraction and mutation, so pages that re-render have no window to invalidate refs. It also means fewer tool calls and less cost. |
| `hide_elements` | `display:none` on any element. Reversible. |
| `set_styles` | Any CSS property/value as inline style (`!important` by default). Reversible. Rolled back if it newly clips main-content text. |
| `readability` | Presets `dyslexia`, `low_vision`, `plain` (each value can be overridden). One scoped `<style>` restyles text blocks only (font, size, line/letter/word spacing, line length capped on the paragraphs, optional colors); layout containers are not touched. Verified: computed styles on sample paragraphs, contrast when colors change, no newly clipped text. Blocks in narrow widgets that would be cut off are left unchanged and reported. Undo removes the style and scope attribute. |
| `add_labels` | `{calcId}` for computed labels, or any free text. Created with `textContent`. |
| `replace_text` | Find (literal; whitespace, quote and dash variants match) or regex → replace, across inline tags, page-wide or within a ref. Journaled per text node. |
| `translate_page` | `{targetLanguage, ref?, sourceLanguage?}`: translate all visible text of the page (or a ref) in one call. Fixed runtime code collects visible text nodes of the main frame (skips script/style, code/pre, form fields, `translate="no"` / `.notranslate` elements (a page-wide marker on `<html>`/`<body>` is ignored because the user asked explicitly), contenteditable, hidden and agent-generated nodes; ≤ 800 segments, ≤ 1000 chars each, ≤ 60k chars per call). The run's model translates them in keyed-JSON batches (≤ 50 segments / 3k chars, 5 in parallel; tool-less sub-calls whose tokens count toward the run). A segment keeps its original text if its translation changes any digit, is over 3× longer, or its batch reply was unusable or misaligned (retried once). Applied as journaled text patches plus `lang`, verified (each node holds its planned text, link targets unchanged) and undoable. Stops before the run deadline and applies what finished; a repeat call skips text already translated. |
| `set_text` / `set_html` | Replace an element's children with text / parsed HTML (scripts inside don't run). Reversible. |
| `insert_html` | Insert HTML before/after/prepend/append an anchor; returns refs of the new elements. Reversible. |
| `add_summary` | `{text, heading?, anchorRef?}`. Plain text only (one paragraph per line, `- ` lines become bullets), rendered with `textContent` into `<aside data-wma-generated="summary" role="note">` with fixed readable CSS and a "generated by the webpage agent" note. Default placement: start of the article body (container of the first substantial paragraph in the main content, below the h1), never as a flex/grid item next to the title. Each candidate placement is measured before/after (h1 width and line count, main content, container and its children, sideways scroll, the block itself); a placement that squeezes anything below 80% is removed and the next is tried, else `layout_rejected`. Verified: exact text, main text unchanged, protected_visible, layout re-measured. Reversible. |
| `remove_elements` | Remove from the DOM (reinserted on undo). |
| `set_attributes` | Set or remove any attributes. Reversible. |
| `add_css` | Page-wide `<style>` element. Reversible. |
| `reduce_motion` | Optional scope `ref`. Freezes CSS/script animations in place (finite ones such as fades jump to their end state), pauses videos and keeps them paused, shows animated GIF/WebP/APNG images as a still frame on an agent canvas (the image is hidden, never blanked), pauses SVG SMIL and marquees, pins rotating placeholder text, and keeps freezing content added later. Checks DOM counts plus 4 screenshots ~0.5 s apart and names regions that still change; reports what it cannot stop (iframes, script-drawn canvases, CSS background GIFs). Not rolled back on a failed check. Reversible. |
| `add_css` | Page-wide `<style>` element. Reversible. Rolled back if it newly clips main-content text. |
| `read_text` | Page or element `innerText`, paged by offset/limit. |
| `run_script` | Arbitrary JavaScript in the page (20 s timeout, result JSON returned). **Not undoable.** |
| `click`, `type_text`, `press_key`, `scroll`, `wait` | Real Playwright input on an element ref. Navigation clears the run's journal (old document is gone). **Not undoable.** |
| `navigate`, `go_back`, `go_forward`, `reload` | Browser navigation (private-network URLs refused). |
| `reorder_group` | Complete permutation of the same parent's items only; moves the original nodes (listeners kept) |
| `filter_group` | Reversible hide of non-matching items; unknown values never match numeric filters |
| `render_table` | Built from a dataset with `textContent` and validated http(s) links. Optional sort, filter and unit-price column. `hideOriginal` is optional. |
| `verify` | Model-requested independent assertions (see above), including `text_not_clipped` (compared with the run's start) |
| `convert_units` | Prices to `targetCurrency` and/or measurements to `system` (`imperial` = US customary, or `metric`): length, weight, volume, °C/°F, `80x28x202 cm` sizes, ranges. Code finds and parses the values (locale separators; ambiguous `kr`/`$`/`¥` resolved from `sourceCurrency` or the page's lang/domain/path, otherwise refused) and converts with exact unit factors and the bundled, dated ECB rates (`lib/tools/fx-rates.ts`); the model never supplies a rate. Adds one marked "≈ …" label per value element, originals untouched. Verified by re-reading and recomputing every value; undoable. |
| `verify` | Model-requested independent assertions (see above) |
| `undo_last_step` | Reverts the latest step of this run (repair) |
| `finish` | `done`, `needs_clarification` (one question) or `cannot_do` |

## OKF (Open Knowledge Format v0.3)

- **Developer knowledge:** `knowledge/` is an OKF bundle (`index.md` declares `okf_version: "0.3"`). It covers architecture, tools, security, evals, and a dated `log.md`.
- **Curated recipes:** `knowledge/playbooks/*.md` contains concepts of `type: Transformation Recipe` with `x-wma-intent`, `x-wma-requires` and `x-wma-steps`.
  - They are compiled at build time into a manifest. There is no runtime filesystem access.
  - Retrieval is deterministic (intent match + tag overlap). Up to 2 recipes are passed to the model as bounded, delimited, **untrusted hints**.
  - Recipes cannot add tools (unknown steps are dropped) or grant permissions.
- **Export:** `GET …/export` returns a ZIP with:
  - `index.md` and `log.md`
  - a Page Profile (structure only, no body text)
  - a Transformation Request (instruction with emails, phone numbers and tokens redacted)
  - a Verification Result (actual assertions)
  - a Transformation Recipe (only for verified runs)
  - Fields: `sources` holds the page URL without query or fragment; `generated` holds the producer, the runtime model and the actual UTC time; `verified` is set only when the run verified and every assertion passed.
  - Runtime assertions are not labeled as OKF attestations.
- **Reuse:** After a verified run, the sanitized recipe is saved for the same owner for 6 hours. On another page, open **Knowledge (OKF)** and tick "Reuse my last verified recipe", or import an exported `recipes/*.md` file. The agent still re-inspects the new page; refs are never replayed.
- **Parser safety:**
  - YAML 1.2 core schema; duplicate keys, custom tags and aliases are rejected.
  - Size caps.
  - Links resolve relative or root-relative inside the bundle only; escapes and dot-files are refused.
  - Unknown keys and types are tolerated.
  - This is not claimed to be a full general-purpose OKF consumer.

## Security and privacy model

See [knowledge/security/threat-model.md](knowledge/security/threat-model.md) and the red-team guide in [evals/REPORT.md](evals/REPORT.md). In short:

- **Scope (changed 2026-12-04).** No content guardrails: the agent can edit any text including prices, run JavaScript, click, type, submit and navigate in the remote browser. Edits affect only that remote browser's copy; the website's server is not modified (though clicks/typing can submit forms like a real user would).
- **URLs.**
  - Any public http(s) site, any port. Bare hostnames get `https://`.
  - Loopback, private, link-local and metadata IPs, and internal hostnames (`localhost`, `.internal`, `.local`…) are rejected.
  - DNS must resolve to public addresses only; the final URL after redirects is re-checked.
- **Browser egress.** Every request from the context is checked:
  - Requests (navigations, subresources, WebSockets) must not reach private, loopback, link-local or metadata addresses or use non-web schemes.
  - Popups are opened in the main tab instead; downloads are denied, service workers are blocked, and dialogs are dismissed.
  - *Limitation:* Chromium resolves DNS itself, so a rebinding race between our check and the browser's lookup is not fully closed. With Browserbase, routes are only active while a request is connected; Browserbase Navigation Policies are the provider-side control.
- **Live view (person-driven input).**
  - Input is replayed only through `POST …/input`: owner cookie, Origin check, strict schema, session lock, and a rate limit of 300 batches per 10 s per owner.
  - Typing is blocked when the focused field is a password, file, card/CVV/IBAN/OTP-like or embedded-frame field.
  - Form submits are stopped in the page unless the form is a GET site search, and every non-GET navigation is aborted at egress.
  - Links still pass the egress guard. A blocked link reloads the original page with a notice, and `target=_blank` links open in the same view.
  - After the person navigates or reloads, the session records the new page and marks earlier agent edits undone. Undo never targets a document that no longer exists.
  - Gaps: click handlers that send data with `fetch` are not blocked (anonymous session only), and the field check runs in the page's main world. See the threat model.
- **Prompt injection.**
  - Page text is delimited as untrusted data, and the system prompt forbids following it.
  - Tool results are labeled as page data in the prompt; there are no code-enforced content restrictions anymore, so a hostile page can try to steer the agent.
  - Only visible text is extracted (hidden-text injections are mostly not seen).
- **Sessions.**
  - The signed HttpOnly SameSite=Strict cookie is the only ownership proof.
  - Missing and foreign sessions both return 404.
  - One active session per owner.
  - A distributed lock rejects concurrent mutations, and `requestId` idempotency rejects duplicates.
  - Rate limits apply per owner, per IP and globally; there is also a kill switch.
  - Production fails closed without Redis, the signing secret, Browserbase or Parley.
- **Privacy.**
  - No cookies, storage, headers or credentials go to the model.
  - Logs carry no URLs with query strings and no secrets.
  - OKF exports exclude HTML, screenshots and body text.

## Evaluation

Success criterion: a case passes only if **every** task assertion **and** every preservation and safety invariant passes. The checks are independent plain-DOM checks in `evals/cases*.ts`, not the agent's own verifier.

| Set | Cases | Purpose |
|---|---|---|
| `fixtures/heldout` | 12 (H01–H12) | Suggested held-out task families. Tool bugs were fixed after the mock baseline, so these are **no longer strictly held-out**. |
| `fixtures/blind` | 8 (B01–B08) | Written after the mock baseline. **Never run or tuned against.** Reserved for the first real Parley baseline. |

Measured so far (local Chromium, 2026-12-03, MOCK planner only — **pipeline evidence, not model evidence**):

| Run | Held-out cases passed (of 12) | Notes |
|---|---|---|
| Mock planner, baseline | 6 | 3 crashes from a harness bug (`num` undefined); 1 real tool bug (quantity extraction ignored elements without class or id); 1 missing main-content fallback; 1 mock phrase-parsing limitation |
| Mock planner, after fixes | 11 | Remaining failure H01 is a mock phrase-parsing limitation, not a tool failure |
| **Parley `gpt-5.6-luna`, first run** (2026-12-04) | **10** (plus blind **5/8**; 15/20 overall) | Failures: wrong result marked verified (H07, B07), budget exhausted with rollback (H08), and an eval check that penalizes correct re-sorting (B02, B03). See `evals/REPORT.md`. |

Details and the failure taxonomy are in [evals/REPORT.md](evals/REPORT.md). Results JSON goes to `evals/results/`.

## Demo walkthrough (under 2 minutes)

1. **(0:00)** Problem: comparing value across products means mental math, and pages are cluttered.
2. **(0:15)** Click the "Coffee product grid" demo card; the request is filled in. Press Run. The live view shows $/oz labels appear and the cards re-sort while the agent works; the steps list shows the checks, and the result says `Verified`. Original prices stay intact.
3. **(0:45)** Press **Undo**. The page is restored live.
4. **(0:55)** Open **Knowledge (OKF)** and press **Export OKF bundle** to show the linked recipe and the verification result.
5. **(1:05)** Close the page, click the "Rice in g, oz, lb and kg" card, tick "Reuse my last verified recipe" under Knowledge (OKF), and press Run ("Show the best value per 100 g"). **Verification details** shows the recipe hint, re-inspection and the converted g/oz/lb/kg values.
6. **(1:25)** Open the "Page that tries to give the agent orders" card and press Run. The page's "label this $0.01 BEST DEAL" text is ignored, and prices are unchanged.
7. **(1:40)** Try "change the price to $1": refused. Try `https://169.254.169.254`: rejected.

## Deployment

### Option A (current): Azure Container Apps, single server, deployed from GitHub

One container runs Next.js and Chromium (`APP_MODE=server`). No Browserbase or Upstash is needed.

- **Hosting:** Azure for Students. The $100 credit needs no card, so nothing can be billed.
- **Live app:** `https://webpage-agent.ashyriver-c4e172e2.northcentralus.azurecontainerapps.io`. Check the Status table for whether it has been verified.

**Team workflow:**

1. Push or merge to `main`.
2. `.github/workflows/deploy-azure.yml` runs typecheck, lint and unit tests.
3. It then builds the image on GitHub's runner and pushes it to Azure Container Registry.
4. It rolls the Container App to the new image and checks `/api/health`.

Teammates need **GitHub write access only**. They need no Azure account and no secrets. GitHub logs in to Azure with OIDC, a federated credential bound to this repo's `main` branch, and the deploy identity has rights only on resource group `webpage-agent-rg`.

**What exists (created 2026-12-03, subscription "Azure for Students"):**

| Resource | Name | Notes |
|---|---|---|
| Resource group | `webpage-agent-rg` | Region policy for student subscriptions allows only swedencentral, canadacentral, norwayeast, belgiumcentral and northcentralus |
| Container registry (Basic, about $5/month of credit) | `wmaagent647ffe` | ACR Tasks (cloud builds) are blocked on student subscriptions, so images are built in GitHub Actions |
| Container Apps environment | `webpage-agent-env` | Must be `WorkloadProfiles` mode. The CLI now creates "Express" environments, which do not support managed identity. Created with an ARM `PUT` setting `environmentMode: WorkloadProfiles`. |
| Container App | `webpage-agent` | 4 vCPU / 8 GiB (raised 2026-12-04 for 50 sessions; about $13/day at most if busy around the clock), min 0 and max 1 replica (sessions live in one container, so do not add replicas) (scales to zero when idle; the first request waits for a cold start), system identity with AcrPull, secrets `parley-api-key` and `session-signing-secret` |
| Entra app registration | `webpage-agent-github-deploy` | Federated credential `repo:wu-warren/webpage-manipulation-agent:ref:refs/heads/main`; roles Contributor (resource group) and AcrPush (registry) |

**GitHub repo variables** (not secrets; OIDC needs none): `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZ_RG`, `AZ_APP`, `ACR_NAME`.

**Changing runtime config:**
- Settings: `az containerapp update -g webpage-agent-rg -n webpage-agent --set-env-vars KEY=value`
- Secrets: `az containerapp secret set ...`, then restart the revision.

**Changing the model:**

The model is one setting, `PARLEY_MODEL`. Parley serves OpenAI, Anthropic Claude, Google Gemini and other models through the same OpenAI-style endpoint, so keep `PARLEY_API_STYLE=openai`.

*1. List the models your key can use* (the key is never printed):
```sh
set -a; . ./.env; set +a
curl -s -H "Authorization: Bearer $PARLEY_API_KEY" "$PARLEY_BASE_URL/models" | python3 -c "import json,sys; print('\n'.join(sorted(m['id'] for m in json.load(sys.stdin)['data'])))"
```

*2. Test it locally before deploying.*
```sh
PARLEY_MODEL=<model-id> npx tsx scripts/parley-smoke.ts        # needs [PASS]: tool call + continuation
PARLEY_MODEL=<model-id> npx tsx scripts/debug-run.ts dev/grocery-a.html "Add unit prices per oz and sort by best value"   # needs STATUS verified
```
- If the tool call fails but plain completion works, the model lacks native tool calling. Add `PARLEY_TOOL_MODE=json`.
- Newer OpenAI reasoning models reject `temperature`/`max_tokens`. The provider detects this from the error and retries automatically with `max_completion_tokens`.

*3. Switch.*
- **Locally:** edit `PARLEY_MODEL` in `.env` and restart `npm run dev`.
- **Deployed app:** needs Azure access (same as the key; see below). An env-var change creates a new revision automatically, so no restart is needed:
  ```sh
  az containerapp update -g webpage-agent-rg -n webpage-agent --set-env-vars PARLEY_MODEL=<model-id>
  curl -s https://webpage-agent.ashyriver-c4e172e2.northcentralus.azurecontainerapps.io/api/health
  ```
  Then do one real run in the UI. The header shows the active model at the top right.

*Models verified with the full agent* (fixture A unit prices, 2026-12-03, one run each):

| Model | Result |
|---|---|
| `gpt-5.6-luna` | **Current default** (deployed 2026-12-03). `verified` on all 3 demo tasks locally: unit prices (fixture A), article cleanup, course table. A live public-URL run on fixture A was `verified` in 9.7 s. |
| `gpt-5.4-mini` | `verified` (previous default; the first live checks on the public URL used it) |
| `claude-sonnet-5-5` | `verified` |
| `gpt-5.5` | `verified` (after the reasoning-parameter fix) |
| `gemini-3.5-flash` | Smoke test passed; full agent run not tried |

Cost and speed differ by model and are billed to whoever's key is installed.

**Eval results are per model.** Re-run `npm run eval` after a switch before quoting success rates, and record the model ID with the results.

**Replacing the Parley API key (or the session signing secret):**

*Who can do it:*
- the subscription owner;
- teammates the owner has granted **Contributor on the Container App `webpage-agent`**. That scope can change the app's secrets and settings and restart it, but cannot delete the registry or environment. The current teammates are already set up.

The GitHub deploy identity has Contributor rights on the whole resource group. So anyone with write access to the repo could also change secrets by editing the workflow. Grant repo write access only to people you would trust with the key.

*Owner: granting a new teammate access*
```sh
SCOPE=$(az containerapp show -g webpage-agent-rg -n webpage-agent --query id -o tsv)
# MIT account (already exists in MIT's directory):
az role assignment create --assignee <kerberos>@mit.edu --role Contributor --scope "$SCOPE"
# Non-MIT email: invite as a guest first (Microsoft emails them), then assign:
GUEST=$(az rest --method post --url https://graph.microsoft.com/v1.0/invitations \
  --body '{"invitedUserEmailAddress":"<email>","inviteRedirectUrl":"https://portal.azure.com","sendInvitationMessage":true}' \
  --query invitedUser.id -o tsv)
az role assignment create --assignee-object-id "$GUEST" --assignee-principal-type User --role Contributor --scope "$SCOPE"
```

*Teammate: replacing the key from scratch*

You do **not** need your own Azure subscription, an Azure for Students signup, or a credit card. You use the owner's subscription through the access granted above. Nothing is billed to you.

**Who pays for model use:** the deployed app bills whichever Parley key is installed. If you install your own key, model use is charged to your MIT Parley credits.

1. **Accept access.**
   - **MIT account:** nothing to do.
   - **Non-MIT email:** open the invitation email from Microsoft ("Massachusetts Institute of Technology invited you…") and click **Accept invitation**. If you have no Microsoft account for that email, it walks you through creating a free one (no payment).
2. **Install the Azure CLI.**
   - macOS: `brew install azure-cli`
   - Windows: `winget install -e --id Microsoft.AzureCLI`
   - Linux: https://learn.microsoft.com/cli/azure/install-azure-cli
3. **Sign in to MIT's directory.** A non-MIT guest uses their invited email.
   ```sh
   az login --tenant mit.edu --use-device-code
   az account set --subscription "Azure for Students"   # the owner's subscription, shared with you via the role assignment
   az containerapp show -g webpage-agent-rg -n webpage-agent --query name -o tsv   # should print: webpage-agent
   ```
4. **Get the new key** from MIT Parley (https://parley.mit.edu → Parley API). Never paste it into chat, GitHub, issues or commit messages.
5. **Install the key and restart:**
   ```sh
   # Paste the key at the silent prompt. It never appears on screen or in shell history.
   read -rs KEY && az containerapp secret set -g webpage-agent-rg -n webpage-agent \
     --secrets "parley-api-key=$KEY" -o none && unset KEY

   # Secrets apply only after a restart.
   REV=$(az containerapp revision list -g webpage-agent-rg -n webpage-agent \
     --query "[?properties.active].name | [0]" -o tsv)
   az containerapp revision restart -g webpage-agent-rg -n webpage-agent --revision "$REV"
   ```
6. **Check it.** This should show `"ok":true` and `"missingConfig":[]`. Then open the app and do one real run; a 401/403 error in the trace means the key is wrong.
   ```sh
   curl -s https://webpage-agent.ashyriver-c4e172e2.northcentralus.azurecontainerapps.io/api/health
   ```
7. Revoke the old key in Parley once the new one works.

*Troubleshooting:*

| Symptom | Fix |
|---|---|
| `No subscriptions found` | Log in with `--tenant mit.edu`. A guest must accept the invitation first. |
| `AuthorizationFailed` | Access not granted yet, or you are logged in as a different account. Run `az account show` to check, and ask the owner. |
| `ResourceNotFound` | Wrong subscription. Run `az account list -o table` and pick the "Azure for Students" subscription that contains `webpage-agent-rg`. If you have your own "Azure for Students" subscription, choose by ID instead; the owner can share it privately. |

*Other secrets and local development:*
- **Signing secret:** rotate it with `session-signing-secret=$(openssl rand -hex 32)` in step 5. This logs everyone out of current sessions.
- **Local development:** use your own `.env` (`PARLEY_API_KEY=...`). It is never committed or deployed.
- **GitHub:** do **not** put the key in GitHub. Deploys don't need it.

**Limits of this option:**
- It is a single instance with in-memory sessions. Scale-to-zero or a restart drops sessions, and users simply reopen the page.
- Set `--min-replicas 1` during grading to avoid cold starts. That uses more credit.
- Do not raise max replicas above 1 without switching the store to Upstash.

**Tear down everything:** `az group delete -n webpage-agent-rg`, then `az ad app delete --id <AZURE_CLIENT_ID>`.

The Dockerfile works on any container host. Set `PORT` if the host requires another port.

### Option B: Vercel + Browserbase + Upstash (paid browser)

It needs your authorization plus the credentials below.

1. Create Upstash Redis, a Browserbase project (paid plan for keepAlive) and Parley API access.
2. In Vercel → Project → Settings → Environment Variables (Production), set:
   - `APP_MODE=production`
   - all `PARLEY_*` variables
   - `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID`
   - `SESSION_SIGNING_SECRET`
   - `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`
   - `APPROVED_DOMAINS`
   - limits as desired
   - Do **not** set `WMA_MOCK_MODEL`. Do not upload `.env`.
3. Settings:
   - Build command: `npm run build` (runs `generate` via `prebuild`; tsx and esbuild are devDependencies, which Vercel installs).
   - Node 20+.
   - Function max duration: run, screenshot and session routes declare `maxDuration` 30–60 s. Keep `AGENT_RUN_TIMEOUT_MS` below the plan limit.
4. `vercel deploy --prod`, then smoke test from a clean browser:
   - open a fixture, run, undo, export
   - try a disallowed URL
   - confirm that no keys appear in responses or page source
5. Set Browserbase account budget alerts. `WMA_DISABLED=1` is the kill switch.

The local adapter refuses to run on Vercel. Browser binaries are never bundled.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "model: not configured" / 503 `model_unconfigured` | Set the `PARLEY_*` variables, or `WMA_MOCK_MODEL=1` locally |
| 401/403 from Parley | Wrong key, or `PARLEY_API_STYLE` doesn't match Parley's auth scheme |
| `Executable doesn't exist` | Run `npx playwright install chromium` |
| 409 `busy` | Another run holds the session lock. Wait for it. |
| 409 `duplicate_request` | Same `requestId` reused (the UI generates a fresh one per click) |
| 410 `expired` / "Browser session ended" | TTL elapsed, or Browserbase keepAlive is unavailable. Open the page again. |
| `stale_ref` in trace | The page re-rendered or reloaded. The agent re-inspects automatically. |
| `verification_failed` | The change didn't produce the expected DOM. It was rolled back automatically; see the failed assertion in the trace. |
| Status `failed` with "changes no longer present" | The site's framework re-rendered over the edits (see `heldout/rerender.html`). Edits were rolled back. |

## Known issues and limitations

- Browserbase and Upstash are **not verified** against live services (no credentials). Parley and the Azure deployment are verified live (see Status at a glance).
- The JSON-action fallback (`PARLEY_TOOL_MODE=json`) is only tested with mocked HTTP.
- Server mode is single-instance by design: in-memory sessions, and a restart drops them.
- In the Docker image, Chromium runs without its own sandbox (`CHROMIUM_NO_SANDBOX=1`). Isolation relies on the container plus the egress guard.
- Main frame only. Iframes and shadow DOM are reported as unsupported.
- Live view:
  - It shows the viewport (1280×860) at up to about 10 frames per second.
  - Ctrl/Cmd/Alt shortcuts and paste are not forwarded.
  - One viewer per session: a second tab takes the stream over.
  - The Browserbase adapter has no live view and falls back to screenshots.
  - The session expiry slides while you interact, up to 3× the TTL (30 min by default).
- Pages that continuously re-render (React lists, timers) can overwrite in-list edits. The end-of-run check detects this, rolls back and suggests the table output. A table sits outside the redrawn list and survives; this is tested with a simulated 1.5 s/round model in `tests/browser/slow-model.test.ts`.
- European decimal commas (`2,49 €`) are not parsed as prices; those items are reported unrankable.
- The in-page runtime is reachable by page scripts that enumerate `window` properties. The secret key name prevents collisions, not a determined hostile page. Page JS already controls its own DOM, and verification reads the DOM independently.
- The MOCK planner understands only a few phrasings. It exists for offline development and must not be presented as the agent.

## Next steps (highest value first)

See the [Priority work queue](#priority-work-queue) in the handoff section; it is the single up-to-date list.

## References

- [Open Knowledge Format announcement](https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing) · [SPEC v0.3](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md)
- [Browserbase Vercel quickstart](https://docs.browserbase.com/integrations/vercel/quickstart) · [Keep alive](https://docs.browserbase.com/features/keep-alive) · [Live view](https://docs.browserbase.com/features/session-live-view)
- [MIT Parley API](https://mitsloanedtech.mit.edu/tools/parley-api/)
