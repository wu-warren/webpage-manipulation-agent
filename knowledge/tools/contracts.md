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

`translate_page`: the runtime collects visible text nodes into a collection (only the latest is kept; ids from an older collection or document are refused as `stale_collection`). The executor translates them through a `Translator` (`lib/tools/translate.ts`; the run's ModelProvider with no tools, keyed JSON in and out, page strings framed as untrusted data). Before writing, each segment must keep the exact multiset of digit runs (separators may localize, digits may not change) and stay ≤ 3× + 50 chars; batches whose reply is unparseable, miscounted or slid by a slot (≥ 2 outputs equal other inputs) are retried once, then left untranslated and reported. Writes are `text` patches plus a `lang` attribute patch; verification re-reads every written node and the scope's link targets.

Decisions: inline `!important` style for hiding (beats site CSS) rather than an injected class; reorder moves original nodes into the original item slots so non-item siblings keep their positions.

See [unit-price comparison](../playbooks/unit-price.md) and [threat model](../security/threat-model.md).
