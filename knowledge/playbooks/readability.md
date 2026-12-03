---
type: Transformation Recipe
title: Readability boost
description: Increase font size, line height and measure of the main text with contrast guards.
tags: [reading, accessibility, typography, readability]
x-wma-status: implemented
x-wma-recipe-version: "1"
x-wma-intent: readability
x-wma-requires: [main_content]
x-wma-steps:
  - tool: inspect_page
    purpose: locate mainContent ref
  - tool: set_styles
    purpose: "on main content: font-size 18px, line-height 1.6, max-width 720px, readable font family, dark text color"
---

`set_styles` rejects changes that drop contrast below 4.5:1 or fonts below 10px and rolls them back.
