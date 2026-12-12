# 20 — Assisted driving (predictive joystick assist) and realistic simulator dynamics

Status (2026-12-11, branch `feat/rl-experience`): simulator dynamics, the assist, the learned dynamics estimator,
the tools and the app wiring are in place. **The assist failed its simulator gate (§5), so the app does not offer
it**: the switch Menu → Experimental → "Assisted driving" stays Off and says why. Nothing here was run on a BB-8 or a phone.
The research this builds on is in the appendix, [doc 20a](20a-research-c-driving-experiments.md).

## 1. What changes for the user

- The Menu (Experimental, folded) gets an **Assisted driving** switch (off by default, not persisted). Only when the shipped model's manifest
  says the simulator gate passed, switching it on makes the joystick **slow down or bend by up to 75°** when BB-8's
  predicted path (with its latency, braking and sideways drift) would come within 3 cm of an obstacle already on the
  map. It never drives faster than the thumb and never moves with the stick released; STOP, battery, lift handling
  and the speed caps act after it, unchanged. Explore, Go to and Return home never pass through it.
- With the current artifacts the gate **failed**: the switch stays Off with the notice "Assisted driving is
  unavailable: assisted driving did not pass its simulator gate". Diagnostics shows the same notice.
- Developers get a realistic-dynamics option in the simulator (§2), used by the evaluation and available to other
  tools (hand-off note for the other agent: `/home/claude/briefs/STATUS-sim-dynamics.md`).

## 2. Simulator dynamics (opt-in)

`new Simulator(room, seed, noise?, dynamics?)`. Without the fourth argument nothing changes: `check:sim`,
`check:sim --autonomy` and `check:sim --rooms` print identical results before and after (the ms/tick timing column
aside), so the Phase 5–9 tools give the same numbers. With `dynamics` (type `DriveDynamics`, `app/src/shared/dynamics.ts`):

- `roll()` takes effect after `actuationLatency`; streamed samples (and `sample()`) describe the state
  `observationLatency` ago. Collision events are not delayed.
- Heading follows a second-order loop (`headingWn`, `headingZeta`, rate limit `turnRateMax`); forward speed follows a
  second-order loop toward `speed × 0.0053 m/s × speedGain`, its rate clipped to `accel` / `brake`; STOP brakes and
  holds the heading.
- The velocity component perpendicular to the heading decays at `lateralDecay` (momentum carries through turns).
- Contacts remove the inward velocity with a 20 % rebound; an impact (collision event, `impactCount`) needs
  ≥ 0.02 m/s inward speed outside the 65 ms bounce, so sliding along a wall is not a stream of impacts.
- Read-only helpers for evaluation (both modes, no effect on behaviour): `trueSpeed`, `impactCount`, `clearance()`.

The model is one function, `stepDrive`, shared by the simulator and the assist's rollouts (port of research-c
`plant.py`, `realistic` mode). That makes nominal and oracle parameters optimistic about the model's *structure*: the
assist's physics is exactly the simulator's. Out-of-range robots (§5.3) are the only probe of mismatch.

### 2.1 Ranges: anchors and guesses

`randomDynamics(rng, scale = 1)` draws each parameter uniformly (scale widens the ranges around their centres);
`randomDynamicsForSeed(seed, scale)` in `tools/ml/common/rooms.ts` seeds it from a robot seed (stream 3,
independent of `randomNoise`). Nominal parameters (`NOMINAL_DYNAMICS`) are the range centres.

| Parameter | Range | Anchor |
|---|---|---|
| actuationLatency | 0.08–0.25 s | guess (BLE + 60 ms write spacing + firmware; open question Q8) |
| observationLatency | 0.03–0.10 s | guess |
| speedGain | 0.85–1.45 | guess around the measured median 0.0053 m/s per unit (0.37 m/s at 70; p90 0.58, doc 03) |
| accel | 0.6–1.4 m/s² | guess |
| brake | 0.2–0.7 m/s² | loose anchor: BB-8 rolled 0.2–0.5 m after STOP from 0.3–0.5 m/s (doc 06); ours gives 0.13 / 0.21 / 0.38 m (p10/50/90) from command 60, the low end |
| lateralDecay | 0.4–1.2 m/s² | guess, motivated by course − heading median 8.4° while driving (research-c R9) |
| turnRateMax | 250–450 °/s | guess |
| headingWn, headingZeta | 10–18 rad/s, 0.45–0.8 | guess |
| speedWn, speedZeta | 5–9 rad/s, 0.45–0.8 | guess (speed p90 ≫ median suggests overshoot) |

