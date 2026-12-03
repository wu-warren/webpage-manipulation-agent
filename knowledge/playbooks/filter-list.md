---
type: Transformation Recipe
title: Filter repeated items
description: Show only the items of a list that match a field condition, hiding the rest reversibly.
tags: [filter, repeated-elements, listing]
x-wma-status: implemented
x-wma-recipe-version: "1"
x-wma-intent: filter
x-wma-requires: [repeated_group]
x-wma-steps:
  - tool: find_repeated_groups
    purpose: find the list
  - tool: extract_records
    purpose: extract the field to filter on (text with hint, number, price)
  - tool: filter_group
    purpose: datasetId + where {field, op, value}; unknown values never match numeric filters
---

Filtering never edits item text. An empty result hides nothing and is reported.
