# 21a — Research A: localization and return home, short experiments (appendix to doc 21)

Copied from `tools/ml/runs/research-a/EXPERIMENTS.md` (git-ignored scratch, 2026-12-11), edited for clarity;
numbers and commands are exact. The scratch code (`harness.ts`, `correctors.ts`, `returnFix.ts`, `rlpatch.ts`,
`experiments.ts`, `run.ts`) is not in the repository; the commands below only run in that scratch folder. The
shipped implementation and its own 120-episode gate are in [doc 21](21-localization-return-home.md); it ports
`WallLines` + the ReturnHome fix with the changes listed there (inlier-gated fallback, adaptive kernel width,
bounded CPU), so its numbers differ from these.

Agent A, research phase. All code was scratch under `tools/ml/runs/research-a/` (git-ignored); no tracked file
was modified. Everything is simulator-only (`app/src/sim/`), nothing was run on the real BB-8.

## Setup shared by all experiments

- **Episodes:** the Phase 9 test split, the same episodes as the 9B gate and `runs/diag/`:
  layout `layoutSeed('test', i)`, episode seed `mixSeed(1, i)`, randomized noise `randomNoise(seed)`
  (scale ±3 %, turn bias ±1.5 %, locator noise, wall slip, head knocks), battery 6–15 min, Low at 15 %
  (forces ReturnHome), Critical at 3 %. `i = 0..47` (8 rooms per category) unless noted; `0..23` for the
  cheaper runs. Single process, Bun 1.4.4, ~2.5 s CPU per episode.
- **Harness:** `harness.ts` re-implements `tools/ml/rl/env.ts`'s classic loop (100 ms ticks, live
  `BaselineMapper`, `AutonomyController`) with hooks: an odometry *corrector* between the locator and the
  mapper, optional Gaussian noise on the firmware impact direction, and a patched `ReturnHome`.
  **Validated:** episodes 0–11 reproduce `runs/diag` classic exactly (same 7/12 returns, same ATE/home error),
  and 48-episode classic success 62.5 % matches the gate's 63 % (120 episodes).
- **Metrics** (`summarize` in `harness.ts`): *success* = ReturnHome re-anchored (BB-8 *believes* it is home);
  *within 15 cm* = success and the true distance to home < 0.15 m (it is *really* home — the user-visible
  metric); *home err* = true distance at re-anchor (successes); *final dist* = true distance from home at
  episode end, failures included; *ATE* = RMS over the episode of |mapper pose − true pose| (RMS over
  episodes, and median); *time home* = ReturnHome start → re-anchor.
- Commands: `cd tools/ml/runs/research-a && bun run.ts <experiment> <from>:<to> out-<experiment>.json`
  (experiments defined in `experiments.ts`); RL runs: `bun rlpatch.ts <classic|rl> <raw|robust> <fix|nofix> 0:24 out.json`.
- **Noise / variance:** 48 episodes give a ±7 pt binomial standard error on a 60 % rate and ±3 pts near 95 %.
  Closed-loop runs are chaotic: changing anything changes the trajectory, so single-episode comparisons are
  noisy (E1 `noSlip` came out *worse* than baseline by chance). Only differences > ~15 pts at n = 48 are firm.

## E0 — classic baseline (48 episodes, 122 s wall)

| success | within 15 cm | home err median | final dist mean | ATE RMS / median | time home median |
|---|---|---|---|---|---|
| 62.5 % | 50.0 % | 0.094 m | 0.70 m | 0.449 / 0.130 m | 7.9 s |

18 failures, all `returnFailed` (ReturnHome gave up), as in the diag.

## E1 — which noise causes the failures? (ablation, 48 episodes each, ~2 min each)

Hypothesis: heading drift (gyro turn bias, which also rotates the locator) dominates, not slip.

| noise | success | within 15 cm | ATE RMS / median |
|---|---|---|---|
| all (E0) | 62.5 % | 50.0 % | 0.449 / 0.130 |
| turn bias = 0 | 81.3 % | 66.7 % | **0.070** / 0.060 |
| wall slip = 0 | 52.1 % | 22.9 % | 0.367 / 0.187 |
| perfect odometry (no bias, slip, scale, locator noise) | 91.7 % | 91.7 % | 0.004 |

