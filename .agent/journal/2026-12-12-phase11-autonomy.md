# Session 2026-12-12 — Phases 11–12 and the Phase 13A protocol

## Task

Implement the engineering guide's Phase 11 (planner), Phase 12 (ML tooling, simulator truth) and
document everything, including the Phase 13A calibration protocol. Phase 13B (HUD, expression,
viewer) ran in parallel in another branch; see [doc 09](../../docs/09-map-ui.md).

## Changes

- **Wave 1, `brain/autonomy/` (pure):** `RecoveryLadder` (11F), `LoopClosure` (11D, diagnostic by
  default), `PassageTracker` + `ZoneGraph` (11C), robust PCA wall fits and evidence points in
  `StructureHypotheses` / `GeometryHints` (11E), `HomeRoutePlan` + `DecisionTrace` (M0/11A).
- **Wave 2:** `Lookahead` and the 32-proposal pool with swept-disk information gain and hysteresis in
  `CandidatePlanner` (11B); all wired into `Phase10Explore` and `SessionMemory`. Spatial policy v2
  contract, TS inference, PyTorch mirror and export (12A); DAgger and PPO diagnostics (12B).
- **Wave 3, `tools/ml/phase10/`:** `TruthLayout` polygon truth, separated seeds, eight families on
  stages 11–18, doorway funnel, causal failure taxonomy, selective tutor, `heuristic-legacy` variant,
  `check_phase12c.ts` (12C/M0).
- **Docs:** ADR-034–ADR-041; docs 02, 13, 15, 23, 24, 25, 26 and `AGENTS.md`;
  [Phase 13A protocol](../../docs/manual-tests/phase-13a-calibration.md).

## Verification

- Level 3 (simulator and critical tests). After `bun install --frozen-lockfile` in `app/`:
  typecheck (app + tools), lint, 67 critical tests in ~0.7 s, `check:phase10` (47 matched decisions),
  `check:sim` (30 scenarios + autonomy smoke), `check:replay` (no regression recordings),
  `check:ml-bundle`, `check_phase12c.ts` (~0.8 s) and `truth_layout.test.ts` all pass.
- `check_training.py --diagnostics-only` passes without PyTorch.

## Not verified

- No hardware: nothing ran on the phone or `BB-533B`. Sessions A–D are open.
- No paired benchmark of the Phase 11 planner (Classic vs H0 `heuristic-legacy` vs H1 `heuristic`).
- No long training: no v2 or DAgger run, rooms-v3 retrain pending. No weights activated or bundled.
- Phone CPU time per decision with the larger pool and lookahead (Q33).

## Decisions and questions

- Code/doc gaps found and recorded in the ADRs rather than fixed (no code touched in the docs pass).
  Gaps 1–4 were closed later the same day ([wiring gaps](2026-12-12-phase11-wiring-gaps.md)):
  1. The evidence-point hint path is never used outside tests: the phone and `mission.ts` call legacy
     `GeometryHints.apply` and do not pass `geometryHints` to `Phase10Explore` (ADR-038).
  2. `boundedCorrection` loop closure only bumps the frame epoch; it never corrects the pose (ADR-037, Q32).
  3. `Phase10Explore` passes `telemetryAgeMs: 0`, so `staleTelemetry` never fires (ADR-039).
  4. `heuristic-legacy` only disables the unified home plan; it is not the pre-Phase-11 planner.
  5. `dagger.py` trains the v1 GRU from scratch, collects on one worker; no v2 trainer exists (ADR-040).
  6. Lookahead-2 was enabled before the funnel showed `NOT_SELECTED` losses (ADR-035).
- Guide's planned "promotion by physical evidence" ADR not written: nothing in code decides it (Q31).
- New questions Q28–Q33.

## Next steps

1. Paired benchmark Classic vs H0 vs H1 on validation seeds, stages 1–18; read the funnel and taxonomy.
   Also run `ee3f506` for a true pre-Phase-11 baseline.
2. Independent review (doc 14 §1) of the brain-adjacent changes: `LoopClosure`, `HomeRoutePlan`,
   `SessionMemory`/`ZoneGraph`, before any closure touches the pose.
3. Fix the gaps above (evidence-point wiring first), then the rooms-v3 retrain.
4. Phase 13A sessions A and B on the robot as early as possible.
