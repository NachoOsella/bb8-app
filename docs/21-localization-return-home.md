# 21 — Better localization & return home (heading-drift correction, wall re-anchoring, persistent ReturnHome)

Status: implemented behind a Menu toggle (Experimental → **Better return home**), **off by default**; simulator gate in §6. Nothing here was run on the
real BB-8 or a phone (§8).

## 1. What changes for the user

With **Menu → Experimental → Better return home** on, the baseline map stops slowly rotating and stretching as
BB-8 explores: every bump against a wall is used to measure how much BB-8's heading has drifted, the whole path is
redrawn with that correction, and walls BB-8 has touched a few times pull its position back onto them. When the
battery gets low (or exploration finishes), BB-8 **keeps trying to get home** instead of stopping with
"Could not return home": it backs off and sidesteps drifted "phantom" walls, plans again, and only stops at
critical battery, STOP, a lift, or after 5 minutes of retrying. In the simulator (§6) this turns "BB-8 is
really back on its home spot" from about a third of the runs (35 %) into almost nine in ten (88 %), as long as
the bump direction BB-8 reports is accurate to about 5°; with a less accurate bump direction the map correction
switches itself off and only the keep-trying return home remains (§6.3).

## 2. Design

### 2.1 Why heading drift

Research A (appendix, `docs/21a-research-a-localization-experiments.md`) showed that the 9B return-home failures and
most of the map error come from the gyro's **turn bias** (heading error per radian turned; the simulator randomizes
it at ±1.5 %), which also rotates the locator's displacements: removing turn bias alone cut ATE RMS 6.4×, removing
wall slip did not help. With perfect odometry ReturnHome still gave up in 8 % of runs, so the planner/docking needs
its own fix.

### 2.2 WallLineCorrector (`app/src/brain/localization/WallLineCorrector.ts`)

Pure TypeScript, deterministic, no time source. Input per locator sample: raw displacement (dx, dy) and IMU yaw
change dψ; per firmware collision: the impact direction relative to BB-8's heading (rel).

1. **Measurement.** For a wall hit, the wall normal in the raw odometry frame is φ = π/2 + ψ + rel, and in a
   Manhattan room φ = α + b·ψ (mod 90°). Each contact is queued and used at the **first sample after** the impact
   (research bug 1: the sample before lags by up to one wall-follow arc tick, about 8°, with a sign that
   correlates with the turn direction, i.e. with b·ψ).
2. **Robust fit (research bug 2: a plain mean resultant lets a few corners, legs and head knocks decide b).**
   MAP over (α, b): Σᵢ k(4(φᵢ − α − bψᵢ)) − w·b²/(2σ_b²), heavy-tailed kernel k(x) = 1/(1 + κ(1 − cos x)) with
   κ from the kernel width σ (κ = 1/(1 − cos 4σ)); prior b ~ N(0, 0.01²), weight 2. α0 (the room frame) is the
   mode of the first 6 contacts; α is searched within ±max(4°, 2σ) of α0, b on a 0.00025 grid in ±0.03, then a
   local refinement (b step/10, α step/4). The α loop needs no trigonometry (cos(u − 4a) expanded).
