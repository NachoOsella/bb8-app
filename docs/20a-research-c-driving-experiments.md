# 20a — Research C: driving and Tap-to-Go short experiments (appendix to doc 20)

Edited copy of `tools/ml/runs/research-c/EXPERIMENTS.md` (agent C, 2026-12-11, repo at `047bd0a`). Numbers and
commands are unchanged. The scripts it names live in `tools/ml/runs/research-c/`, which is git-ignored scratch space:
they are not part of the repository, so the commands below only run on the machine where that folder still exists.
The parts that became product code are ported to TypeScript (doc 20): `plant.py` → `app/src/shared/dynamics.ts` and
the Simulator's `dynamics` option; `joystick.py` `User` → `tools/ml/assist/drive.ts`; `Assist._predictive` →
`app/src/brain/assist/PredictiveAssist.ts`; `exp5_estimator.py` → `tools/ml/assist/{generate.ts,train.py}`.
Everything here is simulation only, in Python, with the true pose; doc 20 §5 re-measures the joystick part in the
TypeScript simulator with the app's own pose and maps, where the effect is much smaller.

Agent C, 2026-12-11, repo at `047bd0a`. Everything here is simulation only; nothing was run on a BB-8 or phone.
All code is in this folder (`tools/ml/runs/research-c/`, gitignored). Python commands use
`/home/claude/mlvenv/bin/python` (torch CPU, 1 thread); one process at a time. Total CPU used ≈ 20 min.

## Files

| File | What |
|---|---|
| `probe_sim.ts` | Exp 0: step responses of the shipped `app/src/sim/Simulator.ts` |
| `plant.py` | Vectorized BB-8 plant: `ideal` mode (= shipped simulator kinematics) and `realistic` randomized mode |
| `check_plant.py` | Exp 0b: same step responses on `plant.py` |
| `tapgo.py` | Tap-to-Go scenarios, port of `PathFollower` + `GoTo` arrival (classic), metrics |
| `brake_ctrl.py` | Hand-written dynamics-aware controller (nominal / adaptive / oracle parameters) |
| `rl_tapgo.py`, `eval_rl.py` | Exp 3: PPO Tap-to-Go controller and its evaluation |
| `joystick.py`, `exp4_joystick.py` | Exp 4: scripted joystick user, raw joystick vs assists |
| `exp5_estimator.py`, `exp5b.py` | Exp 5: learned dynamics-parameter estimator feeding the predictive assist |
| `exp6_drift.py`, `rl_track.py`, `base_track.py` | Exp 6–7: heading tracking (rule drift cancel, learned tracker) |

## Exp 0 — How idealized is the shipped simulator?

Hypothesis: the simulator is too ideal for driving research. Command: `bun probe_sim.ts` (empty 8×8 m room, zero noise).

| Response | Shipped simulator | Real `BB-533B` facts in the repo |
|---|---|---|
| Command → motion latency | 0 (applied on the same 10 ms step) | not measured (Q8); BLE + 60 ms write spacing |
| Stop distance after STOP | 0.044–0.057 m from 0.32 m/s (1.1 m/s² braking) | **0.2–0.5 m** from 0.3–0.5 m/s (journal 2026-12-10, doc 06) |
| Speed for a command | exact (0.0053 m/s/unit) | at 70: median 0.37, p90 0.58, max 0.78 m/s (doc 03) |
| 90° turn at speed | velocity follows heading instantly, 0.21 s, no sideways drift | locator course − heading median \|8.4°\| while driving (R9) |
| Heading overshoot / wobble | none | unknown; [S8] warns rotation rate FF may wobble |

Conclusion: **too idealized for this area to mean anything.** Velocity is welded to the heading, braking is ~5× harder
than measured, and there is no latency, so any controller that points at the goal and slows down is near-optimal.

### Realistic plant (`plant.py`, `realistic` mode)

Randomized per episode (uniform): actuation latency 80–250 ms, observation latency 30–100 ms, speed gain 0.85–1.45,
drive accel 0.6–1.4 m/s², braking 0.2–0.7 m/s², sideways-velocity decay 0.4–1.2 m/s² (momentum carries through turns),
second-order heading loop (ωn 10–18 rad/s, ζ 0.45–0.8, rate limit 250–450°/s), second-order speed loop (ωn 5–9, ζ 0.45–0.8).
Anchored only to the numbers above; the rest are guesses. `ideal` mode reproduces the shipped simulator.

`python3 check_plant.py` (Exp 0b, 200 draws):

| | speed at cmd 60 (p10/50/90) | stop distance | course within 10° after a 90° turn | \|course − heading\| median during turn |
|---|---|---|---|---|
| ideal | 0.318 m/s | 0.044 m | 0.20 s | 0° |
| realistic | 0.30 / 0.37 / 0.44 m/s | 0.14 / 0.21 / 0.36 m | 0.65 / 0.86 / 1.30 s | 0 / 3 / 22° |

