---
type: Tool Contract
title: Safe DOM operations
description: Runtime editing boundary — typed tools, opaque refs, server-side datasets, auto-verification and undo.
tags: [tools, security, dom]
x-wma-status: implemented
---

Schemas: `lib/tools/schemas.ts` (zod, strict objects, bounded arrays/strings). Execution: `lib/tools/executor.ts`. Browser side: `lib/runtime/page-runtime.src.ts` (bundled by `scripts/generate.ts`).

Invariants enforced in code:

* Refs `e_<gen>_<n>` / `g_<gen>_<n>` come only from tools; generation mismatch or detached nodes return `stale_ref`. Form inputs, iframes, scripts never get refs.
* Datasets (`ds_…`) and calculations (`calc_…`) are server-side; labels/reorder/tables reference ids so the model cannot alter numbers.
* Every mutation is one journal step (style value + priority + whether a style attribute existed, attributes, inserted nodes, sibling order). Auto-verification runs after each step; failure → step undone and error returned.
* `hide_elements` is all-or-nothing with hard protection for main content and >50% of page text; soft protection (nav, h1, form areas outside overlays) needs `userExplicitlyRequested`.
* Extraction ignores page-hidden text and struck-through prices; ambiguous multiple prices yield null with a warning.
* `add_summary` takes plain text only (rendered with `textContent` in an agent-marked `<aside>`). Placement candidates are tried in order (anchor if given, start of the article body, before the first paragraph, enclosing containers, below the title row, start of main); flex/grid rows, inline, table and table-row parents and fixed/sticky regions are skipped. Each insertion is measured before/after with `layoutProblems` (`lib/tools/summary.ts`, shared by runtime and executor) and removed again if the h1, main content, container or a neighbour narrows below 80%, the h1 gains 2+ lines, the page scrolls sideways or the block is a sliver.
* `protected_visible` compares main-content text with a baseline that is re-read after every successful `TEXT_CHANGING_TOOLS` call (`lib/tools/executor.ts`), so intended edits pass and unrequested text changes after them still fail.

* Effects that are not plain DOM edits (paused videos/animations/SVG, document listeners, a MutationObserver) are journaled as `custom` patches: fixed runtime closures `undo()` and `intact()`, used by `undo_steps` and `step_status`.
* `reduce_motion` is the one mutation that is not rolled back on a failed check (restarting motion would harm the user who asked to stop it): the step is kept, recorded `verified: false`, the result carries `stillMoving`, and the run ends `partial`. A later passing `verify` with `motion_stopped` (whole page) upgrades it.

Decisions: inline `!important` style for hiding (beats site CSS) rather than an injected class; reorder moves original nodes into the original item slots so non-item siblings keep their positions.

See [unit-price comparison](../playbooks/unit-price.md) and [threat model](../security/threat-model.md).
