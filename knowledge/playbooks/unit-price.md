---
type: Transformation Recipe
title: Unit-price comparison
description: Add normalized unit prices and compare repeated product records.
tags: [shopping, comparison, repeated-elements, calculation, unit-price]
x-wma-status: implemented
x-wma-recipe-version: "2"
x-wma-intent: unit_price
x-wma-requires: [repeated_group, price, quantity]
x-wma-steps:
  - tool: find_repeated_groups
    purpose: pick the group with the highest price coverage (product cards, rows or list items)
  - tool: extract_records
    purpose: "fields: title (title), price (price), quantity (quantity), link (link)"
  - tool: calculate_unit_prices
    purpose: targetUnit from the user's words (oz, lb, 100g, fl oz, unit) or auto
  - tool: add_labels
    purpose: use calcId so labels are computed, never typed by the model
  - tool: reorder_group
    purpose: calcId, direction asc, only if the user asked to rank or sort; unrankable items go last
---

# Preconditions

Public page, visible repeated product cards with explicit prices and quantities. No authentication or checkout. Preserve original amounts and links.

# Steps

1. Inspect page and find repeated groups.
2. Extract actual displayed product name, price, currency and quantity; retain source text.
3. Normalize compatible units and calculate deterministic unit price. Leave missing or ambiguous records unranked.
4. Add clearly marked computed labels; reorder only when safe, otherwise render a comparison table.
5. Verify numeric order, label values, record coverage and unchanged source prices/links. Offer undo.

# Failure handling

Incompatible units, currency mismatches, missing values, stale nodes and ambiguous grouping must be reported, never guessed. Re-inspect before applying this recipe to a new page. This recipe is a hint, not executable code or permission.

Implementation: `lib/tools/units.ts` (parsing, normalization), `lib/tools/executor.ts` (labels, reorder, independent `sorted_by_unit_price` verification).

See [tool contract](../tools/contracts.md) and [acceptance tests](../evals/acceptance.md).
