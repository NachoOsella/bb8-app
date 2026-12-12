# 22a — Research B: exploration and mapping, short experiments (appendix to doc 22)

Copied from `tools/ml/runs/research-b/EXPERIMENTS.md` (git-ignored scratch, 2026-12-11); numbers and commands are
exact. The scratch code (`harness.ts`, `usable.ts`, `graze.ts`, `drivers.ts`, `es.ts`, `es-policy.ts`, `run.ts`,
`summary.ts`) is not in the repository, so the commands below only run in that scratch folder. Nothing from this
track ships in this release: the gait is a rule that needs better localization first (conclusion 4), which doc 21
provides behind its switch. Everything is simulator-only; nothing was run on the BB-8.


Question: can a learned approach make "a usable map" arrive several-x faster, or with several-x fewer bumps,
than classic `Explore` (frontiers + `WallFollow`)? Everything here is **simulator only** (`app/src/sim/`, procedural
rooms from `tools/ml/common/rooms.ts`), nothing was run on the BB-8. All code is in this folder; no tracked file
was changed. Machine: 4 vCPU Xeon 2.3 GHz, one Bun process at a time.

## Harness (common to all experiments)

`harness.ts` reproduces `tools/ml/rl/env.ts` (same rooms, per-episode randomized noise `randomNoise(episodeSeed)`,
live `BaselineMapper`, 100 ms brain ticks, accelerometer impact direction, collision bookkeeping) but with a
pluggable `Driver` and **no battery** (exploration speed study): an episode ends at the time cap or when the driver
declares exploration complete (classic: `AutonomyController` leaves Explore for ReturnHome). Episodes: test-split
layouts `layoutSeed('test', i)` for i in the given range (category = i mod 6, so 0:30 has 5 rooms per category),
episode seed `mixSeed(1, i)`, identical for every driver.