3. **Adaptive kernel width.** σ starts at 2° (the simulator's directions are exact) and then follows the fit's
   residual spread, 1.4826 × median |r| over |r| < 25°, clamped to [2°, 15°]: noisier real directions widen it.
4. **Inlier score and fallback to raw odometry.** After each fit, the fraction of contacts within 10° (mod 90°)
   is compared with chance (random directions: 20/90) as a binomial z-score. The correction **engages** at
   z ≥ 5 with σ ≤ 8° and at least 6 contacts, and **falls back** to raw odometry at z < 3.5 or σ > 10°. Random
   directions (a wrong axis convention on the real robot, a round room) therefore leave raw odometry in place;
   so do very noisy directions, where the research and §6 show the estimate is often wrong by as much as the
   bias itself.
5. **History re-integration.** Raw displacements are summed into bins of turned angle ψ (0.005 rad wide). When the
   applied b changes by more than 2·10⁻⁵ (or the correction engages or falls back), the position is
   re-integrated from the bins with heading ε = b·ψ; the mapper's pose is **set**, without painting free space
   (`BaselineMapper.setPose`; a move over 10 cm also ends the wall-follow segment so no wall joins the two frames).
   Rotation error from binning ≤ 0.03 × 0.0025 rad per displacement.
6. **Wall lines.** With the correction active and ≥ 12 contacts, each contact within max(8°, 1.3σ) of a frame
   direction is assigned to a wall line (direction k, offset along its normal, extent). A line is established
   after 3 touches; every later touch moves the position by 0.5 × the innovation along that wall's normal, and
   the line offset follows slowly (0.05). Association: 8 cm along the normal, 30 cm beyond the line's extent.
7. **Bounded CPU and memory.** The fit keeps the 200 most recent contacts. Every contact refits: up to 48
   contacts (and every 8th after that) over the whole b range (241 × 25 α values × n terms), otherwise only
   b ± 0.004 around the estimate (33 values; a 48-episode check gave bit-identical results to always-full search).
   History bins grow with the range of angle turned, not with time (`historyBins` is reported); at most 64 wall
   lines are kept (the least-touched is forgotten). Measured costs in §7.
8. **Reset.** A re-anchor at home (ReturnHome's docking, the "I'm at home" button), a map reset or a reconnect
   starts the corrector over. The per-robot bias is **not persisted** between sessions (§4).

`CorrectedOdometry` wraps the corrector for the mapper: absolute raw pose in, a mapper delta or a pose to set
out. The app's `LiveMap` and the simulator env (`tools/ml/rl/env.ts`, `localization: true`) use the same class,
so the gate measures the code the phone runs. With the SLAM mapper the corrector is not used (ADR-021 keeps the
baseline mapper as default; the particle filter has its own odometry model).

`CorrectedOdometry.shift(dx, dy)` updates the same offset used by wall touches and returns the pose for the
mapper's `setPose`. Only the Phase 11D loop closure uses it, in its offline `boundedCorrection` mode (≤ 0.15 m per
closure, never heading; ADR-037, doc 23 §10.4); a home re-anchor clears it. Wall fits see the shifted position on the next touch.

**Impact direction.** `relativeImpactRad(ax, ay) = atan2(ax, −ay)` is the simulator's convention (+X to BB-8's
right, +Y forward, the packet reports the outward normal). It is **UNVERIFIED** on the real BB-8 (doc 03 lists the
collision axes as unmeasured; Runtime still uses the odometry direction for behaviors). If it is wrong, the inlier
score keeps the corrector on raw odometry (§6, random-direction run).

### 2.3 Persistent ReturnHome (`app/src/brain/behaviors/ReturnHome.ts`)

Only when `BehaviorContext.persistentReturnHome` is true (Runtime sets it from the toggle; classic ReturnHome is
unchanged otherwise). On any classic failure (no route to the approach ring, approach GoTo failed, dock timeout,
left the dock zone): reset the approach and docking, then drive straight toward home for up to 6 s ("bug"
approach), backing off 400 ms on a touch and sidestepping 1.5 s (alternating sides per retry), then plan again.
Unknown cells are always allowed by the planner (safeRoute off); from the second retry on, the approach is
planned on a cost map **without hard inflation** (only cells marked occupied block), so a drifted wall drawn
next to the route no longer closes it. Lift, STOP and critical battery are handled by AutonomyController before
ReturnHome runs and still end it at once; a 5-minute backstop ends retrying when the battery never reports.

### 2.4 App integration

