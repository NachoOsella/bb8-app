# 19 — Phase 9 ML training record

This is the record of how the first trained Phase 9 models (map completer 1.0.0 and explore
policy 1.0.0) were produced on 2026-12-11: data, commands, hyperparameters, seeds, hardware, measured
times, results, and what is still untested. It exists so a later session can reproduce or extend the
work without rediscovering it. The design is in [doc 18](18-ml-map-exploration.md) and the decisions
in [ADR-019 and ADR-028](01-decisions.md). Commands are run from the repository root.

> **Nothing here was tested on the real BB-8.** Every number below comes from the simulator in
> `app/src/sim/` with procedural rooms. The real-room (9A) and paired-session (9B) gates are open;
> see [the manual test](manual-tests/phase-9-ml.md).

## 1. What Phase 9 adds

- **9A — map completer.** From the live baseline map (ADR-021: `BaselineMapper` is the default, SLAM is
  opt-in, so Phase 9 reads the baseline `ChunkedGrid`, ADR-028), a 64×64 crop around BB-8 goes through a
  small U-Net that predicts which unseen cells are walls or furniture. The app shows the result as a
  hatched, display-only "Predicted walls" layer (toggle in Menu → Experimental). It never blocks A*; the planned soft
  cost (λ = 4) only turns on when the manifest records both `gates.sim` and `gates.real` as `passed`,
  and `gates.real` is still `pending`.
- **9B — exploration policy.** A small network picks one of 7 high-level exploration actions (go to the
  nearest or the largest frontier, confirm a predicted wall, wall-follow left or right, relocalize at a
  known obstacle, return home) from a 15×15×3 crop and 10 scalars. The classic `Explore` stays the
  default; the Classic / RL choice in Map options appears only when both models load and the policy's manifest
  records `gates.sim: "passed"`.
- **Inference** is pure TypeScript in `app/src/brain/ml/` (no native code, no new npm package). The
  models are bundled as base64 in `app/src/runtime/mlModels.generated.ts`, so a JS update carries them
  and **the APK needs no native rebuild**.

## 2. Environment used

| Item | Value |
|---|---|
| Machine | Cloud container, 4 vCPU Intel Xeon @ 2.30 GHz, 15 GB RAM, no GPU |
| Bun | 1.4.4 |
| Python | 3.13.18 in a venv |
| PyTorch | 2.15.0 (PyPI wheel, run on CPU) |
| NumPy | 2.5.5 |

Setup (versions pinned in `tools/ml/requirements.txt`):

```bash
python3 -m venv .venv-ml
.venv-ml/bin/python -m pip install -r tools/ml/requirements.txt
```

The CPU-only index of PyTorch was not reachable from the training machine, so the default PyPI wheel was
used; it runs on CPU unchanged. Data (`tools/ml/data/`) and runs (`tools/ml/runs/`) are git-ignored; only
the exported artifacts in `tools/ml/artifacts/` and `tools/ml/map-completion/extrapolator-params.json`
are committed.

## 3. 9A dataset: how it is built

Everything comes from `tools/ml/common/rooms.ts`, `tools/ml/common/episode.ts`,
`tools/ml/map-completion/samples.ts` and `generate.ts`.

1. **Rooms.** Each layout seed builds a procedural room in one of 6 categories: `empty`, `box` (a box,
   cabinet or sofa footprint), `l-shape`, `corridor`, `cluttered`, `table-legs`. The category and every
   dimension come from the seed, so a room can always be rebuilt.
2. **Splits by seed range.** `layoutSeed(split, i) = base + i` with bases train 0, val 1,000,000,
   test 2,000,000. Test rooms are never seen in training or threshold selection.
3. **Simulator noise (domain randomization, per episode).** Distance scale error ±3 %, turn bias ±1.5 %,
   locator noise 0.001–0.004, wall slip 0.05–0.2, head-collision rate 0–2 %. The first draft used ±5 % and
   ±3 %; the map drifted so far from the true room in long runs that labels stopped matching inputs, so
   the ranges were narrowed before the full generation.