The ideal mode matches the TypeScript probe (0.044 vs 0.057 m, 0.20 vs 0.21 s; the difference is the TS 10 ms
tick boundary). The realistic stop distances sit at the low end of the measured 0.2–0.5 m.

Caveat for all later numbers: the controllers see the true pose delayed by the observation latency (no odometry
drift); this isolates control quality from mapping/odometry error. The classic Tap-to-Go is a Python port of
`pathFollower.ts` + `GoTo` arrival (stop radius 4 cm, slowdown 0.25 m, vNav 60, turn-in-place 50°/25°), not the TS code itself.

## Exp 1 — Classic Tap-to-Go baseline

`python3 exp1_baseline.py`, `python3 exp1b.py`. 200 scenarios (`make_scenarios(200, seed=1)`): 4×4 m room, random start
pose, target 0.6–2.4 m away, half straight, half L routes with one corner; route length mean 1.57 m (p10 0.76, p90 2.58).
Plant draws `default_rng(7)`, plant seed 3. Wall < 1 s each. Metrics: `t_done` = tap → controller done and BB-8 at rest
(< 2 cm/s); final error at rest; overshoot = max distance past the target along the final approach; path ratio = travelled / route.

| Controller | plant | t_done | final err mean / p90 | overshoot mean / p90 | path ratio | within 10 cm |
|---|---|---|---|---|---|---|
| classic (Max 50) | ideal | 7.67 s | 3.4 / 3.7 cm | 0.0 / 0.0 cm | 0.97 | 100% |
| classic (Max 50) | realistic | **7.13 s** | **4.0 / 9.1 cm** | **4.0 / 9.2 cm** | **1.05** | **91.5%** |
| classic (Max 85 → capped at vNav 60) | realistic | 6.42 s | 9.4 / 19.6 cm | 9.5 / 19.7 cm | 1.11 | 63.0% |
| classic, vNav cap lifted, 85 | ideal | 4.86 s | 3.4 / 3.6 cm | 0 | 0.97 | 100% |
| classic, vNav cap lifted, 85 | realistic | 6.77 s | 30.7 / 53.6 cm | 27.9 / 48.9 cm | 1.54 | 11.5% (5 timeouts) |
| classic, vNav cap lifted, 140 | ideal | 3.36 s | 4.6 / 6.2 cm | 4.5 / 6.2 cm | 1.05 | 100% |
| classic, vNav cap lifted, 140 | realistic | 10.29 s | 84.8 / 141 cm | 59.5 / 106 cm | 3.84 | 0.5% (31 timeouts) |

Conclusion: in the shipped simulator, driving Tap-to-Go 2.3× faster is free; with realistic dynamics the same rules
overshoot by 0.3–0.9 m and orbit the target. The classic is only precise because it is slow (vNav 60, 0.25 m slowdown).

## Exp 2 — Better rules: dynamics-aware controller

`python3 exp2_rules.py` (same 200 scenarios / draws). `BrakeAware`: predicts the pose when the next command lands,
speed profile √(2·a_brake·remaining), velocity-vector steering, speed × cos(heading error) (needed: without it, it orbits
the target at 0.2 m), slow re-approach if at rest > 5 cm away. Parameters: nominal (range centres), adaptive (online EMA
estimates of gain and braking), oracle (true per-robot values).

| Controller (max speed) | t_done | final err mean / p90 | overshoot mean / p90 | path ratio | within 10 cm |
|---|---|---|---|---|---|
| classic (50) | 7.13 s | 4.0 / 9.1 cm | 4.0 / 9.2 cm | 1.05 | 91.5% |
| brake-aware nominal (85) | 7.48 s | 3.6 / 7.9 cm | 3.2 / 9.4 cm | 1.17 | 97.5% |
| brake-aware adaptive (85) | 7.60 s | 3.7 / 7.5 cm | 3.4 / 8.9 cm | 1.19 | 97.5% |
| brake-aware nominal (140) | 7.49 s | 3.7 / 7.3 cm | 6.6 / 17.1 cm | 1.37 | 98.5% |
| brake-aware ORACLE (85) | 6.80 s | 3.4 / 6.3 cm | 2.2 / 6.4 cm | 1.13 | 99.0% |
| brake-aware ORACLE (140) | 7.26 s | 3.2 / 6.4 cm | 5.9 / 13.6 cm | 1.33 | 99.5% |
| brake-aware (140) on ideal plant | 3.21 s | 1.2 / 2.4 cm | 0.9 / 2.1 cm | 0.99 | 100% |

Conclusion: hand rules buy precision (p90 9 → 6–8 cm) but **no speed**, even with the true parameters. The limit is the
control law under latency + heading lag + sideways momentum, not knowing the parameters.

