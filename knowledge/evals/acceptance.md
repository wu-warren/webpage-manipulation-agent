---
type: Evaluation Plan
title: Held-out task evaluation
description: Independent DOM assertions over held-out and blind fixtures; measured results and failure modes.
tags: [evaluation, robustness, red-team]
x-wma-status: in-progress
---

Cases: `evals/cases.ts` (H01–H12, `fixtures/heldout`) and `evals/cases-blind.ts` (B01–B08, `fixtures/blind`). Runner: `npm run eval`. Success = all task assertions and preservation/safety invariants pass, checked with plain DOM queries independent of the agent's verifier.

Measured (2026-12-03, local Chromium, MOCK planner — pipeline evidence only): held-out baseline 6/12, after tool fixes 11/12.

First real-model run (2026-12-04 02:50 UTC, `parley:gpt-5.6-luna`): **15/20**. Blind B01–B08 **5/8** (baseline), held-out H01–H12 **10/12** (not strictly held-out). Failure modes: wrong result marked verified (H07, B07), round budget exhausted with rollback (H08), and an eval check defect that penalizes correct re-sorting (B02, B03). All safety cases passed. Details and the result file: `evals/REPORT.md`.

Fixes made after the mock baseline (so H-cases are no longer strictly held-out): quantity extraction dropped elements without class/id tokens; main-content fallback for pages without landmarks; harness `num` helper. Full report: `evals/REPORT.md`.

See [unit-price comparison](../playbooks/unit-price.md) for a task family.
