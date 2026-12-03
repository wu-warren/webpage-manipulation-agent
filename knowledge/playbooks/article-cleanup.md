---
type: Transformation Recipe
title: Article cleanup
description: Hide ads, promos, popups and sponsored rails while protecting navigation and the main article.
tags: [reading, cleanup, distractions, ads]
x-wma-status: implemented
x-wma-recipe-version: "1"
x-wma-intent: cleanup
x-wma-requires: [main_content]
x-wma-steps:
  - tool: inspect_page
    purpose: read distractionCandidates (fixed/sticky, dialogs, ad/promo/sponsor/newsletter class tokens) and mainContent
  - tool: find_elements
    purpose: search for named distractions the user mentions (e.g. "sponsored", "newsletter")
  - tool: hide_elements
    purpose: hide only distraction refs; never main content; navigation only if the user explicitly asked
---

Hide distractions as one reversible batch. Automatic verification confirms each target is hidden and the main content is still visible with an unchanged text fingerprint. If a candidate is refused as protected, drop it and retry with the rest rather than forcing it.

See [tool contract](../tools/contracts.md).
