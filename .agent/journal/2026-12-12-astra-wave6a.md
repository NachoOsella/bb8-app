# 2026-12-12 — Phase 11 exploration and return

- Reproduced the 0.227 versus 0.358 coverage gap at `4ed3453`. Decision traces showed
  saturated lookahead scores, missed initial wall traces and repeated recovery interruptions.
  ADR-035 and ADR-039 now describe contact opportunity, remaining-range lookahead and
  one approach switch per escalation with window-local progress. ADR-034 records an opt-in
  4 cm docking radius. Classic and frozen P10 retain 6 cm.
- [Doc 25 §6.6](../../docs/25-mission-evaluation.md#66-wave-6a-diagnosis-and-paired-validation)
  gives paired intervals, diagnostics, rejected experiments and commands. Coverage versus
  P10 rose by .049, .076 and .100 on three blocks of 36, 72 and 72 validation missions.
  Actual arrivals changed by +3, −1 and +1. More contacts, missed crossing records, no
  graph-mode home win and Q34 remain open. The last block also saw more stalls.
  No test-split tuning, weights, phone or robot sessions. Use Phase 13A session C for docking.
- All 1,510 decision inputs and masks matched the original frozen planner on 108 missions.
  Bridge replay stayed deterministic for both observation versions. Decision count changed
  47 → 37 after eliminating repeated recovery switches and 37 → 20 with longer traces.
- Typecheck, lint, 69 critical tests (<1 s), phase10, sim, replay, bundle, phase12c,
  diagnostic and full CPU PyTorch training checks passed for each retained behavior change.