Conclusion: removing turn bias alone cuts ATE RMS **6.4×**. Slip is not the driver (its run is within
closed-loop noise of the baseline). Even with perfect odometry, ReturnHome gives up in 4/48 (8 %):
the planner/docking needs its own fix.

## E2 — oracle heading correction (48 episodes)

Corrector rotates each locator delta by −ε(t) with ε = b/(1+b)·Ψ (Ψ = unwrapped IMU yaw), b = the
episode's true turn bias. Upper bound for any heading-drift estimator, and what a *persisted*
per-robot calibration would give from the first minute if b is stable across sessions.

| | success | within 15 cm | home err median | ATE RMS / median |
|---|---|---|---|---|
| oracleB | 89.6 % | 79.2 % | 0.080 m | 0.072 / 0.055 m |

## E3 — rule fix only: ReturnHome never gives up (`returnFix.ts`, 48 episodes)

On any ReturnHome failure (no route, approach GoTo failed, dock timeout, left dock zone): reset, drive
straight toward home for ≤ 6 s with a back-off + sidestep on each touch (pushes through drifted
"phantom" walls), then replan. Gives up only when the battery goes Critical.

| | success | within 15 cm | home err median | final dist mean | ATE RMS |
|---|---|---|---|---|---|
| baseline | 62.5 % | 50.0 % | 0.094 | 0.70 m | 0.449 |
| baselineFix | 81.3 % | 58.3 % | 0.104 | 0.46 m | 0.467 |

Conclusion: the rule fix converts give-ups into "returned" (9 now die of battery while retrying), but
**it docks at the wrong place**: really-home only +8 pts. The odometry, not the planner, is the bottleneck.

## E4 — online heading-drift estimator from collision directions ("Manhattan" consistency)

Idea: most room walls are mutually perpendicular. The firmware collision packet gives the impact direction
in the robot frame; with the IMU heading it gives the wall normal φ in the odometry frame. For wall hits,
φ = α + ε(t) (mod 90°), with ε the heading drift. Fit ε = b·Ψ (+ c·t optional) over all contacts.

Development notes (each found on single episodes, `dbg*.ts`):
1. v1 (`ManhattanCorrector`, plain mean-resultant over a b grid): **worse** than baseline
   (within 15 cm 8 %, ATE median 0.31 m; `out-manhattan.json`). Two bugs of method: (a) using the
   last 10 Hz yaw sample before the collision biases φ by the wall-follow arc rate (8° per tick) with a sign
   that correlates with the turn direction, i.e. with b·Ψ; using the first yaw sample *after* the collision
   makes residuals ~0.1° in sim. (b) The plain resultant is not robust: a few off-axis contacts (legs,
   corners, head knocks) at large |Ψ| decide b.
2. v2 (`ManhattanKF`, Kalman on [ε, b] with 3σ gating): greedy, early outliers corrupt b (ep 3, 12).
3. v3 (`RobustManhattan`): MAP grid search of α (near the mode of the first 6 contacts) and b with a
   heavy-tailed kernel 1/(1+κ(1−cos 4r)) and a Gaussian prior b ~ N(0, 0.01²), refined locally;
   refit after each contact (≈1 M kernel evaluations per refit; ~1 s extra CPU per 10-min episode).
   Single-episode b errors ≤ 0.0005 vs truth (e.g. ep 3: −0.00575 vs −0.00616).

| (48 episodes) | success | within 15 cm | home err median | final dist mean | ATE RMS / median |
|---|---|---|---|---|---|
| robust | 85.4 % | 50.0 % | 0.133 | 0.32 m | 0.156 / 0.105 |
| robustFix | 95.8 % | 58.3 % | 0.128 | 0.17 m | 0.164 / 0.105 |

Conclusion: heading estimation alone fixes most *give-ups* (ATE RMS 2.9× lower) but not accuracy at the
dock: the drift accumulated before b converges stays in the position, and slip/locator noise remain.

## E5 — + retro re-integration + wall-line re-anchoring (`WallLines`, 48 episodes, 135 s)