Check (zero noise, 200 draws, `tools/ml/runs/D/probe.ts`): speed at command 60 p10/50/90 = 0.29 / 0.37 / 0.44 m/s
(research-c Python: 0.30 / 0.37 / 0.44); the ideal mode still gives 0.318 m/s and a 0.044 m stop.
Calibrating these from real recordings (command → locator speed, STOP roll-out) is the first thing to do on the robot.

## 3. The predictive assist (`app/src/brain/assist/`)

- `PredictiveAssist.decide()` (port of research-c `joystick.py`, `_predictive`): 28 candidates = the stick
  direction bent by 0, ±15, ±30, ±50, ±75° × speed factor 1 / 0.6 / 0.3, plus stop. Scaled speeds round up to the
  joystick minimum (24) but never above the stick. Each candidate is rolled out 1.0 s (20 ms steps) through
  `stepDrive`, replaying the commands already sent with their latency, from the observation (mapper pose, streamed
  velocity, heading rate). Cost = |bend| / 30° + 2 × (1 − factor) + (100 + 50 × shortfall) when the minimum predicted
  clearance is under the 3 cm margin. The cheapest candidate wins. If **no** candidate keeps 3 cm, the cheapest by
  that cost wins, which can be the unchanged stick (kept as ported; §9).
- `ClearanceField.fromGrid()` uses only what the live map knows: cells above `tauOcc` are obstacles; unknown and free
  count as free. Exact Euclidean distance transform over a 49 × 49-cell window around the robot, read bilinearly,
  minus half a cell and the robot radius.
- With the learned estimator, the first 3 s (until its window is full) use nominal parameters.
- Physical-safety test `assist.test.ts`: never faster than the stick, never moves released, bend ≤ 75°, does not keep
  a full-speed command into a known wall.

## 4. Learned dynamics estimator

- **Input**: the last 3 s at 10 Hz (`DriveHistory` in `brain/assist/estimator.ts`) of 7 features the app already
  has: sent speed (m/s ÷ 0.5), sin and cos of the sent heading relative to the observed heading, go, robot-frame
  forward and sideways velocity from the streamed sample (m/s ÷ 0.5), heading rate (rad/s ÷ 5). 210 values.
- **Output**: the 11 `DriveDynamics` values, each normalized to [−1, 1] over its range; mapped back with a ±1.2 clip.
- **Architecture** `dynamics-estimator-v1` (`brain/ml/dynamicsEstimator.ts`): MLP 210 → 128 → 128 → 11, tanh,
  44,939 parameters, 175.5 KB float32. Chosen from val-split pilots (`train.py pilot`): 8 epochs on 100k windows,
  64 / 128 / 256 wide: val MSE 0.2914 / 0.2891 / 0.2901; 20 epochs on 280,800 windows, 64 vs 128: 0.2530 vs 0.2409.
- **Data** (`tools/ml/assist/generate.ts`): TypeScript simulator with randomized dynamics, `randomNoise`, the live
  BaselineMapper fed from samples and collisions, the scripted joystick user with random stick jiggles, cycling raw /
  reactive rule / nominal predictive, on the true or a live map. Train: train-split layouts 0–999, 5 robots each,
  2 min per episode (5,000 episodes, 1,170,000 windows, one every 5th tick); val: val-split layouts 0–39 (200
  episodes, 46,800 windows). Evaluation uses the test split and other robot seeds. Generation ≈ 4 min wall with 2
  processes.
