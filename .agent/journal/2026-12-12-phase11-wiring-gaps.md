# Session 2026-12-12 — Closing the Phase 11 wiring gaps

## Task

Close the code gaps the Phase 11 docs pass recorded ([previous entry](2026-12-12-phase11-autonomy.md)),
build a true pre-Phase-11 baseline, explain a short decision trace, and document Phase 13B (ADR-042).

## Changes

- **Telemetry age** (ADR-039): `BehaviorContext.telemetryAgeMs`, measured by the runtime and the
  simulators on the brain clock, reaches the recovery ladder; `staleTelemetry` can now fire.
- **Evidence-point hints** (ADR-038): `Phase10Explore` is the only place hints are applied, on the
  phone (`phase10Models` returns `{ decide, geometryHints }`, hints time-boxed at 200 ms) and in
  `mission.ts`. A hint failure drops the policy for the session.
- **Bounded loop-closure correction** (ADR-037): `boundedPoseCorrection` (≤ 0.15 m translation,
  never heading, refused without 2 cm held-out improvement, after a recent ambiguity, or with > 6°
  heading residual); `PoseCorrection` brain event applied through `CorrectedOdometry.shift` and the
  baseline mapper's `setPose`. The engine no longer moves keyframes by itself. Offline only.
- **Ablations** (ADR-043): `useZoneGraphRouting`, `useRecoveryLadder`; evaluator variants
  `heuristic-p10` (frozen `ee3f506` planner in `tools/ml/phase10/p10/`), `heuristic-p11-off`,
  `-lookahead`, `-zonegraph`, `-recovery`.
- **Traces**: `traces.ts` asserts it traced every decision and prints how the mission ended.
- **Docs**: ADR-042 (cue gate), ADR-043; ADR-037–039; docs 02, 13, 15 (Q32, Q34), 21, 23, 25; `AGENTS.md`.

## Verification

- typecheck (app + tools), lint, 68 critical tests (~0.7 s), `check:phase10` (47 matched decisions,
  unchanged: every new path is off by default or a no-op in the simulator), `check:sim`,
  `check:ml-bundle`, `check_phase12c.ts`.
- `heuristic-p10` vs an `ee3f506` worktree: 18/18 missions identical (stages 1, 4, 7–10 × seeds
  1200–1202; every decision's features and mask, every metric). Worktree removed.
- Evidence-point hints ran end to end with the offline research weights (`--variants gru`).
- Small paired run, 36 validation missions per variant (doc 25 §6.5): `heuristic` − `heuristic-p10`
  coverage −0.131 [−0.183, −0.081], zones + home −0.125 [−0.208, −0.042], actually home +0.056.

## Not verified

- No hardware. The bounded correction never fired in the simulator (all 22 proposals in 6 missions,
  and none in 24, lacked held-out evidence), so its effect is unmeasured.
- The offline Phase 10 policy was trained with route-cost hint queries; with evidence points its
  inputs differ. Not retrained.
- Phone CPU time for hints and policy (Q33).

## Decisions and questions

- Stage 7 seed 1200 has 2 decisions because the mission really has 2: a 45 s perimeter trace, then
  the robot stands in a one-cell saddle at a doorway jamb where A*'s start escape (strictly clearer
  steps only) finds no exit, so every candidate is unreachable and it returns home with 187 s left.
  Same at `ee3f506`. A bounded level-clearance fallback fixed that mission but changed 6 of 18
  baseline missions in both directions, so it was not committed (Q34).
- Zone-graph routing never fires on stages 7–10 seeds 1200–1205: no `ReturnToZone` candidate and no
  `graph` home route in 948 decisions.
- The Phase 11 planner covers less than the frozen pre-Phase-11 planner on these seeds, and so does
  every single-switch ablation and `heuristic-p11-off`: the loss is mostly in the 11B pool/scoring or
  the 11E hypotheses, which no switch removes.

## Next steps

1. Find where the coverage goes (funnel, taxonomy, per-stage traces of `heuristic` vs `heuristic-p10`)
   before more Phase 11 work; then the full benchmark on stages 1–18 with Classic.
2. Independent review of `boundedPoseCorrection`, `LoopClosureEngine.applyCorrection` and
   `CorrectedOdometry.shift` (localization path; no `brain/slam/` change).
3. Benchmark the A* escape fallback separately (Q34).
4. 13B phone check; Phase 13A sessions A and B.