Adds (a) when b changes, re-integrate the whole raw locator history with the new drift (pose jump, set
directly in the mapper, no free-space painting); (b) "touch known walls to re-anchor": each inlier contact is
assigned to a Manhattan wall line (direction k, offset along its normal, extent); after 3 touches a wall is
established and every later touch corrects the pose along its normal (gain 0.5). Plus the E3 ReturnHome fix.

| (same 48 episodes) | success | within 15 cm | home err median | final dist mean | ATE RMS / median | time home |
|---|---|---|---|---|---|---|
| classic (E0) | 62.5 % | 50.0 % | 0.094 m | 0.70 m | 0.449 / 0.130 m | 7.9 s |
| **linesFix** | **97.9 %** | **93.8 %** | **0.072 m** | **0.084 m** | **0.100 / 0.072 m** | 8.3 s |
| perfect odometry (E1) | 91.7 % | 91.7 % | 0.050 m | 0.19 m | 0.004 | 9.2 s |

Gains vs classic: not really home 50 % → 6 % of episodes (**8× fewer**), mean true distance from home at the
end 0.70 → 0.084 m (**8.3×**), ATE RMS **4.5×**, median 1.8×. The one non-return died of battery while
retrying. linesFix beats "perfect odometry" on success only because the latter lacks the ReturnHome fix.

## E6 — robustness: impact-direction noise (σ = 15°, i.i.d. per contact; episodes 0–23)

The simulator reports the impact direction exactly; the real firmware's accuracy is unmeasured.

| (episodes 0–23) | success | within 15 cm | home err median | final dist mean | ATE RMS / median |
|---|---|---|---|---|---|
| classic | 66.7 % | 54.2 % | 0.074 | 0.54 m | 0.295 / 0.114 |
| baselineFix | 87.5 % | 58.3 % | 0.123 | 0.39 m | 0.320 / 0.126 |
| robustFix (exact impact) | 100 % | 58.3 % | 0.135 | 0.13 m | 0.113 / 0.098 |
| linesFix (exact impact) | 100 % | 95.8 % | 0.070 | 0.078 m | 0.083 / 0.070 |
| linesN15Fix (σ 15°, tuned σ_z 15°, angle tol 20°) | 100 % | **45.8 %** | 0.166 | 0.21 m | 0.210 / 0.139 |

Conclusion: **the accuracy gain depends on a usable impact direction.** At 15° noise it still never gives
up and stays 2.5× closer to home at the end than classic, but really-home falls back to the classic level.
(Not tuned further: σ 30° run was cancelled for CPU budget.) Measuring the real collision-direction error is
the first thing to do on hardware (doc 03 lists it as unverified).

## E7 — the same corrector under the shipped 9B RL policy (episodes 0–23, `rlpatch.ts`, 61 s)

`rlpatch.ts` runs the unmodified `tools/ml/rl/env.ts` episode with the trained policy (argmax) and the
trained 9A completer, injecting `WallLines` by monkeypatching `Simulator.step` (impact directions) and
`BaselineMapper.step` (odometry), plus the ReturnHome fix. RL raw numbers are from `runs/diag` (same
episodes, same seeds).

| (episodes 0–23) | success | within 15 cm | home err median | ATE RMS / median | wall cov / sim-min |
|---|---|---|---|---|---|
| RL raw (diag) | 58.3 % | 41.7 % | 0.073 | 0.348 / 0.175 | 0.125 (120-ep gate) |
| **RL + linesFix** | **100 %** | **100 %** | 0.078 | **0.069 / 0.062** | 0.124 |

Conclusion: drift plus ReturnHome giving up is what failed the 9B gate (this run does not separate the two;
E3 vs E5 on classic suggests the corrector carries most of the accuracy). With both, the RL explorer keeps its 1.54×
mapping speed and returns home in 24/24 (n = 24; a 120-episode gate run is still needed).

## Not done (CPU budget ~41 min used of 45)

- No learned model was trained. A learned (GRU) drift estimator or an RL return-home/probing policy was
  not prototyped: E5/E7 leave little headroom on return home in sim (2 % non-returns, all battery), so the
  open question is sim-to-real robustness (E6), which a learned estimator could only address with real data.
- `lines` without the ReturnHome fix, σ 30° noise, time-proportional gyro drift (`yawDriftRadPerS` hook and
  the `c` term exist but were not run), non-Manhattan rooms (all simulated rooms have rectilinear walls).
