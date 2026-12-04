---
type: Transformation Recipe
title: Readability boost
description: Make the main text easier to read (dyslexia, low vision, plain) by restyling text blocks only, never layout containers.
tags: [reading, accessibility, typography, readability, dyslexia, low-vision]
x-wma-status: implemented
x-wma-recipe-version: "2"
x-wma-intent: readability
x-wma-requires: [main_content]
x-wma-steps:
  - tool: readability
    purpose: "preset dyslexia, low_vision or plain (default scope: main content); override fontSize, lineHeight, letterSpacing, wordSpacing, maxLineLength or colors only if the user asks"
---

`readability` adds one scoped stylesheet that restyles paragraphs, list items, captions, table cells and headings. Line length is capped on the paragraphs themselves, so the page grid keeps its widths, margins and positions. Verification checks the computed styles on sample paragraphs, contrast when colors change, and that no main-content text is newly cut off. Blocks inside narrow widgets that cannot fit bigger text are left unchanged and reported.

Do not narrow or centre `<main>`, `<body>` or layout wrappers to shorten lines: inside fixed-width grids that pushes text past a clipping edge (seen on theguardian.com, 2026-12-04). `set_styles` and `add_css` steps that newly cut off text are rolled back.

See [tool contract](../tools/contracts.md).
