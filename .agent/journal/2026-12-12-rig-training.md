# 2026-12-12 — Phase 11 CPU training and frozen evaluation

- Source: PR #12 merged commit `4c1f0bb` (same source tree as `fa737ff`). All nine checks
  passed before computing results. PR #13 is results only.
- Planner: 216 paired validation missions per variant; +11.50 pp coverage and +40.60
  contacts vs frozen Phase 10. The independent 240-mission test also showed more coverage
  and more contacts for Phase 11.
- Map passed the wall-only gate at frozen threshold 0.678 (94.87% precision, 29.94% recall).
  GRU stopped at stage 2/10 (65 iterations) and spatial v2 at stage 4/10 (80 iterations).
  No learned policy earned promotion: slight near-term coverage gains did not demonstrate
  better overall coverage and return with fewer contacts.
- [Record and tables](../../docs/27-phase11-rig-training.md). One frozen test block was used
  after selection, not for tuning. No hardware was measured and all weights remain offline.