4. **Episodes.** Per layout, 3 episodes of classic `Explore` driving the simulated BB-8 for 60–600 s,
   with the live `BaselineMapper` (the same mapper the app uses), 100 ms brain ticks.
5. **Snapshots.** The first at 20 s, then every 40–60 s. Each snapshot is one sample:
   - **Input** (featureVersion 1, `app/src/brain/map/mlFeatures.ts`): a 64×64 crop of 5 cm cells
     (3.2 m) centred on the robot's mapped pose, 3 channels: `sigmoid(L)` where observed else 0.5;
     1 where `L ≤ -0.2` (confidently free, visited); 1 where `|L| > 0.15` (observed).
   - **Target:** the true solid cells of the room (outside the room counts as solid).
   - **Scored mask:** unobserved cells inside the room that are truth free or a truth wall surface (a
     solid with a free 8-neighbour). Observed cells are not scored: the model is graded only on what
     BB-8 has not seen.
   - **Alignment filter:** a snapshot is dropped when fewer than 60 % of its observed occupied cells lie
     within one cell of a true solid (the map has drifted and the target would describe another room).
6. **Storage.** Shards of ≤134 layouts, `shard-NNNN.json` (header) + `.bin` (Float32 inputs, uint8
   targets and mask), 57,344 bytes per sample.

Commands and measured times (4 Bun workers):

```bash
bun tools/ml/map-completion/generate.ts --split val   --layouts 0:400  --out tools/ml/data/map-completion --workers 4
bun tools/ml/map-completion/generate.ts --split test  --layouts 0:400  --out tools/ml/data/map-completion --workers 4
bun tools/ml/map-completion/generate.ts --split train --layouts 0:2000 --out tools/ml/data/map-completion --workers 4
```

| Split | Layouts | Samples | Size | Wall time |
|---|---|---|---|---|
| train | 2000 (seeds 0–1999) | 33,144 | 1.8 GB | 30.5 min |
| val | 400 (1,000,000–1,000,399) | 6,557 | 359 MB | 7.3 min |
| test | 400 (2,000,000–2,000,399) | 6,826 | 373 MB | 8.0 min |

About 15–20 % of snapshots were dropped by the alignment filter. Category counts are balanced within
±10 % (train: empty 5706, box 5309, l-shape 5576, corridor 6204, cluttered 5285, table-legs 5064).

## 4. 9A training

`tools/ml/map-completion/train.py`, model `MapCompleterUNetV1` in `tools/ml/common/models.py`
(depthwise-separable U-Net, 31,615 parameters, 19.3 M multiply-adds per forward).

```bash
.venv-ml/bin/python tools/ml/map-completion/train.py --run-name v1 --epochs 20 --pos-weight 1 --threads 4 --model-version 1.0.0
```

| Hyperparameter | Value |
|---|---|
| Loss | BCE on scored cells only |
| Positive weight | 1 (about 5 % of scored cells are solid; higher weights hurt precision) |
| Optimizer | AdamW, lr 2e-3, weight decay 1e-4, grad clip 1.0 |
| Schedule | 100 warm-up steps, cosine to 2 % of lr |
| Batch | 64 (518 steps per epoch) |
| Augmentation | the 8 dihedral symmetries (rotations and flips) |
| Seed | 0 |
| Epochs | 20, best checkpoint by validation loss (epoch 19) |

Measured: 59 min wall for 20 epochs (≈150 s training + 23 s validation per epoch, ~215 samples/s).
Validation loss went from 0.132 after epoch 0 to 0.1185 at epoch 19, still falling slowly.
The trainer exports `tools/ml/artifacts/map-completer/{manifest.json, weights.bin, reference.json,
training.json}`; `weights.bin` is Float32 little-endian, 126,460 bytes, sha256
`da80e189a60a2a4fe7c114e77ac3ae9a1d6ddfa0450ff0f5f90c9b69e9bd944f`.

