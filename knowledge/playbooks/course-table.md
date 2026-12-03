---
type: Transformation Recipe
title: Catalog to table
description: Turn a repeated course or listing catalog into a sortable agent-generated table with original links.
tags: [catalog, courses, table, extraction]
x-wma-status: implemented
x-wma-recipe-version: "1"
x-wma-intent: table
x-wma-requires: [repeated_group]
x-wma-steps:
  - tool: find_repeated_groups
    purpose: find the repeated entries (code coverage is a strong signal for courses)
  - tool: extract_records
    purpose: "fields: code (code), title (title), units (number, hint 'units credits'), schedule (text, hint 'schedule meets time'), link (link)"
  - tool: render_table
    purpose: anchor at the group's parentRef, position before; optional sortBy/where; missing values print as unknown
---

The table is built from server-side extracted data with text-only cells and validated http(s) links. Verification compares every rendered cell with the dataset. Original entries stay in place unless the user asks to replace them (`hideOriginal`).