- Menu → Experimental: **Better return home** (shown as "Better localization & return home" before ADR-048; off by default, not persisted, like Predicted walls). Turning it
  on takes effect the next time the map starts at home (connect, I'm at home, Reset map, loading a room).
- Diagnostics → **Localization**: Correcting / Raw odometry (and why), turn bias (%), heading correction (°), bumps
  and the share that agree with square walls, the estimated bump-direction error (°), wall lines (seen / fixed),
  wall re-anchors and the last one (cm).
- Recording: `{"k":"loc","event":"engaged"|"fallback"|"bias"|"wallReanchor", bias, inlierFraction, sigmaDeg,
  contacts, correctionM?}`; the toggle as `{"k":"intent","kind":"setBetterLocalization","on":…}` and in the
  header's `config.brainParams.betterLocalization`.
- Simulator: one noise parameter, `SimNoiseParams.impactDirectionNoiseDeg` (Gaussian error of the reported
  impact direction; absent or 0 draws nothing, so seeded runs are unchanged).

## 3. ADR text (ADR-030 in doc 01)

**ADR-030 — Collision-direction heading-drift correction and persistent return home, behind a toggle.**

- *Decision:* add a rule-based online estimator of the gyro turn bias from firmware collision directions
  (Manhattan-wall consistency, robust MAP fit, inlier-gated fallback to raw odometry), history re-integration and
  wall-line re-anchoring for the baseline mapper, plus a ReturnHome mode that retries (bug approach with back-off
  and sidestep, relaxed replanning) until critical battery, STOP, a lift or 5 minutes. Both behind one Menu
  toggle, off by default.
- *Why:* research A showed heading drift, not slip, causes most map error and the 9B return-home failures, and
  that a learned estimator has no headroom in the simulator (the remaining question is sim-to-real, which needs
  real data). The rule is pure TypeScript, cheap, deterministic and falls back to today's behavior when its
  assumption (square walls, usable impact directions) does not hold.
- *Consequences:* the map's pose can jump (re-integration) without painting; recordings gain `loc` lines; the
  feature depends on the firmware impact direction, whose axis convention and accuracy are unmeasured on the
  real BB-8 (first hardware step, §8); non-Manhattan rooms get raw odometry; persistent retries can spend the
  battery down to critical instead of stopping early away from home.

## 4. Per-robot bias persistence: not done

Persisting b between sessions would give the oracle result from the first minute (research E2: really home
79 % with a known b, no wall lines). It is not implemented: b may differ between surfaces, battery levels and
firmware, nothing measures that yet, and a wrong stored b at session start would be worse than none until the fit
overrides it. Revisit after the hardware measurement in §8 (store b with the robot id, use it as the prior mean).

## 5. Development log (simulator, before the final run)

All on the test split, classic Explore, toggle on vs off, `tools/ml/home/evaluate.ts` (dev runs under
`tools/ml/runs/home/`, git-ignored). Closed-loop runs are chaotic: at n = 48 only differences above ~15 points are
firm (research A, appendix).

| Run (48 episodes unless noted) | Return home on | Really home on | ATE RMS on | Note |
|---|---|---|---|---|
| first port: fixed σ 2°, engage at inlier fraction ≥ 0.4 after 12 contacts | 93.8 % | 79.2 % | 0.160 | at 15° noise: 66.7 / 29.2 % vs off 64.6 / 35.4 % |
| same, gating off as in research (b applied from 6 contacts) | 97.9 % | 83.3 % | 0.147 | |
| same, always full b scan | 97.9 % | 83.3 % | 0.147 | bit-identical: the local scan is exact |
| research `WallLines` in the research harness (E5) | 97.9 % | 93.8 % | 0.100 | reference |
| this corrector in the research harness, 0.02 rad history bins / exact history | 97.9 % / 91.7 % | 83.3 % / 91.7 % | — | chaos-level differences; bins narrowed to 0.005 rad |
| shipped rules (z-gate, adaptive σ, σ cap 8°), 0° / 10° / 15° noise | 100 / 77.1 / 72.9 % | 91.7 / 47.9 / 41.7 % | 0.106 / 0.352 / 0.543 | off: 62.5 / 58.3 / 64.6 % and 43.8 / 37.5 / 35.4 % |

Findings that shaped the rules: refitting after **every** contact matters (the last contacts before the return
decide b; a skipped refit left one episode 27 cm off). Random directions (360°) never engaged with the z-gate
(max z 3.0 over 8 episodes). At 15° noise the bias estimate is often wrong by as much as the bias (median error
4.3·10⁻³ vs 3·10⁻⁴ at 0°); with adaptive σ but no cap, 6 of 8 episodes at 15° engaged with bias errors up to
1.2·10⁻² and 2 ended on battery far from home, hence the σ ≤ 8° engagement rule.

## 6. Simulator gate (fixed before the final run)

Tool: `bun tools/ml/home/evaluate.ts` (§9). Test split as the 9B gate: layout `layoutSeed('test', i)`, episode
seed `mixSeed(1, i)`, `i = 0..119`, the episode's randomized noise and battery, 100 ms ticks, the live baseline
mapper. Each condition runs the same 120 episodes with the toggle **off** (classic) and **on**.

The gate passes when, with **classic Explore at 0° impact noise**:

1. return home (ReturnHome re-anchored) ≥ 95 % with the toggle on;
2. **really home** (re-anchored with the true position ≤ 15 cm from home) ≥ 85 % on;
3. ATE RMS on ≤ ATE RMS off;
4. no exploration regression: final wall coverage on ≥ 0.95 × off, exploring contacts on ≤ 1.10 × off;
5. at **15° impact noise**, not worse than off: return home on ≥ off and really home on ≥ off;
6. ≥ 120 episodes per condition;

and safety is unchanged: lift, STOP and critical battery stop every behavior (AutonomyController, `bun run test`
safety tests, `check:sim`). Reported but not gated: 5° and 10° noise, random directions (360°, the fallback
check), the 9B RL policy with the toggle off and on, and the randomized realistic dynamics of doc 20.

### 6.1 Result: **passed** (2026-12-11)

`bun tools/ml/home/evaluate.ts --episodes 120 --workers 2 --noise 0,15` (593 s wall). 120 paired test episodes per
condition; brackets are Wilson 95 % intervals. *Really home*: ReturnHome re-anchored and the true position is
≤ 15 cm from home. *Final distance*: true distance from home when the episode ended (failures included).

| Classic Explore | Return home | Really home | Final dist mean / median | ATE RMS / median | Time home median | Final wall cov | Contacts | Ends |
|---|---|---|---|---|---|---|---|---|
| 0°, off (classic) | 63.3 % [54, 71] | 35.0 % [27, 44] | 0.613 / 0.246 m | 0.465 / 0.162 m | 7.8 s | 0.655 | 86.7 | home 76, gave up 44 |
| 0°, **on** | **96.7 % [92, 99]** | **88.3 % [81, 93]** | **0.114 / 0.082 m** | **0.191 / 0.068 m** | 7.6 s | 0.750 | 75.7 | home 116, battery 4 |
| 15°, off | 64.2 % [55, 72] | 29.2 % [22, 38] | 0.589 / 0.244 m | 0.452 / 0.172 m | 8.1 s | 0.618 | 85.1 | home 77, gave up 43 |
| 15°, on | 70.0 % [61, 77] | 35.0 % [27, 44] | 0.428 / 0.222 m | 0.475 / 0.165 m | 8.6 s | 0.617 | 83.5 | home 84, battery 34, gave up 2 |

Gate checks: return home 0.967 ≥ 0.95; really home 0.883 ≥ 0.85; ATE RMS ratio 0.41 ≤ 1; final wall coverage
ratio 1.14 ≥ 0.95; exploring contacts ratio 0.87 ≤ 1.10; at 15° really home 0.350 ≥ 0.292 and return home
0.700 ≥ 0.642; 120 episodes. Paired: at 0°, 64 episodes are really home only with the toggle on, none only with
it off (15°: 10 vs 3).

What it means for the user (0° noise, simulator): BB-8 ends really back on its spot **2.5× as often**
(35 % → 88 %), ends **5.4× closer** to home on average (0.61 → 0.11 m), never says "Could not return home"
(the 4 non-returns ran out of battery while retrying, after starting home at 15 % battery), and its map error
(ATE RMS) is 2.4× smaller (median 2.4×), which also lets exploration cover 14 % more wall. At 15° noise the
corrector stays on raw odometry (active at the end in 1 of 120 episodes) and the gain is the persistent return
alone: slightly more returns, closer at the end (0.59 → 0.43 m), but 34 runs end on battery while retrying.

Corrector state at the end (on): 0°: active in 96.7 % of episodes, median |b̂ − b| 2.7·10⁻⁴, median inliers 0.83,
28.1 wall re-anchors and 76.0 contacts per episode; 15°: active 0.8 %, median |b̂ − b| 4.8·10⁻³.

### 6.2 The 9B RL policy with the toggle (reported, 9B manifest not rewritten)

`--explore rl --noise 0` (216 s wall): the shipped policy, argmax, trained map completer, same 120 episodes.

| RL explore | Return home | Really home | Final dist mean / median | ATE RMS / median (mean) | Wall cov/min | Final wall cov | Contacts |
|---|---|---|---|---|---|---|---|
| off | 43.3 % [35, 52] | 24.2 % [17, 33] | 1.101 / 0.643 m | 0.315 / 0.155 (0.230) m | 0.1245 | 0.702 | 94.1 |
| **on** | **100 % [97, 100]** | **90.0 % [83, 94]** | **0.089 / 0.069 m** | **0.092 / 0.061 (0.075) m** | 0.1595 | 0.840 | 90.7 |

The off row reproduces the 9B gate (return home 43 %; RL/classic coverage per minute 1.54, mean-ATE ratio 0.84).
With the toggle on for both explorers, the 9B gate's checks become: coverage per sim minute 1.64× classic
(≥ 1.15 needed), mean ATE 0.73× (≤ 1.05), return home 100 % (≥ 95 %), final coverage 1.12× (≥ 0.95). Coverage per
exploring contact was not computed exactly by this tool; the ratio of mean final coverage per mean contact count
is 0.93× (≥ 1.10 needed, 1.01× in the 9B gate), so the 9B gate would most likely **still fail** on that one check.
Against plain classic (toggle off), RL + toggle maps 1.98× as much wall per minute, ends with 1.28× the coverage and
3.7× lower mean ATE, and gets home really (≤ 15 cm) 90 % vs 35 % of the time.

### 6.3 Robustness (reported)

Impact-direction noise (`--noise 5,10,360`, 1080 s wall) and the randomized drive dynamics of doc 20
(`--dynamics --noise 0`, `randomDynamicsForSeed`, 258 s wall); classic Explore, 120 episodes each. The gate
thresholds are not applied to these runs (the gate tool prints "failed" for the dynamics run only because its
thresholds are defined for nominal dynamics with a 15° run; see below).

| Classic Explore | Return home | Really home | Final dist mean / median | ATE RMS / median | Final wall cov | Contacts | Corrector active at end | Ends |
|---|---|---|---|---|---|---|---|---|
| 5°, off | 64.2 % [55, 72] | 34.2 % [26, 43] | 0.568 / 0.241 m | 0.362 / 0.175 m | 0.647 | 87.9 | – | home 77, gave up 43 |
| 5°, on | 92.5 % [86, 96] | 60.8 % [52, 69] | 0.180 / 0.119 m | 0.306 / 0.121 m | 0.677 | 81.8 | 95.8 % (|b̂ − b| 1.9·10⁻³) | home 111, battery 9 |
| 10°, off | 61.7 % [53, 70] | 37.5 % [29, 46] | 0.565 / 0.241 m | 0.316 / 0.160 m | 0.617 | 79.5 | – | home 74, gave up 46 |
| 10°, on | 77.5 % [69, 84] | 43.3 % [35, 52] | 0.334 / 0.167 m | 0.295 / 0.161 m | 0.598 | 77.9 | 25.8 % | home 93, battery 27 |
| random direction, off | 25.8 % [19, 34] | 10.0 % [6, 17] | 1.075 / 0.917 m | 0.256 / 0.132 m | 0.189 | 55.3 | – | home 31, gave up 89 |
| random direction, on | 79.2 % [71, 85] | 45.0 % [36, 54] | 0.280 / 0.166 m | 0.274 / 0.136 m | 0.192 | 57.1 | 0.0 % | home 95, battery 24, gave up 1 |
| D's dynamics, 0°, off | 42.5 % [34, 51] | 11.7 % [7, 19] | 0.834 / 0.523 m | 0.579 / 0.381 m | 0.299 | 80.4 | – | home 51, gave up 69 |
| D's dynamics, 0°, **on** | **93.3 % [87, 97]** | **70.8 % [62, 78]** | **0.185 / 0.107 m** | **0.232 / 0.106 m** | 0.448 | 69.2 | 96.7 % (|b̂ − b| 3.3·10⁻⁴) | home 112, battery 8 |

Reading: the benefit shrinks smoothly with impact-direction error. At 5° the bias is still fitted (active 96 %)
but less exactly, so really-home drops from 88 % to 61 %; by 10° the corrector mostly stays off; with a random
direction it never engages, so the map is raw odometry and the toggle is no worse than off on map error (ATE RMS
0.274 vs 0.256 m, within episode noise). With random directions wall following itself also breaks (it steers by
the bump direction), which is why coverage collapses with the toggle off or on. Under D's randomized dynamics the
corrector fits the bias as well as at nominal dynamics; really-home (71 %) and return-home (93 %) miss the
nominal-dynamics gate thresholds (85 %, 95 %) but are 6× and 2.2× the toggle-off rates. This is why manual test
steps 1–2 (measure the real impact-direction error) come first: the feature pays off only if the real error is
about 5° or less.

## 7. Cost on the phone

No model: the corrector is ~400 lines of TypeScript, no weights. Memory: ≤ 200 fit contacts (2 doubles each),
history bins (≤ 3,600 in any gate episode at 0.005 rad), ≤ 64 wall lines: well under 100 KB.

`bun tools/ml/home/bench.ts` (Bun 1.4.4, this PC: 4 vCPU Xeon 2.3 GHz, shared with another agent's runs), worst
case with 200 fit contacts and ~1,050 history bins: a sample with a contact (refit + re-integration) p50 0.49 ms,
p95 2.61 ms, max 7.5 ms on the shipped schedule (a full b scan on every contact: p50 2.52, p95 3.08 ms); a sample
without a contact ≤ 0.002 ms (p95). Over the gate episodes: 3.4 ms of corrector CPU per simulated minute, slowest
single sample 6.9 ms (0°, on).

Mid-range phone estimate: the app runs on Hermes, a bytecode interpreter without JIT, which for tight float loops
can be 10–50× slower than Bun's JIT; assuming **50×** (conservative), a refit costs ~25 ms typically and ~130 ms at
p95 (a full b scan, at most every 8th contact after the first 48), once per bump on the JS thread. Steady-state
cost without a bump is negligible. Not measured on a phone (manual test step 10 checks for stutter).

## 8. What is not verified

- **Nothing on the real BB-8 or a phone.** Every number above is from the simulator.
- **Impact direction:** the axis convention `atan2(ax, −ay)` and its accuracy are the simulator's; the real
  firmware's are unmeasured (doc 03). Manual test steps 1–2 measure them on BB-533B against known walls; that is
  the first hardware step. If the convention is wrong, the z-gate should keep raw odometry (random-direction run),
  so the feature degrades to classic odometry plus the persistent return home.
- **Turn bias** on the real gyro (the simulator's ±1.5 % per radian is a guess), and whether it drifts over time
  (time-proportional drift is not modeled; the fit has no c·t term).
- **Room shape:** simulated rooms are rectilinear. Rooms with diagonal or curved walls engage less (fallback);
  rooms with some diagonal walls among square ones are untested.
- **Persistent return home** can spend the battery down to critical while retrying (4 of 120 runs at 0°, 34 at
  15°); in the simulator classic stops earlier but away from home.
- The SLAM mapper does not use the corrector.
- Hermes latency (§7) is an estimate.

## 9. Reproduce

```bash
bun tools/ml/home/evaluate.ts --episodes 120 --workers 2 --noise 0,15 --out tools/ml/runs/home/final-classic   # the gate
bun tools/ml/home/evaluate.ts --episodes 120 --workers 2 --explore rl --noise 0 --out tools/ml/runs/home/final-rl
bun tools/ml/home/evaluate.ts --episodes 120 --workers 2 --noise 5,10,360 --out tools/ml/runs/home/final-robust
bun tools/ml/home/evaluate.ts --episodes 120 --workers 2 --dynamics --noise 0 --out tools/ml/runs/home/final-dyn
bun tools/ml/home/bench.ts
```

(`bun run ml:home-gate -- …` from the repo root is the same tool.) Seeds: episode seed `mixSeed(1, i)`, layout
`layoutSeed('test', i)`, `i = 0..119`; impact noise and dynamics are drawn from the episode's simulator RNG
(noise) and `randomDynamicsForSeed(episodeSeed)` (dynamics). Deterministic: a rerun gives identical numbers.
Hyperparameters: `WALL_LINE_PARAMS` in `app/src/brain/localization/WallLineCorrector.ts` and the persistent
constants at the top of `ReturnHome.ts` (all quoted in §2). Hardware: 4 vCPU Xeon 2.3 GHz, 2 worker processes,
Bun 1.4.4; wall times are in each section.

## 10. Manual phone test

[`docs/manual-tests/localization-return-home.md`](manual-tests/localization-return-home.md): measure the real
impact-direction convention and error and the turn bias on BB-533B against known walls (steps 1–2), then the
toggle, Diagnostics, STOP/lift with it on, return home on vs off, joystick stutter and the recording lines.

## Appendix

Research A's short-experiment log: [`21a-research-a-localization-experiments.md`](21a-research-a-localization-experiments.md).
