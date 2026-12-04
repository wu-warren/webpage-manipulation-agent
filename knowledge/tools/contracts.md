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
* `readability` (presets `dyslexia`, `low_vision`, `plain`): one generated `<style data-wma-generated="readability">` scoped by a journaled `data-wma-readability` attribute on the root (default main content). Rules target text blocks only (p, li, dd, dt, blockquote, figcaption, td, th, h1–h6), skip nav/aside/footer/form/button inside the scope, and cap line length with `max-width` in `ch` on the paragraphs. Layout containers keep widths, margins and positions. Blocks that bigger text would cut off get a journaled `data-wma-rx` attribute (left unchanged, reported). Undo removes all of it.
* Clipped-text guard (`observe` query `text_clipping`, assertion `text_not_clipped`): for up to 300 visible text blocks in the main content, is part of a block's own text outside an ancestor with `overflow-x` ≠ visible, or outside the viewport? Entirely hidden blocks (carousels, off-canvas) and sr-only helper text are not counted; scrollable wrappers around tables and code are ignored for their cells. Only blocks not clipped in the pre-step snapshot count. Runs after `set_styles`, `add_css` and `readability`; a failure rolls the step back with a hint to use `readability`. Horizontal clipping only; vertical clipping (fixed-height cards) is not checked.

`translate_page`: the runtime collects visible text nodes into a collection (only the latest is kept; ids from an older collection or document are refused as `stale_collection`). The executor translates them through a `Translator` (`lib/tools/translate.ts`; the run's ModelProvider with no tools, keyed JSON in and out, page strings framed as untrusted data). Before writing, each segment must keep the exact multiset of digit runs (separators may localize, digits may not change) and stay ≤ 3× + 50 chars; batches whose reply is unparseable, miscounted or slid by a slot (≥ 2 outputs equal other inputs) are retried once, then left untranslated and reported. Writes are `text` patches plus a `lang` attribute patch; verification re-reads every written node and the scope's link targets.
* `convert_units`: numbers shown to the user come from code. Values are parsed by `lib/tools/convert.ts` (its scanner is bundled into the page runtime, so both sides use the same patterns); exchange rates come only from the dated ECB snapshot `lib/tools/fx-rates.ts` (`npm run update-fx`), never from the model. Ambiguous currency symbols and digit separators are refused, not guessed. Labels are inserted next to the original values (never overwriting them); verification re-reads every value from the live DOM, recomputes it, compares the label text exactly and checks original-text fingerprints; any mismatch rolls the step back.

Decisions: inline `!important` style for hiding (beats site CSS) rather than an injected class; reorder moves original nodes into the original item slots so non-item siblings keep their positions.

See [unit-price comparison](../playbooks/unit-price.md) and [threat model](../security/threat-model.md).