## 5. 9A evaluation

```bash
bun tools/ml/map-completion/evaluate.ts --split val --select-threshold \
  --data tools/ml/data/map-completion --out tools/ml/runs/map-completion/eval/val.json
# copy the printed threshold into metadata.decisionThreshold of the manifest
bun tools/ml/map-completion/evaluate.ts --split test \
  --data tools/ml/data/map-completion --out tools/ml/runs/map-completion/eval/test.json
# copy gates.sim and the summary into the manifest's metadata (see tools/ml/README.md)
```

Scoring uses a one-cell tolerance (ADR-028), the same as the wall-coverage gate: the baseline mapper
marks a contact about one cell off the true surface, and exact-cell scoring punished predictions that
were right up to that offset. Validation took 3.3 min and test 2.7 min (single Bun process).

- **Threshold** frozen on val: **0.39**, the smallest with precision ≥ 0.90 and FPR ≤ 0.05.
- **Classical baseline:** a line extrapolator (PCA on observed wall cells, extended along the line).
  The best of 56 configurations on val reached only 61 % precision, so none had an operating point at
  0.90; the frozen best-F1 configuration (reach 24, radius 3, linearity 0.8) is in
  `tools/ml/map-completion/extrapolator-params.json`.

Held-out **test** results (400 layouts, 6,826 samples, 95 % bootstrap intervals over layouts):

| | Precision | Recall | False walls (FPR) |
|---|---|---|---|
| Model @ 0.39 | **90.8 %** [89.2, 92.2] | **45.9 %** [44.0, 48.0] | **0.27 %** |
| Line extrapolator (best F1) | 60.3 % | 55.7 % | 2.2 % |

Per category, model precision / recall: empty 95.8 / 57.4, box 91.4 / 42.2, l-shape 88.7 / 47.3,
corridor 92.5 / 64.6, cluttered 86.7 / 30.4, table-legs 90.3 / 46.5 (%).

