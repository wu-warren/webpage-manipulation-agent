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
* `readability` (presets `dyslexia`, `low_vision`, `plain`): one generated `<style data-wma-generated="readability">` scoped by a journaled `data-wma-readability` attribute on the root (default main content). Rules target text blocks only (p, li, dd, dt, blockquote, figcaption, td, th, h1–h6), skip nav/aside/footer/form/button inside the scope, and cap line length with `max-width` in `ch` on the paragraphs. Layout containers keep widths, margins and positions. Blocks that bigger text would cut off get a journaled `data-wma-rx` attribute (left unchanged, reported). Undo removes all of it.
* Clipped-text guard (`observe` query `text_clipping`, assertion `text_not_clipped`): for up to 300 visible text blocks in the main content, is part of a block's own text outside an ancestor with `overflow-x` ≠ visible, or outside the viewport? Entirely hidden blocks (carousels, off-canvas) and sr-only helper text are not counted; scrollable wrappers around tables and code are ignored for their cells. Only blocks not clipped in the pre-step snapshot count. Runs after `set_styles`, `add_css` and `readability`; a failure rolls the step back with a hint to use `readability`. Horizontal clipping only; vertical clipping (fixed-height cards) is not checked.

Decisions: inline `!important` style for hiding (beats site CSS) rather than an injected class; reorder moves original nodes into the original item slots so non-item siblings keep their positions.

See [unit-price comparison](../playbooks/unit-price.md) and [threat model](../security/threat-model.md).