## Exp 3 — RL Tap-to-Go controller (PPO, short run)

Policy: MLP 16→64→64→2, 5,378 parameters (+ value net). Observation (10 Hz, delayed, robot frame): current and next
waypoint, final-segment flag, velocity, yaw rate, last two actions, two past velocities. Action: desired velocity
direction/magnitude in robot frame → `roll(speed ≤ 140, heading)`, STOP below 0.2. Reward: 10 × progress along the
route (true pose), −0.1 per tick, −2 per collision, on done +3 − 30 × final error, on 15 s timeout −10 × error.
Done: within 5 cm and < 5 cm/s, or the policy held STOP for 0.5 s at rest. Training: 128 envs × 64 steps per iteration,
PPO (γ 0.98, λ 0.95, clip 0.2, 4 epochs, minibatch 1024, Adam 3e-4), realistic plant re-drawn every episode, scenarios
from seeds ≥ 10,000 (disjoint from the 200 eval scenarios, seed 1).

Iterations: v1 300 it (73 s, initial log-std −0.7, no settle rule) never learned to stop (178/200 timeouts);
v2 400 it (101 s, log-std −1.6, stronger terminal reward) stopped but stuck at 5–6 cm when deterministic (51 timeouts);
**v3** = current `rl_tapgo.py`, 800 it, 6.6 M steps, **201 s wall**:
`python rl_tapgo.py --iters 800 --out rl_v3; python eval_rl.py rl_v3` (deterministic mean action).

| Controller | plant | t_done | final err mean / p90 | overshoot mean / p90 | path ratio | within 10 cm |
|---|---|---|---|---|---|---|
| classic (50) | realistic | 7.13 s | 4.0 / 9.1 cm | 4.0 / 9.2 cm | 1.05 | 91.5% |
| best rule (oracle brake-aware 85) | realistic | 6.80 s | 3.4 / 6.3 cm | 2.2 / 6.4 cm | 1.13 | 99.0% |
| **RL v3** | realistic | **4.68 s** | 4.6 / **6.2 cm** | 4.1 / 12.6 cm | 1.17 | **98.0%** |
| classic (50) | realistic ×1.4 ranges (OOD) | 7.63 s | 6.6 / 16.8 cm | 6.4 / 16.4 cm | 1.07 | 79.5% |
| RL v3 | realistic ×1.4 ranges (OOD) | 5.77 s | 5.6 / 7.3 cm | 5.9 / 18.5 cm | 1.47 | 95.0% (5 timeouts) |
| RL v3 | ideal | 4.00 s | 4.3 / 4.6 cm | 0 | 0.95 | 99.5% |

Conclusion: RL wins, but by **1.5× in time** and 1.5× in p90 error, not several-×. Mean final error (4.6 cm) is set by
its 5 cm done radius; overshoot p90 is worse than the classic. Ceiling estimate: for a 1.57 m mean route at 0.6–0.8 m/s
with 0.2–0.7 m/s² braking, ≈ 3–3.5 s is the physical floor, so even a fully trained policy tops out near 2× faster.

## Exp 4 — Joystick driving with a scripted user: map-aware assist

`python exp4_joystick.py 24 none,reactive ideal,realistic` and `... 24 predictive:nominal,predictive:oracle realistic`.
5 hand-made cluttered layouts (`joystick.layouts()`: furniture, table legs, zig-zag walls, five posts) × 24 robots ×
1 simulated minute each = 120 robot-minutes per row. Plant draws `default_rng(100+layout)`, user/start seed 200+layout.
User: goals from a pool of 12, 0.25–0.3 s reaction delay, steers along the geodesic direction on a 0.12 m-inflated truth
map with a random-walk aim error (sd ≈ 12°), pushes 0.75 of the radius on Med (max 85; 0.45 within 0.5 m of the goal),
releases within 0.18 m. The map is assumed to hold the obstacles (in the app: those already bumped or mapped).

Assists (all leave the stick untouched when nothing is in the way):
- `reactive` (rule, no dynamics): ray-cast 0.5 m along the stick, deflect ±20–60° if blocked, scale speed by free distance.
- `predictive`: 28 candidates (stick heading ±0–75°, speed ×1/0.6/0.3, stop), each rolled out 1.0 s through the physics
  model *including the command latency and sideways momentum*; pick the closest-to-stick candidate whose rollout keeps
  ≥ 3 cm clearance. `nominal` = range-centre parameters, `oracle` = the robot's true parameters.

| Assist | plant | collisions / min | goals / min | heading tracking err |
|---|---|---|---|---|
| none (classic joystick) | ideal | 2.11 | 8.68 | 2.8° |
| reactive rule | ideal | **0.05** | 9.31 | 3.0° |
| none (classic joystick) | realistic | **2.16** | 8.25 | 18.1° |
| reactive rule | realistic | 0.80 | 8.48 | 18.6° |
| predictive, nominal params | realistic | 0.28 | 9.17 | 17.9° |
| predictive, oracle params | realistic | 0.11 | 8.80 | 18.0° |