**Sim gate: passed** under the doc 18 wording ("recall at that precision at least 10 points above the
classical extrapolator"): at precision ≥ 0.90 the extrapolator has no operating point, so its recall
there is 0 and the gain is 45.9 points. Read this honestly: against the extrapolator at its own 60 %
precision, the model finds 9.8 points fewer wall cells, but it invents about 8× fewer false walls. On
validation, at the threshold where the model's precision matches the extrapolator's (0.10: 60.4 %),
its recall is 61.0 % vs 53.4 %, and at 0.15 it beats the extrapolator on both precision (72 %) and
recall (55 %). Cluttered rooms are the weakest category.

TypeScript forward pass in Bun on the same machine: mean 23.5 ms, p95 36.7 ms, workspace 1.7 MiB.
The phone will be slower; the runtime budget is 200 ms and the predictor runs every 2 s (and 300 ms
after a new obstacle), off the control loop.

## 6. 9B training

Model `ExplorePolicyV1` (`tools/ml/common/models.py`, 26,471 parameters): input 15×15×3 crop of 0.2 m cells
(sampled 4×4 from the live map) plus 10 scalars = 685 values; output 7 action logits. Observation code is
`app/src/brain/behaviors/rlObservation.ts`, shared by `tools/ml/rl/env.ts` and `RlExplore`. The battery
scalar comes from the reported battery state (OK 1, Low 0.15, Critical 0) in training and in the app:
BB-8 reports states, not a fraction, and a first run that fed the simulator's continuous fraction was
stopped at iteration 75 and discarded after review, because the phone could never provide that input.

Episodes (`tools/ml/rl/env.ts`): a `rooms.ts` layout with the same randomized noise as 9A, the live
`BaselineMapper`, the classic `AutonomyController` with `RlExplore` choosing actions, 100 ms brain ticks,
the trained 9A completer feeding the predicted channel (refreshed every 2 s), and a battery that runs out
after 6–15 min (drawn per episode). Training rooms come from the train seed range, validation from the
val range; the test range is untouched until the gate.

Reward v1 (`tools/ml/rl/reward-v1.json`, simulator truth only): +10 × gain in true wall-surface coverage,
+2 × gain in confirmed-free coverage, −0.02 per metre·second of pose error, −0.2 per hit on an already
mapped obstacle, −0.02 per second stuck, +3 × (1 − home error / 0.3 m) on reaching home, −2 when the
episode ends away from home; 16 min cap.

```bash
.venv-ml/bin/python tools/ml/rl/ppo.py --run-name v2 --iterations 150 --episodes-per-iter 32 \
  --bc-episodes 64 --workers 4 --predicted auto --model-version 1.0.0
```

| Hyperparameter | Value |
|---|---|
| Warm start | behaviour cloning on 64 teacher episodes (classic-like: largest frontier, wall-follow on contact), 30 epochs, lr 1e-3, batch 64 |
| PPO | 150 iterations × 32 episodes, γ 0.99, GAE λ 0.95, clip 0.2, entropy 0.01, 4 epochs, minibatch 256 |
| Learning rates | actor 3e-4, separate critic 1e-3, grad-norm clip 0.5 |
| Validation | 32 fixed val episodes (argmax) every 5 iterations; the best is exported |
| Seed | 1 |
| Rollouts | 4 parallel Bun workers; each worker checks the map-completer SHA-256 the run started with |

Measured: behaviour cloning reached 97.8 % action accuracy (86 % on contact decisions) in about 40 s;
PPO took 49 min (≈15 s of rollouts per iteration). Validation mean return (noisy, 32 episodes) was 0.88 at iteration 5, 2.0 at
iteration 10 and best at 2.66 at iteration 90; later iterations stayed around 2.2–2.5. Exported to `tools/ml/artifacts/explore-policy/`
(105,884 bytes, sha256 `49e8596cde88d7749ebd2557a20050d3330043735b394dd828e2eac7f66a1c63`).
The policy almost always picks "go to largest frontier" and, after contacts, wall-follow (mostly right);
it never chose nearest frontier, confirm predicted wall, relocalize or return home on its own.

## 7. 9B evaluation

```bash
bun tools/ml/rl/evaluate.ts --episodes 120 --workers 4 --predicted auto --out tools/ml/runs/rl/eval/v2 --write-gate
```

120 paired episodes on held-out test rooms (20 per category, seed 1), the same room, noise and battery for
Classic and RL (argmax), with the trained 9A completer (2 min wall time). `--write-gate` refuses to record
a gate measured without the trained completer and stores its SHA-256, which the app checks.

| Metric | Classic | RL | Required | Result |
|---|---|---|---|---|
| Wall coverage per simulated minute | 0.081 | 0.125 | ≥ 1.15× | **1.54×, met** |
| Wall cells per exploring contact | 2.01 | 2.03 | ≥ 1.10× | 1.01×, not met |
| Position error (ATE) | 0.275 m | 0.230 m | ≤ 1.05× | 0.84×, met |
| Return home before the battery ran out | 63 % | 43 % | ≥ 95 % | **not met** |
| Final wall coverage | 0.655 | 0.702 | ≥ 0.95× | 1.07×, met |

**Sim gate: failed.** RL maps walls about 54 % faster and ends with more of the room mapped, but it does
not hit walls more efficiently and it gets home less often than Classic. Neither reaches the 95 %
return-home bar: in this simulator, ReturnHome on raw odometry fails about a third of the time even for
Classic, so that criterion mostly measures the classic return path. The manifest records
`gates.sim: "failed"`, and the app therefore keeps the Classic / RL choice hidden. The policy is bundled
so the next run can compare against it; it does not change anything BB-8 does.

## 8. Export and loading in the app

1. Trainers write `tools/ml/artifacts/<model>/manifest.json` + `weights.bin` (+ `reference.json`, PyTorch
   outputs on fixed inputs). The manifest carries model id and version, architecture, tensor table,
   feature version, sha256 of the weights, and `metadata` (`decisionThreshold`, `gates`, training and
   evaluation summaries, `untrained` for placeholders).
2. `bun tools/ml/bundle.ts` embeds both artifacts as base64 in
   `app/src/runtime/mlModels.generated.ts`; `bun tools/ml/bundle.ts --check` (CI) fails if it is stale.
3. At runtime `app/src/runtime/ml.ts` decodes the weights, checks the sha256, shapes and versions, and
   refuses `untrained` artifacts. The map completer is used for the display layer; the policy is offered
   only with `gates.sim: "passed"`. Any load, prediction or decision failure falls back to classic
   behaviour and shows the reason in the Menu (Experimental) and Diagnostics; recordings log `k: 'ml'` events.
4. The one critical test, `app/src/brain/ml/forward.test.ts`, checks the TypeScript forward pass of both
   artifacts against `reference.json` (tolerance 1e-4). After retraining, regenerate `reference.json`
   (the trainers do it) and re-run `bundle.ts`.

## 9. Reproducing from scratch

```bash
# 9A
bun tools/ml/map-completion/generate.ts --split val   --layouts 0:400  --out tools/ml/data/map-completion --workers 4
bun tools/ml/map-completion/generate.ts --split test  --layouts 0:400  --out tools/ml/data/map-completion --workers 4
bun tools/ml/map-completion/generate.ts --split train --layouts 0:2000 --out tools/ml/data/map-completion --workers 4
.venv-ml/bin/python tools/ml/map-completion/train.py --run-name v1 --epochs 20 --pos-weight 1 --threads 4 --model-version 1.0.0
bun tools/ml/map-completion/evaluate.ts --split val --select-threshold --data tools/ml/data/map-completion --out tools/ml/runs/map-completion/eval/val.json
#   set metadata.decisionThreshold in tools/ml/artifacts/map-completer/manifest.json
bun tools/ml/map-completion/evaluate.ts --split test --data tools/ml/data/map-completion --out tools/ml/runs/map-completion/eval/test.json
#   set metadata.gates.sim (and simEvaluation) from test.json
.venv-ml/bin/python tools/ml/rl/ppo.py --run-name v2 --iterations 150 --episodes-per-iter 32 --bc-episodes 64 --workers 4 --predicted auto --model-version 1.0.0
bun tools/ml/rl/evaluate.ts --episodes 120 --workers 4 --predicted auto --out tools/ml/runs/rl/eval/v2 --write-gate
bun tools/ml/bundle.ts
bun test
```

Everything is seeded (layout seeds, sampler streams, torch seed 0, PPO seed 1), so a rerun on the same
software versions should land close to these numbers; CPU thread scheduling can still change the last
digits of training.

## 10. Open items and limits

- **No real-robot test.** The predicted-walls overlay, the RL switch and the recorder fields are built
  but have not run on the BB-8. Follow [the manual test](manual-tests/phase-9-ml.md) first.
- **9A real-room gate** (3 measured rooms × 2 sessions) is not done, so `gates.real` stays `pending` and
  the A* soft cost stays off.
- **Simulator gap.** Rooms are procedural rectangles, L-shapes, corridors and simple furniture; real
  rooms have doors, irregular furniture and different collision behaviour. Expect lower numbers.
- **Recall is modest** (46 % of unseen wall cells at 91 % precision) and weakest in cluttered rooms.
  More data, more epochs (validation loss was still falling) or a larger crop are the next levers.
- **9B did not pass its simulator gate.** Next steps worth trying: a reward term for wall cells per
  contact, letting the policy learn when to return home (it never picks ReturnHome; the battery Low rule
  does it), more iterations, and fixing the classic ReturnHome failures in the simulator first, since
  the 95 % bar is out of reach for Classic too.
- **Phone speed is unmeasured.** The load-time check refuses the map completer if one forward pass takes
  more than 200 ms on the phone; then the overlay says so in the Menu (Experimental) and Diagnostics.