- **Training** (`train.py full`, the single full run): Adam lr 1e-3 with cosine decay, batch 512, 60 epochs, MSE,
  seed 0, 3 threads, best val epoch kept (53). Val MSE 0.1930. Held-out R² per parameter: actuationLatency 0.72,
  observationLatency 0.05, speedGain 0.93, accel 0.21, brake 0.56, lateralDecay 0.68, turnRateMax 0.36,
  headingWn 0.22, headingZeta 0.21, speedWn 0.26, speedZeta 0.29. **Wall time 614 s**, torch CPU, Intel Xeon
  @ 2.30 GHz, 4 cores (shared with another agent's runs), 15 GB RAM.
- **Artifact**: `tools/ml/artifacts/dynamics-estimator/{manifest.json,weights.bin,reference.json}`, sha256
  `999d06cd987e376fe0d9bb1fb8da62fbdf0d23eafe0d64cee9703a8620d360b2`; the manifest's metadata holds the training
  record, the data shards, the gate result and the simulator evaluation. Bundled by `tools/ml/bundle.ts` as
  `dynamicsEstimator`; `forward.test.ts` checks the TypeScript forward pass against PyTorch's reference outputs.

## 5. Simulator evaluation

`tools/ml/assist/evaluate.ts`. Episodes: test-split layouts 0–59 (all room categories), 6 robots per layout with
randomized dynamics (`randomDynamicsForSeed`, robot seeds disjoint from training), `randomNoise` per layout, 1 min
each from home, the same seeded scripted user for every condition (0.3 s reaction, 12 goals, aim random walk, Med
preset, gentler push near the goal). Pose and map are the app's: the BaselineMapper fed from the simulated samples
(odometry noise and drift included) and collisions. Conditions: raw joystick; reactive rule (ray cast 0.5 m on the
same map, deflect 20–60°, scale speed with free distance); predictive with nominal parameters; predictive with the
learned estimator; predictive with the true parameters (oracle). Maps: **premapped** = what 4 min of classic Explore
mapped in the default simulator (a saved room, Phase 7); **live** = mapping from scratch (only bumped obstacles are
known); **truth** = the true room rasterized (upper bound, not available in the app). Bumps = physical impacts.
CIs: paired cluster bootstrap over layouts, 2000 resamples, 95 %.

### 5.1 Gate (fixed before the final run, from val-split pilots)

Main run: maps premapped and live, in-range dynamics, 360 episodes per condition and map.

- **Nominal assist** (the feature is offered at all): on the saved-room map bumps/min ≤ 0.6 × raw and the CI upper
  end < 0.8; goals/min ≥ 0.95 × raw; on the live map bumps/min ≤ 1.1 × raw (no harm); 0 ticks faster than the stick;
  0 ticks moving with the stick released; ≥ 300 episodes per condition.
- **Learned estimator** (used instead of nominal parameters): the nominal gate passes, and on the saved-room map
  bumps/min ≤ 0.9 × nominal with the CI upper end < 1.0; goals/min ≥ 0.95 × raw; on the live map ≤ 1.1 × raw.

Pilot choices (val split, 120 episodes each, `tools/ml/runs/assist/eval/pilot-*`): margin 3 cm as in research-c.
With 3 / 6 / 10 cm the nominal assist gave 0.80 / 0.80 / 0.81 × raw on the saved room (CIs about ±0.3), so no
margin helped the nominal assist. At 10 cm the *pilot* learned model looked better (0.52 × raw, learned / nominal
0.64 [0.45, 0.89]), but at 3 cm it was worse than nominal (1.15) and at 6 cm 1.08: inconsistent, and the learned
gate needs the nominal gate first, so 3 cm was kept. A 10 cm margin is worth one test-split run in a follow-up.

### 5.2 Result: **FAILED** (both gates)

`evaluate.ts --split test --layouts 0:60 --robots 6 --maps premapped,live --write-gate` (wall 135 s, 2 workers).
360 episodes (6 robot-hours) per row.

| map | condition | bumps | bumps/min | × raw [95 % CI] | goals/min | × raw [95 % CI] | clearance < 5 cm | speed ratio | intervening |
|---|---|---|---|---|---|---|---|---|---|
| saved room | raw joystick | 305 | 0.85 | 1 | 12.10 | 1 | 1.2 % | 1.00 | 0 % |
| saved room | reactive rule | 229 | 0.64 | 0.75 [0.60, 0.93] | 11.58 | 0.96 [0.93, 0.98] | 0.9 % | 0.93 | 10.2 % |
| saved room | predictive nominal | 267 | 0.74 | 0.88 [0.71, 1.04] | 12.05 | 1.00 [0.98, 1.01] | 1.1 % | 0.99 | 3.3 % |
| saved room | predictive + learned | 266 | 0.74 | 0.87 [0.69, 1.07] | 12.13 | 1.00 [0.98, 1.02] | 1.0 % | 0.99 | 3.4 % |
| saved room | predictive oracle | 264 | 0.73 | 0.87 [0.68, 1.05] | 12.13 | 1.00 [0.99, 1.02] | 1.0 % | 0.99 | 3.3 % |
| live map | raw joystick | 305 | 0.85 | 1 | 12.10 | 1 | 1.2 % | 1.00 | 0 % |
| live map | reactive rule | 299 | 0.83 | 0.98 [0.81, 1.19] | 11.68 | 0.97 [0.95, 0.98] | 1.2 % | 0.96 | 5.3 % |
| live map | predictive nominal | 303 | 0.84 | 0.99 [0.92, 1.07] | 12.08 | 1.00 [0.99, 1.01] | 1.3 % | 1.00 | 0.7 % |
| live map | predictive + learned | 303 | 0.84 | 0.99 [0.91, 1.09] | 12.15 | 1.00 [1.00, 1.01] | 1.3 % | 1.00 | 0.6 % |
| live map | predictive oracle | 310 | 0.86 | 1.02 [0.92, 1.12] | 12.14 | 1.00 [1.00, 1.01] | 1.3 % | 1.00 | 0.6 % |

Learned / nominal bumps: saved room 1.00 [0.86, 1.17], live 1.00 [0.96, 1.05]. Gate checks: nominal 0.875 × raw
(need ≤ 0.6) FAIL, CI high 1.045 (need < 0.8) FAIL, goals 0.996 ok, live no-harm 0.993 ok; learned vs nominal 0.996
(need ≤ 0.9) FAIL, CI high 1.166 (need < 1) FAIL, learned goals 1.003 ok; faster than stick 0, moved released 0,
360 episodes: ok. Recorded in the manifest: `gates.sim = "failed"`, `gates.nominalSim = "failed"`.

### 5.3 Supplementary runs (same test episodes, 360 per row; not part of the gate)

| Run | map | raw bumps/min | nominal × raw [CI] | learned × raw [CI] | learned / nominal [CI] | goals × raw |
|---|---|---|---|---|---|---|
| out of range (`--scale 1.4`) | saved room | 1.21 | 0.89 [0.77, 1.04] | 0.73 [0.57, 0.91] | 0.82 [0.66, 0.97] | 1.00–1.02 |
| out of range | live | 1.21 | 1.03 [0.96, 1.11] | 1.02 [0.94, 1.11] | 0.99 [0.91, 1.07] | 0.99–1.00 |
| true map (upper bound) | truth | 0.85 | 0.34 [0.22, 0.55] | 0.29 [0.19, 0.43] | 0.85 [0.59, 1.24] | 1.00 |
| default (ideal) simulator | saved room | 9.85 | 1.00 [0.69, 1.50] | 1.01 [0.62, 1.35] | 1.01 [0.61, 1.42] | 0.99–1.00 |
| default (ideal) simulator | live | 9.85 | 0.97 [0.92, 1.01] | 1.04 [0.92, 1.36] | 1.07 [0.96, 1.39] | 0.99–1.00 |

True map, other conditions: reactive 0.50 [0.38, 0.66] (goals 0.97), oracle 0.28 [0.18, 0.42]. In the ideal simulator
an impact is any inward contact outside the 65 ms bounce, so pushing along a wall counts many times; only ratios
within that run mean anything, and they show no harm (goals ≥ 0.99 × raw). Reports:
`tools/ml/runs/assist/eval/{final,ood14,truth,ideal}/report.{md,json}` (scratch, not committed; the main numbers are
also in the manifest).

A small val-split diagnostic (`tools/ml/runs/D/smoke2.ts`, true map) separated the causes: with zero noise the nominal
assist got 0.10 bumps/min against raw 1.42; with the default odometry noise 0.31. Mapper pose drift costs as much as
not knowing the dynamics.

### 5.4 What it means

1. Research-c's 13× came from a perfect map and the true pose. In the TypeScript simulator, with the app's own pose
   and a **true** map, the same assist still cuts bumps about 3× (0.34 × raw nominal, 0.29 × learned, 0.28 × oracle).
2. With what the app actually knows, the win mostly disappears: on a saved room (Explore maps walls where it bumps,
   with gaps) about −12 %, not significant; on a live map nothing. The limit is map knowledge and pose drift, not the
   dynamics: oracle parameters do no better than nominal there.
3. The learned estimator recovers speed gain, actuation latency and sideways decay well on held-out robots, and it
   helps when dynamics are far from nominal (out of range, saved room: learned / nominal 0.82 [0.66, 0.97]); in range
   it adds nothing measurable.
4. The plain reactive rule does best on a saved room (0.75 [0.60, 0.93]) but costs 4 % of goals and slows the robot
   7 % on average; it did not meet the 0.6 gate either and was not a shipping candidate.

## 6. App integration

- `runtime/runtimeAssist.ts` (`RuntimeAssist`) sits between the joystick intent and `Bb8Controller.driveJoystick`,
  only in `Runtime.setJoystick`. It turns the stick into speed units with the doc 06 curve, decides, and hands the
  controller a stick of **no larger radius** in the bent direction; the controller's caps, hold steps, dead man and
  start boost then apply as before. A released stick and the brain's behaviours bypass it; STOP resets it.
  Decisions run at most every 50 ms (the evaluation decided every 100 ms; the UI repeats a still stick every 175 ms);
  finger moves in between reuse the last bend and slow-down. A decision over 40 ms turns it off until reconnect.
  The estimator's window is sampled at 10 Hz from the commands the controller actually sent.
- Loading (`loadAssist`), from the bundled `dynamicsEstimator` manifest: `gates.nominalSim` not `passed` → the assist
  is **unavailable** (Menu notice under the switch). `nominalSim` passed but `gates.sim` not → nominal ("typical") parameters. Both
  passed → learned.
- Recording lines (`recorder/schema.ts`): `{"k":"assist","event":"loaded"|"unavailable","mode",…}` once per
  connection, and `{"k":"assist","event":"intervention","kind","speed","stickSpeed","bendDeg"}` on each change of
  intervention kind (repeated at most every 500 ms while it lasts). Replay and stats ignore them.
- Menu → Experimental row "Assisted driving" (a `ToggleRow` like Predicted walls, its notice under it); Diagnostics block "Assisted driving" (state, last
  intervention, notice). Snapshot fields `assistedDriving`, `assistModel`, `assistIntervention`, `assistNotice`.
- Velocity comes from the streamed sample in the locator frame, which is the baseline mapper's map frame; with SLAM a
  correction can rotate the map frame and that rotation is not applied (§9).

## 7. Latency and size

`bun tools/ml/assist/bench.ts` (Bun 1.4.4, the Xeon above, 2000 runs after warm-up): estimator forward p50 0.040 ms,
p95 0.056 ms; one full decision (clearance field on a saved-room map + estimator + 28 rollouts) p50 0.196 ms, p95
0.233 ms. Inside the evaluation runs: p50 0.15 ms, p95 0.22 ms. Model: 44,939 parameters, 175.5 KB weights
(≈ 235 KB as base64 in `mlModels.generated.ts`), about 1 KB of working memory.

Mid-range phone estimate, not measured: × 30 (Hermes runs these loops without a JIT on a slower ARM core; × 10–30
is the usual gap, the upper end taken): estimator ≈ 1.7 ms p95, full decision ≈ 7 ms p95, against a 50 ms decision
interval and the 40 ms cut-off.

## 8. ADR text (ADR-029 in doc 01)

**ADR-029 — Assisted driving: predictive joystick assist with a learned dynamics estimator, gated in simulation;
realistic simulator dynamics opt-in**

- *Decision*: add an opt-in realistic drive model to the simulator (`shared/dynamics.ts`, Simulator 4th argument;
  default unchanged). Add a predictive, map-aware joystick assist that can only slow the stick or bend it ≤ 75°,
  using only cells the mapper marked occupied, and an MLP that estimates the robot's dynamics from 3 s of commands
  and samples. Ship both behind a switch (then in Setup, now Menu → Experimental), off by default, offered only if the simulator gate (§5.1) recorded
  in the model manifest passed; the nominal assist has its own gate (`gates.nominalSim`), and if it fails nothing
  is offered, since a predictor that does not help is extra behaviour with no benefit.
- *Why*: research-c showed a 13× bump reduction in Python with a perfect map and true pose; the owner asked for
  large UX wins tested in simulation first. The ideal simulator cannot rank driving aids (no latency, no momentum),
  so a randomized realistic plant was needed for an honest number.
- *Consequences*: with the app's own maps and pose the win does not survive (§5.2); the gate failed, the switch is
  not offered, and the 175 KB model ships inactive. Further work on the assist must improve map knowledge and pose
  first (§9). The simulator option is available to every tool; its ranges are mostly guesses until calibrated.

## 9. Not verified and open items

- Nothing ran on a BB-8 or a phone: no real latency, braking, drift, phone inference time or feel. The dynamics
  ranges are guesses except the speed median and the STOP roll-out (§2.1).
- The assist's physics equals the simulator's; a real BB-8 may differ in structure, not only in parameters.
- When no candidate keeps the margin, the cost can pick the unchanged stick (`blocked` interventions); a "prefer
  slowing when blocked" rule was not evaluated.
- With SLAM, streamed velocity is not rotated into a corrected map frame.
- The evaluation does not model the controller's start boost (× 1.6 for 300 ms from rest) or hold steps, which apply
  after the assist in the app; it decided at 10 Hz, the app at up to 20 Hz.
- Collision events are not delayed by `observationLatency` in the simulator.
- Untested levers: a 10 cm margin (§5.1), more map knowledge for the assist (e.g. Phase 9 predicted walls as soft
  obstacles), pose correction.

## 10. Reproduce

```bash
# data (≈ 4 min with 2 processes)
for s in 0/2 1/2; do bun tools/ml/assist/generate.ts --split train --layouts 0:240 --robots 5 --minutes 2 --out tools/ml/data/assist --shard $s & done; wait
for s in 0/2 1/2; do bun tools/ml/assist/generate.ts --split train --layouts 240:1000 --robots 5 --minutes 2 --out tools/ml/data/assist --shard $s & done; wait
for s in 0/2 1/2; do bun tools/ml/assist/generate.ts --split val --layouts 0:40 --robots 5 --minutes 2 --out tools/ml/data/assist --shard $s & done; wait
# pilots and the single full training (python: /home/claude/mlvenv, torch CPU)
python tools/ml/assist/train.py pilot --epochs 8
python tools/ml/assist/train.py pilot --epochs 20 --subset 400000 --sizes 64 128
python tools/ml/assist/train.py full --hidden 128 --epochs 60 --threads 3 --seed 0
# gate (writes gates into the manifest) and supplementary runs
bun tools/ml/assist/evaluate.ts --split test --layouts 0:60 --robots 6 --maps premapped,live --write-gate --out tools/ml/runs/assist/eval/final
bun tools/ml/assist/evaluate.ts --split test --layouts 0:60 --robots 6 --maps premapped,live --conditions raw,nominal,learned --scale 1.4 --out tools/ml/runs/assist/eval/ood14
bun tools/ml/assist/evaluate.ts --split test --layouts 0:60 --robots 6 --maps premapped,live --conditions raw,nominal,learned --ideal --out tools/ml/runs/assist/eval/ideal
bun tools/ml/assist/evaluate.ts --split test --layouts 0:60 --robots 6 --maps truth --out tools/ml/runs/assist/eval/truth
bun tools/ml/assist/bench.ts
bun tools/ml/bundle.ts            # then: bun run --cwd app check:ml-bundle
```

Generation and evaluation are deterministic in their seeds; training is seeded, but multi-threaded float sums can
differ in the last digits between machines. (The 20-epoch pilot ran while only the first 280,800 training windows
existed.)

## 11. Manual phone test

With the current artifacts only rows 1–2 apply; rows 3–9 are for a build whose model passed a gate.

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect. Menu → Experimental → **Assisted driving**. | The switch stays **Off**; the notice says it did not pass its simulator gate. Diagnostics shows the same notice. | [ ] |
| 2 | Drive with the joystick for 30 s. | Driving is exactly as before. | [ ] |
| 3 | Load a saved room, switch Assisted driving On, start recording. | Switch **On**; Diagnostics "On, learned dynamics" (or "typical dynamics"). | [ ] |
| 4 | Drive at Med toward a mapped wall, thumb held still. | BB-8 slows and/or veers along the wall before reaching it; it never speeds up. | [ ] |
| 5 | Same toward an obstacle **not** on the map. | Same as normal driving (it only knows the map). | [ ] |
| 6 | Release the stick mid-approach; press STOP during an approach. | BB-8 stops exactly as without the assist. | [ ] |
| 7 | Battery Low; lift BB-8 while assisted. | Same caps and lift handling as without the assist. | [ ] |
| 8 | Drive 2 min in a cluttered area with and without the assist, same route. | Note bumps each way and the feel (lag, wobble, unwanted bends). | [ ] |
| 9 | Stop recording; open the `.ndjson`; run `bun run replay -- <file>`. | One `"k":"assist","event":"loaded"` line and `"event":"intervention"` lines; replay still parses it. | [ ] |

Record: bumps with / without (row 8), worst felt lag, any notice in Diagnostics.
