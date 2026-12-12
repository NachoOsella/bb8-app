# 18 — ML for map completion and exploration

> [Phase 10 training](24-training.md) and [mission evaluation](25-mission-evaluation.md) use separate model identifiers, recurrent state and candidate features under ADR-032. The Phase 9 artifacts and gates remain unchanged.

This document describes Phase 9 as built. Phase 9 was re-planned by **ADR-028**: Phase 5 kept `BaselineMapper` as the live mapper (ADR-021), so both models read the live map of whichever mapper is running, the baseline by default, and all training data, rollouts and evaluations use `BaselineMapper`. Code, training tools and the one critical test exist; trained models, their measured results and every real-robot check are still open (doc 13).

**Core rule:** every model stays inactive unless it beats its classical alternative on measured simulator results **and** real-session evaluation. A model never replaces the confirmed map or the classical safety mechanisms. In this release both models ship bundled but inactive: the 9A prediction is a display-only overlay, and RL Explore is an opt-in experiment behind a switch.

Sizes and operation counts below are computed from the architectures. Latencies are measured on the training PC in Bun, not on a phone. Training metrics go in [Measured results](#measured-results) once a trained model exists; nothing here is a result on the real robot.

## 1. Runtime and training boundary

- `app/src/brain/ml/` contains only deterministic inference in pure TypeScript. It has no Python, PyTorch, TFLite, ONNX Runtime, native ML library, or external package dependency. It imports only `app/src/shared/` (`result.ts`, and `sha256.ts` for the weights hash). `app/src/brain/map/predicted/` also imports only `shared/`. ESLint enforces both.
- Offline training tools live under `tools/ml/`, outside `app/`. Python and PyTorch are used only to train and export models. Dataset generation, simulator episodes, rollouts, and post-training evaluation use TypeScript/Bun and the same `app/src/` code as the app. Commands: [`tools/ml/README.md`](../tools/ml/README.md).
- No training, model conversion, Python runtime, or native ML runtime is included in the Android app. The models reach the app as a generated TypeScript module (§2.2), so no native code changes and no APK rebuild is needed for them.
- The classical `Explore`, `WallFollow`, A*, and return-home safety behavior remain the default and fallback (doc 08).
- ML inference produces a separate prediction layer or a high-level action. It never writes predictions into the confirmed map and never emits motor commands.

## 2. Model artifact format

Each model is a directory `tools/ml/artifacts/<modelId>/`, with `modelId` `map-completer` or `explore-policy`:

| File | Contents |
|---|---|
| `manifest.json` | Format, versions, tensor table, weights SHA-256, metadata |
| `weights.bin` | Little-endian Float32 tensors, concatenated in manifest order without padding |
| `reference.json` | Two PyTorch input/output cases for the critical forward test (§2.1) |
| `training.json` | Training summary (map completer only): data, hyperparameters, best epoch, wall time |

The manifest, written by `tools/ml/common/export.py`:

```json
{
  "format": "bb8-ml-model",
  "formatVersion": 1,
  "modelId": "map-completer",
  "modelVersion": "1.0.0",
  "architecture": "map-completer-unet-v1",
  "featureVersion": 1,
  "weights": {
    "file": "weights.bin",
    "byteOrder": "little-endian",
    "byteLength": 126460,
    "sha256": "<64 lowercase hex digits>"
  },
  "tensors": [
    { "name": "enc0.0.dw.weight", "shape": [3, 3, 3, 1], "dtype": "float32", "offsetBytes": 0, "byteLength": 108 }
  ],
  "metadata": {
    "gates": { "sim": "pending", "real": "pending" },
    "decisionThreshold": 0.5
  }
}
```

Offsets are contiguous, may not overlap or pass `byteLength`, and every tensor's shape must match the architecture exactly. The exporter rejects non-finite weights and metadata. The `metadata` keys the app and tools read:

| Key | Model | Meaning |
|---|---|---|
| `gates.sim`, `gates.real` | both | `pending`, `passed` or `failed`. A fresh export has both `pending` |
| `decisionThreshold` | map completer | Probability at or above which a cell is drawn as a predicted wall, frozen on the validation split (0.5 in a fresh export until `evaluate.ts` freezes it; 0.39 in v1.0.0) |
| `actionSetVersion` | explore policy | Must be `1` |
| `rewardVersion` | explore policy | Reward configuration the policy was trained with |
| `simEvaluation` | explore policy | Summary written by `rl/evaluate.ts --write-gate` |
| `untrained` | both | `true` on seeded random placeholders (`common/make_random_artifacts.py`); the app refuses such a model |

The app decodes and validates a model once, on first use: schema, versions, offsets, sizes, SHA-256 (pure TypeScript, `shared/sha256.ts`), finiteness, architecture, feature version and every tensor shape (`decodeModelBundle`, `createMapCompleter`, `createExplorePolicy`). Any failure, or `untrained: true`, leaves the model unavailable: the classical map and Explore keep running, and the Menu (Experimental) and Diagnostics → **Models** show why. Recordings carry model ID, version and weights hash (doc 11).

### 2.1 TypeScript forward contract

- Activations use contiguous `Float32Array` buffers in **NHWC** order, row-major, channels last. Input and output shapes are fixed by the feature version.
- Weights: convolution `[kernelY, kernelX, inputChannel, outputChannel]`; depthwise `[kernelY, kernelX, channel, 1]`; dense `[input, output]`; biases `[output]`.
- Convolutions use explicit zero padding (1 for 3 × 3) and the strides of the architecture. A stride-2 convolution on an even size halves it. The accumulation order is fixed; small differences from PyTorch are covered by the reference tolerance.
- Supported operations are exactly those the two architectures use: depthwise and pointwise convolution, standard 3 × 3 convolution, bias, ReLU, 2 × 2 max pooling (floor), nearest-neighbor upsampling by 2, channel concatenation, dense layers, sigmoid, argmax. No batch normalization, dropout, or data-dependent graph runs in the app.
- `createMapCompleter` / `createExplorePolicy` allocate the workspace once; `forward(input, output)` writes into caller-provided arrays and makes no heap allocation per inference. No clock, random number generator, async work, or mutable global state is used in the forward pass.
- **The one critical test** (`app/src/brain/ml/forward.test.ts`, doc 12): for each bundled artifact, the TypeScript forward pass matches both cases of `reference.json` within `|a − b| ≤ 1e-4 · max(1, |b|)`, a repeated run is bit-identical, the hash in `reference.json` matches the manifest, and a weights file with one flipped bit is refused. Reference outputs are probabilities for 9A and logits for 9B, written by `tools/ml/common/reference.py` from the PyTorch definitions in `tools/ml/common/models.py`.

### 2.2 Bundling

`bun tools/ml/bundle.ts` copies both artifacts into `app/src/runtime/mlModels.generated.ts`: each manifest as JSON and each `weights.bin` as base64 lines (about 340 KB of source for both models). It checks the byte length and SHA-256 before writing. `bun tools/ml/bundle.ts --check` (`bun run check:ml-bundle`) fails when the generated file is stale; CI runs it. Retraining changes the weights and their hash, and the manifest's metadata changes after each evaluation, so rerun `bundle.ts` after either.

## 3. 9A — Supervised map completer

### Objective and interface

Predict likely walls and furniture the robot has not touched yet, from the sparse map made by collisions and traversed free space.

**Features, `featureVersion` 1** (`app/src/brain/map/mlFeatures.ts`). An axis-aligned 64 × 64 crop of the live 5 cm `ChunkedGrid` (3.2 × 3.2 m) centered on BB-8: origin cell `i0 = floor(x / 0.05) − 32`, `j0 = floor(y / 0.05) − 32` for the pose `(x, y)` in the map frame. Crop row `r`, column `c` is map cell `(i0 + c, j0 + r)` (row 0 is the lowest `j`). With `l` the cell's log-odds, a cell is *observed* when `|l| > 0.15` and *visited free* when `l ≤ −0.2`. Input `[64, 64, 3]`, NHWC index `(r · 64 + c) · 3 + ch`:

1. occupancy: `sigmoid(l)` when observed, 0.5 otherwise;
2. visited free: 1 or 0;
3. observed: 1 or 0.

No further normalization is applied. Output `[64, 64, 1]`: occupancy probability per crop cell, same indexing. Observed cells get no prediction; the confirmed map stays authoritative.

### Model

`map-completer-unet-v1` (`MapCompleterUNetV1` in `tools/ml/common/models.py`). Every block is a separable convolution: depthwise 3 × 3 (pad 1, bias) → pointwise 1 × 1 (bias) → ReLU. Decoders concatenate `[upsampled, skip]`.

| Stage | Operation | Output shape (NHWC) |
|---|---|---|
| Input | 3 feature channels | `[64, 64, 3]` |
| Encoder 0 | two blocks, 16 channels | `[64, 64, 16]` |
| Encoder 1 | stride-2 block, then one block, 32 channels | `[32, 32, 32]` |
| Encoder 2 | stride-2 block, then one block, 48 channels | `[16, 16, 48]` |
| Bottleneck | stride-2 block, then one block, 64 channels | `[8, 8, 64]` |
| Decoder 2 | nearest upsample, concatenate encoder 2 (112 channels), two blocks, 48 channels | `[16, 16, 48]` |
| Decoder 1 | nearest upsample, concatenate encoder 1 (80 channels), two blocks, 32 channels | `[32, 32, 32]` |
| Decoder 0 | nearest upsample, concatenate encoder 0 (48 channels), two blocks, 16 channels | `[64, 64, 16]` |
| Head | 1 × 1 convolution + sigmoid | `[64, 64, 1]` |

Size: **31,615 parameters** (126,460 bytes of Float32 weights) and about **19.3 million multiply-accumulates** per forward pass. One forward pass takes about **22 ms in Bun** on the training PC; phone latency is still to measure (the runtime turns predictions off if one takes over 200 ms).

### Training data

Synthetic only, from `tools/ml/map-completion/generate.ts`:

- **Rooms** (`tools/ml/common/rooms.ts`): procedural rooms of about 2–5 m in **6 categories**, `empty`, `box`, `l-shape`, `corridor`, `cluttered`, `table-legs` (category = layout seed mod 6), with a random home heading so walls are not axis-aligned in the map frame, and at least 0.25 m clearance at home.
- **Splits by room geometry:** train, validation and test use disjoint layout-seed ranges (from 0, 1,000,000 and 2,000,000), so no room appears in two splits.
- **Episodes:** 3 per layout, each running classic Explore with the live `BaselineMapper` and `AutonomyController` for 60–600 s, with simulator noise drawn per episode (domain randomization): `scaleError` ±0.03, `turnBias` ±0.015, `locatorNoise` 0.001–0.004, `wallSlip` 0.05–0.2, `headCollisionRate` 0–0.02.
- **Samples:** a 64 × 64 crop around BB-8 at 20 s and then every 40–60 s. A snapshot is dropped when fewer than 60% of its observed occupied cells have a truth solid within one cell: the drifted map would describe a different room than its target.
- **Target:** truth solid per cell from the simulator's truth grid; outside the truth grid counts as solid.
- **Scored cells** (loss mask and evaluation population): unobserved, inside the truth grid, and either truth free or a truth wall surface (solid with at least one free 8-neighbor). Confirmed input cells are never rewarded for being copied.
- Shards: `tools/ml/data/map-completion/<split>/shard-NNNN.{json,bin}` (format `bb8-ml-mapcomp-dataset` v1, git-ignored). Real sessions are never used for training.

**Training** (`tools/ml/map-completion/train.py`, PyTorch on CPU): binary cross-entropy on scored cells only (optional solid-class weight), AdamW with warmup and a cosine schedule, gradient clipping, and one of the 8 rotations/flips per batch. The checkpoint with the lowest validation loss is exported, with both gates `pending` and a placeholder threshold of 0.5.

### Runtime use and safety

`app/src/runtime/runtimeMl.ts` and `app/src/runtime/ml.ts`:

- The map completer loads on first use: the Predicted walls switch in Menu → Experimental, or the Map sheet's model check. Loading times one forward pass on a blank crop; if it exceeds the **200 ms** budget the model is refused there, before any autonomy, so a slow phone never runs a first slow pass mid-drive. Predictions run only while the **Predicted walls** overlay is on or RL Explore is running: every **2 s**, and **300 ms** after a new obstacle at the earliest. They never run while a finger drives, while aiming, or while BB-8 is lifted. A forward pass over the **200 ms** budget, or any non-finite or out-of-range output, turns predictions off until the next connection and says why.
- Predictions live in `brain/map/predicted/` (`PredictedLayer`): only the latest crop, with model ID, version, hash and time. It never reads or writes the `ChunkedGrid`. A re-anchor, room load, map reset or disconnect clears it.
- The overlay draws the cells at or above `decisionThreshold`, hatched and faint, distinct from confirmed walls (doc 09).
- **Predictions never block A*.** The soft cost is `cost += 4 · p` on cells the live grid still has unobserved; it cannot block a cell, remove a route, or change a known-free cell. It applies only when the manifest says `gates.sim === 'passed'` **and** `gates.real === 'passed'` (ADR-028). The real gate needs the real-room evaluation below, which has not happened, so **the soft cost is off in this release** and predictions are display only.

### Evaluation and activation gate

`tools/ml/map-completion/evaluate.ts` runs the exported model through the same TypeScript inference and compares it with no prediction and a classical straight wall-segment extrapolator (`extrapolate.ts`: a PCA line through occupied cells, extended over unknown cells up to the first observed-free cell).

**Scoring (ADR-028): one-cell (Chebyshev) tolerance**, the same tolerance as the wall-coverage gate, because the baseline mapper marks a contact about one cell off the true surface. Over scored cells:

- a predicted cell is a **true positive** when a truth solid lies within one cell, otherwise a **false positive**;
- **recall** = truth-solid scored cells with a predicted scored cell within one cell / truth-solid scored cells;
- **false-positive rate** = false positives / scored cells with no truth solid within one cell.

**Protocol:**

1. On the **validation** split, `--select-threshold` freezes the decision threshold: the smallest threshold with precision ≥ 0.90 and FPR ≤ 0.05 (over at least 100 predicted cells), or the best-F1 threshold if none qualifies. It also freezes the extrapolator's configuration from a grid of 56: the highest recall with precision ≥ 0.90, or the best F1 if none reaches 0.90 (recorded as `qualifiesAtGatePrecision: false`). The gate compares recall at precision ≥ 0.90, so an extrapolator that never reaches 0.90 counts as recall 0 there; the report also shows the raw recall difference to the best-F1 extrapolator at its own, lower precision. The extrapolator parameters go to `tools/ml/map-completion/extrapolator-params.json`; the threshold is copied by hand into the manifest's `metadata.decisionThreshold`.
2. The **test** split is evaluated once with both frozen. The report gives precision, recall, FPR and F1 overall and per category, with 95% bootstrap intervals over layouts, and forward-pass timing.

**Simulator gate (9A):** at least 100 held-out test layouts covering all 6 categories, precision ≥ 0.90, FPR ≤ 0.05, and recall at least 0.10 above the frozen extrapolator. The tool reports `passed` or `failed`; the result is copied by hand into `metadata.gates.sim`.

**Real-room gate (9A):** in at least 3 manually surveyed real rooms, with at least 2 recorded sessions per room, evaluate predictions against a hand-measured wall/furniture reference with the same scoring. Precision must remain ≥ 0.90, FPR ≤ 0.05, and recall must exceed the classical alternative. Real sessions are evaluation only. Only then may `metadata.gates.real` be set to `passed`.

If real-room transfer is not adequate, keep predictions as a research overlay or re-plan; never relax the confirmed-map and A* safety rules.

## 4. 9B — RL exploration

### Objective and prerequisites

Choose high-level exploration actions to map more walls with fewer collisions while keeping pose error low and getting home. RL Explore needs both models to load and validate, because its observation includes the 9A prediction (ADR-028). It is an opt-in experiment: classic Explore stays the default, and RL becomes a candidate for default only after both 9B gates pass.

### Observation, `featureVersion` 1

`app/src/brain/behaviors/rlObservation.ts`. A 15 × 15 crop aligned with BB-8's heading, 0.2 m per crop cell (3 × 3 m), row `r` forward and column `c` to the right, BB-8 at cell (7, 7). Each crop cell samples the map at 4 × 4 points rotated into the map frame. Image `[15, 15, 3]`, NHWC:

1. confirmed occupancy: per sample `sigmoid(l)`, 0.5 when unknown (`|l| ≤ unknownMaxAbsL`); the cell takes the maximum when any sample leans occupied (so thin walls survive), otherwise the mean;
2. 9A predicted occupancy: maximum over the samples, 0 where there is none;
3. frontier mask: 1 when any sample is a free cell with a 4-connected unknown neighbor.

Then 10 scalars, each clipped:

| Slot | Value | Normalization |
|---|---|---|
| 675 | position spread | / 0.5 m (0 with the baseline mapper) |
| 676 | time since the latest contact with any obstacle | / 10 s; 1 = none or older |
| 677 | distance to home | / 5 m |
| 678 | bearing to home | / π, signed, counterclockwise positive |
| 679 | bearing of the latest contact | / π; 0 = none |
| 680, 681 | nearest frontier distance and bearing | / 5 m (1 = none), / π |
| 682, 683 | largest frontier distance and bearing | / 5 m (1 = none), / π |
| 684 | battery, from the reported state: OK 1, Low 0.15, Critical 0 (the same in training: BB-8 reports states, not a fraction) | 0–1 |

Total **685 Float32 values**. Slot 676 counts every contact, not only contacts with known obstacles, so the policy can tell it is deciding at a contact. Changing any constant or order is a new feature version.

### Model and action space

`explore-policy-v1` (`ExplorePolicyV1`): 3 × 3 convolution (3→8, pad 1) + ReLU, 2 × 2 max pooling (15→7), flatten (392) and append the 10 scalars, dense 402→64 + ReLU, dense 64→7 logits. **26,471 parameters** (105,884 bytes), about **0.075 million multiply-accumulates** per forward pass.

Actions (`actionSetVersion` 1) are intents, **not motor commands**, executed by `RlExplore` (`app/src/brain/behaviors/RlExplore.ts`) with the existing behaviors:

| # | Action | Execution |
|---|---|---|
| 0 | `GoToNearestFrontier` | `GoTo` the nearest reachable frontier (deep probes first) |
| 1 | `GoToLargestFrontier` | `GoTo` the reachable frontier with the largest gain |
| 2 | `ConfirmPredictedWall` | `GoTo` a point 0.3 m from the strongest unobserved predicted cell (p ≥ 0.5, within 32 cells), then a low-speed touch |
| 3, 4 | `WallFollowLeft`, `WallFollowRight` | `WallFollow` on that side, after a low-speed approach if not touching |
| 5 | `RelocalizeAtKnownObstacle` | Route next to the nearest mapped obstacle and touch it at low speed |
| 6 | `ReturnHome` | End exploration; `AutonomyController` switches to classic `ReturnHome` |

The policy is asked at the start, when an action ends, at a contact, and every 10 s while a frontier route or a wait runs (the same answer keeps it running). An action with no valid target, an invalid index or a decider error falls back to the classic Explore choice for that decision. In the app the decision is the deterministic argmax (first index wins ties); during training actions are sampled from the logits with a seeded RNG. All controller and behavior protections stay active: speed limit, immediate Stop, battery cutoffs, lift and stuck handling, the 500 ms watchdog and `roll` keepalive. If the policy or its predictions fail, the runtime switches to classic Explore at once, or stops BB-8.

### Reward, `rewardVersion` 1

`tools/ml/rl/reward-v1.json`. Simulator truth only; the policy never sees it. Summed per 100 ms tick into the transition of the running action:

| Term | Coefficient |
|---|---|
| Gain in the fraction of true wall-surface cells mapped within one cell | +10 |
| Gain in confirmed-free mapped cells inside true free space, as a fraction of true free cells | +2 |
| True position error of the mapper, per meter-second | −0.02 |
| Hardware contact at an already-mapped obstacle | −0.2 each |
| Exploring with less than 2 cm true travel over 2 s, per second | −0.02 |
| Re-anchor at home before battery exhaustion | +3 · max(0, 1 − home error / 0.3 m) |
| Episode ends away from home (critical battery or failed ReturnHome) | −2 |

Episodes are truncated at 16 min. Coefficients are set on training and validation layouts only.

### Training: behavior cloning, then PPO

`tools/ml/rl/ppo.py` (PyTorch, CPU) with Bun rollout workers (`tools/ml/rl/worker.ts`, `env.ts`):

1. **Behavior-cloning warm start** (`--bc-episodes`): a classic-like teacher (wall follow on contact with the classic side rule, otherwise a frontier) runs episodes; the actor is fitted to its actions with cross-entropy and the critic to its discounted returns.
2. **PPO:** each iteration exports the actor as a new immutable `policyVersion`, runs `--workers` parallel Bun workers on complete episodes with that frozen snapshot, then computes GAE with a separate critic and runs clipped PPO updates with an entropy bonus. A fixed validation suite (argmax) runs every few iterations; the best actor by validation mean return is exported with both gates `pending`.

Episodes use training layouts (`rooms.ts` train split), `BaselineMapper`, the classical `AutonomyController`, 100 ms brain ticks, the same 9A predicted layer refreshed every 2 s (only with a trained map completer, unless forced), and a battery model with a runtime of 6–15 min (LOW at 15%, CRITICAL at 3%). Domain randomization per episode: room layout and category, the simulator noise ranges of §3, and battery runtime, all from the recorded episode seed.

**Rollout protocol `bb8-rl-rollout` v1.** Python never calls Bun per step. A job JSON names `format`, `schemaVersion: 1`, `featureVersion`, `actionSetVersion`, `rewardVersion`, `policyVersion`, the actor's SHA-256, `baseSeed`, worker index, scenario, episode count, layouts and selection mode (`sample`, `argmax` or `teacher`). Each completed episode is written as a 32-bit little-endian header length, the episode header JSON (episode ID and seed, versions, policy hash, `stepCount: T`, truncation, array descriptors), and a packed little-endian payload:

| Array | Type and shape | Meaning |
|---|---|---|
| `observations` | Float32 `[T + 1, 685]` | State before each action and the final state |
| `actions` | Uint8 `[T]` | Chosen action index |
| `rewards` | Float32 `[T]` | Per-transition reward |
| `oldLogProb` | Float32 `[T]` | Log probability under the frozen behavior policy |
| `terminated` | Uint8 `[T]` | 1 for a terminal state |

Episode seeds derive from `(baseSeed, policyVersion, workerIndex, ordinal)`; validation and test suites use fixed seeds so every policy sees the same episodes. Python rejects incompatible versions or a policy hash mismatch.

### Evaluation and activation gate

`tools/ml/rl/evaluate.ts` runs the same held-out test episodes (test split, every category; 120 by default) with classic Explore and with the policy in argmax mode, both on `BaselineMapper` (ADR-028), and compares them.

**Simulator gate (9B):**

- at least 100 held-out episodes across at least 5 room categories;
- wall coverage per simulated minute at least 15% above classic Explore;
- true wall coverage per collision at least 10% above classic;
- ATE (RMS true error of the mapper position) no more than 5% worse than classic;
- final wall coverage non-inferior: at least 95% of classic, so returning home early to inflate coverage per minute cannot pass;
- return-home success before battery exhaustion at least 95%.

`--write-gate` records the result in the manifest (`metadata.gates.sim`, `metadata.simEvaluation`); the weights and their hash do not change.

**Real-session gate (9B):** alternate Classic/RL runs from home on the real robot with the same fully charged start, room, speed limits and procedure; at least 3 pairs if battery runtime permits. Report per-run and median wall coverage per minute and per collision, plus return-home and localization error against surveyed landmarks. RL may become the default only if the paired results beat Classic on the primary coverage metric, do not worsen the secondary metric or return-home error, and show no safety failure. With too few or inconclusive pairs, Classic stays the default.

Save the policy and model hashes and the evaluation summary with every comparison.

## Measured results

Measured on the training PC (4 vCPU Intel Xeon at 2.30 GHz, CPU only). The full record, with commands, hyperparameters, seeds and times, is [doc 19](19-ml-training-record.md).

**9A map completer** (v1.0.0, 2,000 train / 400 validation / 400 test layouts, 20 epochs, about 59 min of training). On the held-out test split (400 layouts, 6,826 crops), with one-cell tolerance and the threshold frozen on validation at 0.39:

| | Precision | Recall | False-positive rate |
|---|---|---|---|
| Model | 90.8% [89.2, 92.2] | 45.9% [44.0, 48.0] | 0.27% |
| Line extrapolator (frozen on validation) | 60.3% | 55.7% | 2.2% |

No extrapolator setting reaches 0.90 precision on validation, so its recall at that precision counts as 0 and the recall gain is 45.9 points; at its own best-F1 setting the extrapolator still finds 9.8 points more walls, with far more false walls. **`gates.sim: passed`**; `gates.real` is `pending`, so predictions stay a display-only overlay and add no route cost.

**9B exploration policy** (v1.0.0, behavior cloning then 150 PPO iterations, about 50 min). On 120 paired held-out episodes (20 per category) against classic Explore, with the 9A model's predictions:

| Criterion | Classic | RL | Needed | Met |
|---|---|---|---|---|
| Wall coverage per minute | 0.081 | 0.125 (1.54×) | ≥ 1.15× | yes |
| Wall cells per contact | 2.01 | 2.03 (1.01×) | ≥ 1.10× | no |
| ATE (m) | 0.275 | 0.230 | ≤ 1.05× | yes |
| Final wall coverage | 0.655 | 0.702 | ≥ 0.95× | yes |
| Return home before the battery runs out | 63.3% | 43.3% | ≥ 95% | no |

**`gates.sim: failed`**, so the Classic / RL choice (Map options) stays hidden in this release. Nothing has run on the real robot.

## 5. CPU, optional Intel Arc, and performance

- CPU-only Linux training is the supported baseline. The models are deliberately small; no GPU is required. `tools/ml/requirements.txt` pins the CPU path (`torch`, `numpy`).
- Intel Arc acceleration is optional. Current Intel documentation says active development and official quarterly IPEX releases stopped after IPEX 2.8; Intel's transition notice planned to keep it open through March 2026 before end-of-life absent a strong reason to continue. Do not make `intel_extension_for_pytorch` a dependency or assume it is supported for a new project. See Intel's current notice and PyTorch XPU documentation in doc 16.
- If an Arc GPU is available and compatible, the optional path is native PyTorch `torch.xpu` with PyTorch's XPU wheel index, after installing the Intel GPU driver; for example:

  ```bash
  python -m pip install torch torchvision torchaudio \
    --index-url https://download.pytorch.org/whl/xpu
  ```

  Verify the actual environment with `torch.xpu.is_available()` and record PyTorch, driver, GPU, and wheel versions. This is an offline `tools/ml/` training setup only. CPU must remain able to run the same training and evaluation pipeline.
- Model weights stay Float32 in the exported artifact (both models together are about 230 KB of weights). Phone latency and peak memory are to measure before activation.

## 6. Risks and mitigations

| Risk | Symptom | Mitigation |
|---|---|---|
| Synthetic rooms do not transfer to the real home | High simulator score, poor real-session map completion | Randomize layouts and sensor errors; hold out room geometries; validate in manually surveyed real rooms; keep the soft cost off until `gates.real` passes |
| Invented walls from 9A | UI shows furniture/walls that are not present, or planner detours | Separate faint hatched layer, off by default; precision gate; predictions add cost only, never block A*, and add none until both gates pass |
| Baseline drift misaligns map and truth | Training targets describe a different room than the input | Drop snapshots with less than 60% of observed walls on a truth surface; one-cell scoring tolerance |
| Too few real sessions due to battery | No reliable evidence that an ML model beats the classical baseline | Short paired runs from home, report uncertainty, and keep Classic the default on inconclusive data |
| Training resource availability varies | GPU unavailable or PyTorch XPU setup fails | CPU-only path is mandatory; Intel Arc is optional and uses native PyTorch XPU, not IPEX |
| TS inference exceeds the latency/memory budget | Map UI or behavior loop stalls | Predictions never run under a driving finger; a timed blank forward pass at load refuses a model over 200 ms; a pass over 200 ms later turns them off; measure on the target phone |
| Model/schema mismatch or corrupt weights | Wrong channels, NaNs, or invalid actions | Versioned manifest, full weights hash, strict shape checks, untrained placeholders refused, `bundle.ts --check` in CI, classical fallback |
| RL reward exploits simulator quirks | High synthetic score but unsafe or ineffective behavior | Domain randomization, held-out scenarios, coverage non-inferiority in the gate, real paired tests, classical action executor and safety constraints |

## References

See doc 16 for papers and current framework/accelerator documentation. Phase 9 reads the Active SLAM literature as a planning reference; it does not change the project's mapping algorithm or safety layer.
