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
* `convert_units`: numbers shown to the user come from code. Values are parsed by `lib/tools/convert.ts` (its scanner is bundled into the page runtime, so both sides use the same patterns); exchange rates come only from the dated ECB snapshot `lib/tools/fx-rates.ts` (`npm run update-fx`), never from the model. Ambiguous currency symbols and digit separators are refused, not guessed. Labels are inserted next to the original values (never overwriting them); verification re-reads every value from the live DOM, recomputes it, compares the label text exactly and checks original-text fingerprints; any mismatch rolls the step back.

Decisions: inline `!important` style for hiding (beats site CSS) rather than an injected class; reorder moves original nodes into the original item slots so non-item siblings keep their positions.

See [unit-price comparison](../playbooks/unit-price.md) and [threat model](../security/threat-model.md).
