# Session 2026-12-12 — Phase 10 integration

## Task

Implement the experimental robot planner and offline ML stack in one unmerged PR. No training.

## Changes

- Connected simulator truth, corrected localization, ten stages, reward v2, two teachers and paired
  evaluation through the real controller. Added bridge determinism to CI.
- Gated optional model loading on both simulator and hardware evidence. Bound map v2 by hash across
  training, resume, export and inference. Added frozen map evaluation and calibration diagnostics.
- Kept manual return in the active session, masked non-return options after reserve exhaustion,
  prevented repeated decisions while retracing breadcrumbs, required crossing evidence for passage
  edges and routed revisits through the zone graph. See ADR-032 and docs 23–25.

## Verification

- Typecheck, lint, 44 critical tests (334 ms), bundle check, simulator (30 scenarios + autonomy smoke),
  repeated bridge mission (19 decisions). Replay command passed with zero regression recordings.
- Temporary CPU PyTorch 2.15.0 models with random parameters matched TypeScript within 1e-7.
  Two Python workers ran inference-only rollouts. A temporary validation shard supplied four map crops
  for dense and sparse evaluation. No optimization or model artifacts committed.
- Ten paired validation smoke missions are recorded in doc 25 §5. The experimental planner missed
  connected zones and ended with less coverage. Keep it opt-in.

## Not verified

Training and model quality, held-out gates and [phone acceptance](../../docs/manual-tests/phase-10.md).
The return target is the origin. Charging-base detection remains open.

## Decisions and questions

ADR-032, Q26 and Q27. This entry supersedes intermediate verification notes for the two tracks.

## Next steps

1. Measure hardware impact errors, investigate incomplete zones and repeat paired benchmarks.
2. Train offline per doc 24 when requested. Keep Classic as default pending both gates.
