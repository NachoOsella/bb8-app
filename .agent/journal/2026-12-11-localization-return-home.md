# Session 2026-12-11 — Better localization & return home (implementation agent H)

## Task

Brief impl-H: port research A's wall-line corrector into the app, add a return home that keeps trying, behind one
Setup toggle (off by default), with a gate on the 9B held-out test episodes. Full write-up:
[docs/21-localization-return-home.md](../../docs/21-localization-return-home.md).

## Changes

- `app/src/brain/localization/` (new): `WallLineCorrector` (turn-bias fit from bump directions, history
  re-integration, wall-line re-anchoring, z-score engagement with fallback to raw odometry, bounded CPU),
  `CorrectedOdometry` (adapter for the mapper), tests.
- `app/src/brain/map/BaselineMapper.ts`: `setPose()` hook (re-integrated pose without painting).
- `app/src/brain/behaviors/ReturnHome.ts`, `types.ts`: `persistentReturnHome` context flag; when set, reset and
  retry with a direct approach (back off / sidestep) and relaxed replanning, bounded by 5 min and by the existing
  STOP / lift / battery priorities. Classic path unchanged when off.
- `app/src/runtime/liveMap.ts`, `Runtime.ts`: toggle wiring (`setBetterLocalization`), state for Diagnostics,
  `loc` recording lines. `recorder/schema.ts`: `loc` line. `Setup.tsx`, `Diagnostics.tsx`: toggle row and block.
- `app/src/sim/`: `impactDirectionNoiseDeg` noise parameter (default 0, no RNG draw at 0).
- `tools/ml/rl/env.ts`: episode options `localization`, `noise`, `dynamics`; new metrics.
- `tools/ml/home/evaluate.ts` (gate), `tools/ml/home/bench.ts` (latency); root script `ml:home-gate`.
- Docs: 21, 21a (research appendix), manual test `docs/manual-tests/localization-return-home.md`.

## Verification

- Verification level reached: 4 (simulator gate); nothing on the robot or a phone.
- Tests: 3 added (corrector bias fit, fallback on random directions, persistent return home stops at critical
  battery); pass.
- Simulator: gate passed on 120 test episodes (classic, 0°: really home 35 % → 88 %, return home 63 % → 97 %,
  ATE RMS 0.465 → 0.191 m). RL with the toggle: really home 24 % → 90 %. See doc 21 §6.

## Not verified

- Real impact-direction convention and accuracy, real turn bias, Hermes timing, stutter: manual test steps 1–2
  and 10 in `docs/manual-tests/localization-return-home.md`.

## Decisions and questions

- ADR-030 in docs/01-decisions.md (text also in doc 21 §3).
- Bias persistence across sessions not built (optional in the brief; default off anyway).
- At 15° impact-direction noise the corrector correctly stays off; only the persistent return helps there.

## Next steps

1. First hardware step: measure impact-direction error and turn bias on BB-533B (manual test steps 1–2).
2. If the real error is >8°, consider fitting with a gyro-only bias estimate or wall-following contacts.
3. Revisit the 9B gate's coverage-per-collision check with the toggle on (ratio ≈0.93, still fails).