Wall: 8–10 s per row for none/reactive, 26 s for predictive.
Conclusion: in the shipped simulator a trivial rule removes 98% of bumps, which again says the simulator is too easy.
With latency and momentum the rule only removes 63%; predicting through the dynamics removes 87% (nominal) to 95% (exact
parameters), and users reach *more* goals per minute (they are not slowed down). Knowing each robot's dynamics is worth
another 2.5× over nominal: that is the part to learn.

## Exp 5 — Learned dynamics estimator for the predictive assist

`python exp5_estimator.py gen` (44 s: 5 layouts × 2 runs × 48 robots × 1.5 min of joystick driving, half raw, half
reactive, with random stick jiggles; 83,520 windows), `python exp5_estimator.py train` (40 epochs, 10 s),
`python exp5_estimator.py eval` (30 s). Model: MLP 210→64→64→11, 18,379 parameters. Input: last 3 s at 10 Hz of
[own roll speed, roll heading relative to yaw (sin, cos), go, robot-frame velocity, yaw rate] — all signals the app
already has. Target: the 11 plant parameters (normalized). Held-out R² (random 10% of windows; windows of one robot
overlap, so optimistic): gain 0.90, actuation latency 0.45, sideways decay 0.43, braking 0.27, the rest < 0.15.
The predictive assist then uses the estimated parameters each tick (nominal for the first 3 s).

`python exp5b.py <seed offset> <range scale> <assists>` repeats rows on new seeds / wider ranges:

| Assist | seed set A (Exp 4) | seed set B (`exp5b.py 50 1.0`) | pooled | OOD ×1.4 ranges (`exp5b.py 0 1.4`) |
|---|---|---|---|---|
| none (classic) | 2.16 | 2.06 (247 bumps) | **2.11** | 2.65 (318) |
| reactive rule | 0.80 | 0.76 (91) | 0.78 | 1.39 (167) |
| predictive nominal | 0.28 | 0.29 (35) | 0.285 | 0.78 (94) |
| **predictive + learned estimator** | **0.18** | **0.14 (17)** | **0.16** | **0.58 (70)** |
| predictive oracle | 0.11 | 0.22 (26) | 0.165 | — |

Goals/min with the learned estimator: 8.91 (A), 9.37 (B) vs raw 8.25 / 9.00. Noise: bump counts are roughly Poisson,
so ±√count (e.g. 17 ± 4 in set B); estimated vs nominal is 1.8× pooled (≈ 2 σ), estimated ≈ oracle within noise.
Conclusion: **13× fewer bumps than the classic joystick, 4.9× fewer than the best rule, no loss of progress**;
4.6× in the out-of-range test.

## Exp 6 — Rule "drift cancel" for heading tracking

`python exp6_drift.py` (Exp 4 seeds, realistic): aim past the stick by k × (stick − course), clipped ±40°.
k = 0: 18.1°, 2.16 bumps/min; k = 0.5: 18.6°, 2.57; k = 1.0: 20.6°, 2.50. Feedback on course through 0.1–0.35 s of
latency makes it worse. Conclusion: no rule fix for heading feel here.

## Exp 7 — Learned joystick velocity tracker (PPO, short run)

`python rl_track.py train 350` (78 s, 2.9 M steps), `python base_track.py`, `python rl_track.py eval`.
Same policy size as Exp 3; task: follow a random stick velocity (direction changes every 0.5–3 s, Med curve) in an open
room; reward −2 × |v_true − v_stick| − small action-change cost. Velocity error in the open tracking task:
raw joystick 0.146 m/s → tracker ≈ 0.05 m/s (last iterations 0.029–0.058, stochastic policy), mostly by normalizing each
robot's speed gain and pushing harder at starts. On the Exp 4 user trace: heading tracking 18.1° → 16.8°,
bumps 2.16 → 2.17, goals 8.25 → 8.22. Conclusion: heading tracking error on a real user trace is dominated by latency
and the user's own changes; a learned tracker gives ≈ 7%. Not worth it on its own.

## Overall

1. The shipped simulator cannot rank driving controllers (Exp 0, 1, 4): it needs latency, realistic braking, sideways
   momentum and per-robot randomization, calibrated from a few minutes of real recordings.
2. Biggest user-visible, several-× win: **predictive, map-aware joystick assist with a learned per-robot dynamics
   estimator** — 2.11 → 0.16 bumps/min (13×), more goals/min (Exp 4–5).
3. RL Tap-to-Go: 1.5× faster with tighter p90 error after 3.3 min of training (Exp 3); physically capped near 2×.
4. Heading-tracking improvements via rules or RL are small (Exp 6–7).