Metrics (truth from the simulator, map = the live baseline map in the mapper's own frame):

- **strict coverage**: share of true wall-surface cells with a mapped occupied cell (L > tauOcc) within 1 cell
  (exactly `CoverageCounter.exactCount`, the Phase 9 gate metric), sampled every simulated second;
  `t50` / `t80` = first time it reaches 50 % / 80 % (median over episodes, "Inf" when the median episode never does).
- **tol2 coverage / precision**: same with a 2-cell (10 cm) tolerance — closer to what a person judges as
  "the wall is drawn in the right place" on the phone. Precision = share of drawn occupied cells within
  tolerance of a true solid cell.
- **conf+pred**: confirmed cells plus 9A completer predictions (p ≥ 0.39 on unobserved cells, completer
  tiled over the whole map in 64×64 crops, stride 32), 1-cell tolerance (`usable.ts`).
- contacts = hardware collisions + soft collisions; contacts / covered cell is the inverse of
  "wall cells per contact". `|net|` = |net signed rotation| of the robot, `abs` = total rotation (degrees).

Wall time per 240 s episode: ~0.3 s for classic without the usable metric, ~3.5 s with it (completer).

## E0 — classic baseline and what limits it (drift decomposition)

Hypothesis: classic is slow because of its exploration order. Commands:

```
bun tools/ml/runs/research-b/run.ts --driver classic --rooms 0:30 --cap 600 --out classic
bun tools/ml/runs/research-b/run.ts --driver classic --rooms 0:30 --cap 600 --noise zero --out classic-zero
for o in scaleError turnBias wallSlip locatorNoise,headCollisionRate; do
  bun tools/ml/runs/research-b/run.ts --driver classic --rooms 0:30 --cap 360 --only $o; done
```

| classic, 30 rooms | final strict cov | reach 80 % | med t50 | med t80 | contacts / covered cell | precision | ATE |
|---|---|---|---|---|---|---|---|
| randomized noise, 600 s cap (74 s wall) | 71.3 % | 13/30 | 92 s | never | 0.466 | 76.3 % | 0.19 m |
| zero noise, 600 s cap (74 s wall) | 89.5 % | 26/30 | 75 s | 120 s | 0.266 | 97.4 % | 0.004 m |
| only scale error, 360 s | 82.3 % | 20/30 | 81 s | 126 s | 0.285 | 91.1 % | 0.03 m |
| only turn bias, 360 s | 72.8 % | 16/30 | 88 s | 327 s | 0.344 | 80.9 % | 0.12 m |
| only wall slip, 360 s | 85.4 % | 24/30 | 75 s | 119 s | 0.258 | 97.6 % | 0.005 m |
| only locator noise + head collisions, 360 s | 82.4 % | 21/30 | 83 s | 169 s | 0.293 | 91.9 % | 0.04 m |

Coverage at 1/2/3/5 min (noise): 39/59/62/66 %; zero noise: 47/78/86/87 %. Classic rotates ~38,000° in 6 min
(net ~1,060°), mostly reverse/turn/arc cycles of `WallFollow`.

Conclusion: with noise, the **map stops improving after ~2–3 min at ~60–65 %** and a quarter of drawn walls are
misplaced. The ceiling is odometry drift (turn bias the largest single source; scale, locator noise and slip each
cost ~5 points), not the choice of frontier. Drift also costs bumps: 0.47 contacts per covered cell vs 0.27 without
noise (walls get re-bumped because they are drawn in the wrong place). With zero noise classic already reaches
80 % in 2 min, so the remaining "exploration" headroom is about 1.5×, not several-x.

## E1 — "unwind" wrapper (rule): turn the long way to keep net rotation near zero

Hypothesis: yaw error ∝ net signed rotation (sim `yawBias += turn × turnBias`, like a gyro scale error), so turning
large heading changes the way that unwinds net rotation should cut drift. `drivers.ts` `UnwindDriver` wraps classic.

```
bun tools/ml/runs/research-b/run.ts --driver unwind --rooms 0:12 --cap 360
```

| 12 rooms, 360 s | final strict cov | precision | ATE | net rotation |
|---|---|---|---|---|
| classic | 71.6 % | 77.0 % | 0.153 m | 1,062° |
| unwind (> 100° turns) | 62.9 % | 78.1 % | 0.085 m | 130° |
| unwind (> 60° turns) | 50.9 % | 65.4 % | 0.180 m | 97° |

Conclusion: net rotation drops 8× and ATE almost halves, but coverage gets **worse**: forcing long turns
breaks `WallFollow`'s timed reverse/turn phases. Removing turn bias entirely (oracle, `--zeroKeys turnBias`) only
moves classic from 66 % to 70 % at 240 s, because scale/slip/locator noise remain. Rejected as a standalone fix.

## E2 — perimeter-first low-rotation "sawtooth trace" gait (rule)

Hypothesis: the classic gait (reverse 9 cm, turn ~95°, arc back) spends ~2 s and hundreds of degrees of rotation per
contact. A gait that keeps moving forward along the wall — away leg at `tangent + β` for `awayM`, approach leg at
`tangent − α` until the next contact (contacts ~17 cm apart, inside the mapper's 25 cm segment limit) — maps the
perimeter faster, rotates less (net ±360° per lap), and the trace closes when the heading winding reaches 360°
or the robot returns to its first contact; classic frontier `Explore` then drives to the next frontier and the
next contact starts a new trace (`graze.ts`, `GrazeDriver`).

```
bun tools/ml/runs/research-b/run.ts --driver classic --rooms 0:30 --cap 240 --usable 20 --out classic-u30
bun tools/ml/runs/research-b/run.ts --driver graze   --rooms 0:30 --cap 240 --usable 20 --out graze-u30
```

(113 s and 98 s wall.) Results in the summary table below. Also: zero-noise, 12 rooms, 240 s: graze t80 83 s vs
classic 126 s, final 94.5 % vs 91.7 %, contacts per covered cell 0.279 vs 0.248.

## E3 — sparse probing + 9A completer (does the network fill in walls touched every ~45 cm?)

Hypothesis: touch each wall every ~45 cm (away leg 0.4 m at β = 6°) and let the completer draw the rest →
several-x fewer bumps. `--driver probe`, 12 rooms, 240 s, `--usable 10` (76 s wall).

Result: strict coverage 36 %, conf+pred 61 % at 240 s (graze: 82 % / 94 %), 49 contacts vs 86. The completer
(trained on dense classic maps) does not bridge isolated contact blobs, and the mapper draws no segment between
contacts > 25 cm apart. **Negative** with the current models; it would need a completer trained on sparse-probe
maps (co-design), untested.

## E4 — learning the trace controller: CEM over gait parameters vs ES on a from-scratch low-level policy

Fitness (train-split rooms, 5 new rooms per generation, 120 s cap): mean strict coverage over the first 120 s
(area under the curve) − 0.001 per contact. `es.ts`.

- **CEM** over the 6 gait parameters (α, β, away length, speed, corner-search step, approach length), pop 12,
  6 generations, 60 s wall: converged to α 25°, β 19°, away 0.077 m, speed 49, search 30°/step, approach 0.108 m
  (`results/cem.json`). Driver `graze-cem`.
- **ES** (antithetic, σ 0.1, lr 0.05) on an MLP 8-16-2 (178 parameters) that outputs heading offset from the wall
  tangent (−45…+90°) and speed (30–70) at 5 Hz, inside the same seek / closure / frontier skeleton (only the
  low-level control is learned; corner search falls back to the rule after 0.6 m without contact).
  Command `bun tools/ml/runs/research-b/es.ts --mode es --gens 24 --pop 12 --rooms 5 --cap 120` (224 s wall;
  a first 6-generation run, 42 s, is superseded). Centre-policy fitness on the (changing) train rooms rose from
  0.014 (coverage 2.5 % at 120 s) to 0.33–0.40 (coverage 0.6–0.7) by generations 16–23; still noisy and rising.
  Driver `es-policy` loads `results/es.json`.

Evaluation on the 30 test rooms (commands `run.ts --driver graze-cem|es-policy --rooms 0:30 --cap 240 --usable 20`,
96 s wall each) is in the summary. Conclusion: tuning the gait by CEM (1 min CPU) moves strict t50 from 66 to
54 s and strict t80 from 239 to 106 s at the cost of ~10 % more contacts; a from-scratch low-level policy
(ES, ~4 min CPU) learns to trace walls but ends below the rule it replaces (67 % vs 76 % final strict coverage,
0.60 vs 0.38 contacts per covered cell, 17 known-wall hits per episode vs 2). With a 1-2 h budget it might match
the tuned rule; nothing here suggests it would beat it by several-x.

## Summary: 30 test rooms (5 per category), same episodes, 240 s cap

Command: `bun tools/ml/runs/research-b/summary.ts classic-u30 graze-u30 graze-cem-u30 es-u30` and
`bun tools/ml/runs/research-b/frac.ts ...`. tol2 / conf+pred are sampled every 20 s (so their times move in 20 s
steps); "never" = not reached within the 240 s cap (censored at 300 s for medians and ratios).

| driver | strict final | strict t50 / t80 (med) | rooms with strict 80 % within 90 / 120 / 240 s | tol2 @60 s / @120 s | tol2 t50 / t80 (med) | tol2 precision @240 s | conf+pred @60 s / t80 | contacts / covered cell | contacts to tol2 80 % (med) | total rotation | paired tol2-t80 speedup vs classic (med [q25, q75], wins/ties of 30) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| classic | 63.8 % | 92 s / never | 3 / 8 / 9 | 43 % / 69 % | 80 s / 140 s | 94 % | 49 % / 140 s | 0.353 | 69 | 27.8k° | 1.00× |
| sawtooth trace (rule) | 76.2 % | 66 s / 239 s | 11 / 13 / 16 | 62 % / 84 % | 60 s / 100 s | 94 % | 68 % / 80 s | 0.379 | 82 | 15.0k° | 1.40× [1.00, 1.50], 22 W / 6 T |
| trace, CEM-tuned | 77.6 % | 54 s / 106 s | 14 / 16 / 17 | 69 % / 85 % | 60 s / 100 s | 92 % | 74 % / 80 s | 0.422 | 94 | 15.0k° | 1.40× [1.00, 1.50], 17 W / 8 T |
| trace, ES low-level policy | 67.0 % | 62 s / never | 6 / 7 / 7 | 59 % / 78 % | 60 s / 100 s | 90 % | 63 % / 100 s | 0.603 | 137 | 11.5k° | 1.25× [1.00, 1.50], 18 W / 7 T |

Per category, median tol2 t80 (s): classic l-shape 300+, corridor 80, cluttered 300+, table-legs 140, empty 120,
box 140; trace-CEM 80 / 40 / 300+ / 80 / 80 / 100. Cluttered rooms are not improved (interior obstacles are
still found by frontiers; the trace only speeds up the perimeter).

Zero-noise ceiling (perfect odometry), 240 s cap: classic strict t80 120 s, 80 % within 90 / 120 / 240 s in
9 / 16 / 24 rooms (600 s run); trace-CEM t80 71 s, 24 / 25 / 25 rooms, final 92.4 %, precision 94 % (21 s wall).

Variance: one episode seed per room, 30 rooms; a difference of ±3 rooms in the counts or ±10 s in the medians
is within noise. 3/30 vs 14/30 (classic vs trace-CEM, 80 % strict within 90 s) is well outside it (Fisher
exact p ≈ 0.003).

## Conclusions

1. In this simulator the time to a usable map is bounded by (a) driving the perimeter at the 0.25 m/s mapping
   speed and (b) odometry drift, which stops classic at ~64 % strict coverage with 20–25 % misplaced walls.
   A better exploration *order* (frontier choice, RL over macro actions) cannot fix either, which is why
   Phase 9B only reached 1.54× coverage per minute and 1.0× per contact.
2. A rule — perimeter-first, low-rotation sawtooth trace — gets ~1.4× on time to an 80 % map (10 cm
   tolerance), halves total rotation, and 4–5× more rooms reach an accurate (strict) 80 % map within 90 s
   (3 → 11–14 of 30). Learning adds little on top: CEM parameter tuning is a modest gain (strict t80
   239 → 106 s, +10 % contacts); a from-scratch learned low-level controller is worse after a short budget.
3. Bumps per mapped wall cell do not improve with any gait (0.35–0.42): with the current mapper each contact
   can only draw ≤ 25 cm of wall. Several-x fewer bumps needs a mapper/completer co-design (E3 shows the
   current completer does not fill sparse probes).
4. With perfect odometry the same gait reaches 80 % strict in 24/30 rooms within 90 s (8× classic's 3/30):
   the several-x for the user comes from gait **plus** localization, and localization is the larger half.


Total CPU for all experiments above: about 34 minutes, one process at a time. Files: `harness.ts` (episode loop and
metrics), `usable.ts` (tol2 and confirmed+predicted scoring), `graze.ts` (trace gait), `drivers.ts` (unwind
wrapper, driver registry), `es.ts` / `es-policy.ts` (CEM and ES), `run.ts`, `summary.ts`, `frac.ts`, `debug*.ts`;
per-episode results in `results/*.json` (`results/cem.json` and `results/es.json` hold the learned parameters).
