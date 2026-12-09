# 18 — ML for map completion and exploration

This document defines the design for Phase 9. It does not add app code, training code, or a runtime dependency. Phase 9 is optional and starts only after Phases 5 and 6 work. If Phase 5 exits to the raw-odometry baseline instead of adopting the particle filter, re-plan Phase 9 before starting it (doc 07 §12).

**Core rule:** every model stays disabled unless it beats its classical alternative on measured simulator results **and** real-session evaluation. A model never replaces the SLAM map or the classical safety mechanisms.

All model sizes, operation counts, training durations, and inference latencies below are design estimates or targets **to measure**, not verified performance or guarantees.

## 1. Runtime and training boundary

- `app/src/brain/ml/` contains only deterministic inference in pure TypeScript. It has no Python, PyTorch, TFLite, ONNX Runtime, native ML library, or external package dependency. It imports only `app/src/shared/`.
- Offline training tools live under `tools/ml/`, outside `app/`. Python and PyTorch are used only to train and export models. Dataset generation, simulator episodes, replay, model inference, and post-training metric evaluation use TypeScript/Node.
- No training, model conversion, Python runtime, or native ML runtime is included in the Android app.
- The existing classical `Explore`, `WallFollow`, A*, and return-home safety behavior remains available as the default and fallback (doc 08).
- ML inference produces a separate prediction layer or a high-level action. It never writes predictions into the confirmed SLAM map and never emits motor commands.

## 2. Model artifact format

Each exported model consists of a compact `manifest.json` and a binary `weights.bin` containing **Float32** tensors. The package-size budget is **about 500 KB per model**, an orientation to measure and justify, not a measured result.

The manifest includes at least:

```json
{
  "format": "bb8-ml-model",
  "formatVersion": 1,
  "modelId": "map-completer-unet",
  "modelVersion": "1.0.0",
  "architecture": "map-completer-unet-v1",
  "featureVersion": 1,
  "weights": {
    "file": "weights.bin",
    "byteOrder": "little-endian",
    "byteLength": 120000,
    "sha256": "..."
  },
  "tensors": [
    {
      "name": "encoder0.depthwise0.weight",
      "shape": [3, 3, 3, 16],
      "dtype": "float32",
      "offsetBytes": 0,
      "byteLength": 1728
    }
  ]
}
```

The values above illustrate the schema only; actual size and tensor metadata are generated from the trained model and must be measured. The manifest lists every tensor, its exact shape, contiguous byte offset, byte length, dtype, model/format version, and the SHA-256 hash of the complete weights file. Offsets may not overlap or extend beyond `byteLength`. The export tool rejects non-finite weights and unsupported architecture or schema versions.

The app verifies the hash and manifest once when loading a bundled or installed model, explicitly decodes the little-endian file into runtime `Float32Array` tensors, then passes a validated bundle to `brain/ml`. It rejects a missing file, hash mismatch, unknown feature version, incompatible tensor shape, or unsupported model version and leaves the classical mode active. Model availability/loading is an adapter concern; the inference package has no file-system or crypto dependency. Record model ID, version, feature version, and hash with evaluation/session metadata.

### 2.1 TypeScript forward contract

- Activations use contiguous `Float32Array` buffers in **NHWC** order, row-major, with channels last. Input and output shapes are fixed by the feature version.
- Exported convolution weights are little-endian Float32 in `[kernelY, kernelX, inputChannel, outputChannel]` order; depthwise kernels are `[kernelY, kernelX, channel, multiplier]`; dense weights are `[input, output]`; biases are `[output]`.
- Convolutions use explicit zero padding and strides listed by the model schema. Each multiply-accumulate visits kernel Y, kernel X, input channel, then output channel in ascending order. Intermediate layer outputs are written to Float32 buffers before the next operation. The TypeScript accumulator uses a fixed order; small numeric differences from PyTorch are expected and covered by the reference-vector tolerance in doc 12.
- Supported operations are limited to the layers specified here: depthwise and pointwise convolution, standard convolution for the policy encoder, bias addition, ReLU, 2 × 2 max pooling, nearest-neighbor upsampling by 2, channel/feature concatenation, dense layers, sigmoid, and argmax. No data-dependent graph, dynamic operator loading, batch normalization, dropout, or training operation runs in the app. Any normalization used in training must be folded into exported weights and biases.
- Model construction allocates and validates the fixed workspace once. `forward(model, input, workspace, output)` writes into caller-provided arrays and makes **no heap allocations per inference**. Crop buffers, output buffers, and all intermediate layer buffers are preallocated and reused.
- Identical model bytes and inputs must produce identical output in the same runtime. No clock, random number generator, async work, or mutable global state is used in the forward pass. `brain/ml` imports only `shared/`.
- The design target is a few milliseconds per inference on the eventual phone, **to measure** with the final build. Do not claim a latency until it is benchmarked on that device.

## 3. 9A — Supervised map completer

### Objective and interface

Predict likely walls and furniture the robot has not touched yet, from the sparse map made by collisions, wall segments, and free-space observations.

For the initial model, use an axis-aligned crop in the 5 cm map frame. The crop may be centered around the robot or cover a room-sized region; its origin and frame are part of `featureVersion`, not an unrecorded runtime choice. A 64 × 64 crop covers 3.2 × 3.2 m and is the initial example, not a verified room-size limit.

Input `X`: `Float32Array` with shape **[64, 64, 3]**, NHWC. The channels, in order, are:

1. `confirmedOccupancy`: confirmed occupancy probability; unknown cells use 0.5.
2. `visitedFree`: 1 for a cell confidently observed free, otherwise 0.
3. `observed`: 1 for a cell observed by SLAM, 0 for unknown or padding outside the map.

Output `Y`: **[64, 64, 1]**, a probability of occupancy per cell in the same grid frame. The predictor is evaluated and displayed on unknown cells; confirmed occupied/free cells remain authoritative.

### Model

Use a small U-Net with two depthwise-separable convolution blocks per encoder/decoder stage. The stride-2 downsample in encoder stages is a separable convolution; other 3 × 3 convolutions use stride 1 and padding 1, and the 1 × 1 head uses stride 1 without padding. A shape sketch is:

| Stage | Operation | Output shape (NHWC) |
|---|---|---|
| Input | 3 feature channels | `[64, 64, 3]` |
| Encoder 0 | two separable blocks, 16 channels | `[64, 64, 16]` |
| Encoder 1 | stride-2 downsample, then separable block, 32 channels | `[32, 32, 32]` |
| Encoder 2 | stride-2 downsample, then separable block, 48 channels | `[16, 16, 48]` |
| Bottleneck | stride-2 downsample, then separable block, 64 channels | `[8, 8, 64]` |
| Decoder 2 | nearest upsample, concatenate encoder 2, two separable blocks, 48 channels | `[16, 16, 48]` |
| Decoder 1 | nearest upsample, concatenate encoder 1, two separable blocks, 32 channels | `[32, 32, 32]` |
| Decoder 0 | nearest upsample, concatenate encoder 0, two separable blocks, 16 channels | `[64, 64, 16]` |
| Head | 1 × 1 convolution + sigmoid | `[64, 64, 1]` |

The channel widths and repeated blocks imply roughly tens of thousands of parameters, around 100–200 KB of Float32 weights, and on the order of 20 million multiply-accumulates per 64 × 64 forward pass; all are **design estimates to measure** after export. The exported model must fit the artifact budget or document an ADR before increasing it.

### Training data

Training data is **synthetic only**. Generate pairs from thousands of randomized rooms using `app/src/sim/` and the real project SLAM pipeline:

- Input: sparse/noisy SLAM map crop, with the three channels above.
- Target: ground-truth occupancy map crop from the simulator.
- Include straight walls, corners, table legs, sofas, boxes, and varied room proportions and layouts.
- Randomize robot starting pose at home, traversed paths, collision observations, odometry error, floor slip, and missed/false observations using simulator parameters.
- Compute supervised loss on cells that were unknown to the SLAM input; do not reward copying confirmed input cells as if they were predictions.
- Split train/validation/test by underlying room geometry and furniture layout, not by episode or random seed alone. No layout used to tune thresholds may appear in the final held-out test set.
- Keep the generated dataset and training outputs out of the app package. Real sessions may be used for evaluation only; do not train or fine-tune 9A on real rooms under this design.

The offline dataset pipeline belongs in `tools/ml/map-completion/`. The simulator and SLAM remain the TypeScript sources of observations and truth; Python/PyTorch train the model offline.

### Runtime use and safety

- Store predictions in a separate `brain/map/predicted/` layer with model version and chunk revisions. Never mutate, merge into, or persist as confirmed occupancy in the SLAM grid.
- Render predictions differently from confirmed cells (for example, translucent/dashed walls versus solid confirmed walls).
- **Predictions never block A*.** For unknown cells that are otherwise traversable, a predicted probability may add a finite, nonnegative soft traversal cost, such as `cost += λ · p_pred`. A prediction cannot set a cell to blocked, remove a route, or override a known-free cell. The confirmed map and existing collision safety remain authoritative.
- Validate that every inference output is finite and within [0, 1]. If loading, validation, inference, output, or memory checks fail, clear/disable the predicted layer and continue with the classical map and planner.

### Evaluation and activation gate

Compare against both no prediction and a classical straight wall-segment extrapolator on held-out simulated rooms. Choose any probability threshold on the validation set and freeze it before the held-out test. Define false-positive rate as false occupied predictions divided by all true-free unknown cells.

Proposed Phase 9A activation gate, to be reviewed after measurement:

- On at least 100 held-out room layouts across the documented room/furniture categories, predicted occupied cells in unknown regions achieve precision ≥ 0.90, false-positive rate ≤ 0.05, and recall at that precision is at least 10 percentage points above the classical extrapolator.
- In at least 3 manually surveyed real rooms with at least 2 recorded sessions per room, evaluate predictions against a hand-measured wall/furniture reference. Precision must remain ≥ 0.90, false-positive rate ≤ 0.05, and recall must exceed the classical alternative; otherwise keep the model disabled. Real sessions are evaluation-only.
- Report precision, recall, false-positive invented-wall rate, per-category results, and confidence intervals. A model that misses either the simulator or real-room gate is not enabled.

These numeric gates are design criteria, not measured results. If real-room transfer is not adequate, keep predictions as a research overlay or re-plan; never relax the confirmed-map and A* safety rules.

## 4. 9B — RL exploration (Active SLAM)

### Objective and prerequisites

Choose high-level exploration actions to build a complete map with fewer collisions and less battery while keeping pose error low. The policy decides at about 1–2 Hz or after a collision; timing is **to measure**.

9B requires Phases 5 and 6 to be working and 9A to have passed its activation gate. If 9A is unavailable or disabled, the policy's predicted-occupancy feature is not substituted with a fabricated value; keep `Explore` classic active and re-plan 9B.

### Observation

Use a robot-centered, robot-heading-aligned 15 × 15 crop. It is rotated into the robot frame before inference. The image is `Float32Array` NHWC **[15, 15, 3]** with channels:

1. confirmed occupancy probability;
2. 9A predicted occupancy probability (zeroed/invalid only when a prediction is unavailable, which disables RL activation);
3. frontier mask.

Append exactly 10 normalized scalar values in a versioned order:

1. `spread` of position, clipped and normalized;
2. time since last collision with a known obstacle, clipped and normalized;
3. distance to home, normalized;
4. signed relative bearing to home, in [−1, 1] where 1 is π radians;
5. signed direction of the last collision in the robot frame, normalized to [−1, 1];
6. distance to nearest frontier, normalized;
7. signed relative bearing to nearest frontier, normalized;
8. distance to largest frontier, normalized;
9. signed relative bearing to largest frontier, normalized;
10. remaining battery fraction.

Thus the flattened input has 15 × 15 × 3 + 10 = **685 Float32 values**. Normalization constants and clipping bounds are part of `featureVersion` and stored with each training run.

### Model and action space

A small convolution + MLP outputs seven action logits. One design sketch is 3 × 3 convolution (3→8), ReLU, 2 × 2 max-pooling (15→7), concatenate the 10 scalars to the 7 × 7 × 8 feature vector, dense 402→64 with ReLU, then dense 64→7. This is approximately 27,000 parameters, about 110 KB of Float32 weights, and about 0.08 million multiply-accumulates per forward pass, all **estimates to measure**.

Actions are discrete high-level intents, **not motor commands**:

1. `GoToNearestFrontier`
2. `GoToLargestFrontier`
3. `ConfirmPredictedWall`
4. `WallFollowLeft`
5. `WallFollowRight`
6. `RelocalizeAtKnownObstacle`
7. `ReturnHome`

The action dispatches to existing `GoTo`, `WallFollow`, `Relocalize`, or `ReturnHome` behavior implementations. `ConfirmPredictedWall` routes to a safe approach point and uses the existing low-speed classical behavior; it does not command a direct collision. All controller and behavior protections remain active: speed limit, immediate Stop, battery cutoffs, stuck handling, and `roll` keepalive. **Do not assume a firmware motion timeout exists**; D6 remains unverified in doc 04. On unavailable/invalid model, safety event, low/critical battery, or inference error, fall back to the existing classical behavior or Stop as specified by doc 08.

During training, sample actions from logits with a seeded categorical RNG. In app operation, select deterministic argmax (stable first-index tie break); the forward pass and policy decision are deterministic.

### Reward

Rewards use simulator ground truth during training only; neither the app nor its policy receives ground-truth information.

- Positive reward for discovering or confirming true wall/obstacle cells.
- Positive reward for newly observed free space.
- Negative reward proportional to true SLAM position error.
- Negative reward for strong collisions with already known obstacles.
- Negative reward for being stuck or stationary while exploration is expected.
- Bonus for returning home with low pose error before battery exhaustion.

Reward coefficients, clipping, termination conditions, and `rewardVersion` are explicit training configuration. Tune them on training/validation layouts only and record them; do not select them on the final test set.

### Offline PPO and Node ↔ Python rollout protocol

Training lives in `tools/ml/rl/` and uses PPO in PyTorch. Node workers run **complete simulator episodes** using `app/src/sim/`, the training SLAM configuration (N ≈ 30–40 particles), and the frozen exported policy snapshot through the same pure-TypeScript `brain/ml` inference used by the app. Python does not call Node at each time step: a worker returns one complete episode buffer after termination/truncation.

For protocol version 1, each rollout job has a JSON header with:

- `format: "bb8-rl-rollout"`, `schemaVersion: 1`;
- `featureVersion`, `actionSetVersion`, `rewardVersion`;
- `policyVersion` and SHA-256 of the frozen actor weights;
- `baseSeed`, worker index, scenario ID, and episode count.

Each completed episode returns one header plus one packed binary payload. The episode header contains `episodeId`, the actual `episodeSeed`, `scenarioId`, `policyVersion`/hash, schema and feature/action/reward versions, `stepCount: T`, little-endian marker, and an array descriptor for every payload region (`name`, `dtype`, `shape`, `offsetBytes`, `byteLength`). Payload arrays are concatenated without padding in this order:

| Array | Type and shape | Meaning |
|---|---|---|
| `observations` | little-endian Float32 `[T + 1, 685]` | State before each action and final next state |
| `actions` | Uint8 `[T]` | Chosen action index |
| `rewards` | little-endian Float32 `[T]` | Per-transition reward |
| `oldLogProb` | little-endian Float32 `[T]` | Log probability under the frozen behavior policy |
| `terminated` | Uint8 `[T]` | 1 for terminal state, 0 otherwise; episode truncation is marked separately in the header |

The Node worker derives each episode seed deterministically from `(baseSeed, policyVersion, workerIndex, episodeOrdinal)` and records the resulting 32-bit seed; no clock or unseeded randomness is used. Python rejects incompatible schema/feature/action versions or a policy hash mismatch. It computes value estimates/advantages and PPO updates from the returned batch, then starts the next rollout with a new immutable `policyVersion`. Store scenario, SLAM parameters, reward configuration, software revision, and artifact hashes alongside the run for reproducibility.

### Domain randomization

Randomize each training episode, with the draw and seed recorded:

- room shape and dimensions, furniture layouts, sizes, and types;
- systematic floor slip and locator scale error;
- yaw drift;
- collision bounce magnitude;
- soft/missed collisions;
- false head collisions (doc 03);
- battery runtime.

Keep separate fixed validation and test scenario suites. Domain randomization is not proof that the simulator matches a real home; transfer is checked with real sessions.

### Evaluation and activation gate

Evaluate the exported policy with the **full SLAM (N = 150)** using `npm run check:sim`, compared against classic `Explore`, using the same room/seed set:

- At least 100 held-out randomized episodes across at least 5 room/furniture categories.
- Wall coverage per simulated minute improves by at least 15% over classic `Explore`.
- True wall coverage per collision improves by at least 10%.
- ATE is non-inferior: no more than 5% worse than classic `Explore`.
- Return-home success before battery exhaustion is at least 95%; no speed, Stop, battery, or collision-safety invariant is bypassed.

Then alternate classic/RL runs from home on the real robot with the same fully charged starting condition, room, speed limits, and session procedure. Use at least 3 paired comparisons if battery runtime permits, and report per-run and median wall coverage per minute/collision plus return-home/localization error against surveyed landmarks. Do not enable RL unless the paired real-session results also beat classic `Explore` on the predeclared primary coverage metric, do not worsen the secondary metric or return-home error, and have no safety failure. With too few or inconclusive pairs, leave RL disabled and collect more evidence.

Thresholds are proposed design gates, not empirical results. Save the policy/model hashes and evaluation summary with every comparison. The app's Map screen exposes a **Classic / RL** switch only when a validated model is installed; classic remains the default and immediate fallback.

## 5. CPU, optional Intel Arc, and performance

- CPU-only Linux training is the supported baseline. The models are deliberately small; training duration in hours is an estimate **to measure**, not a promise. No GPU is required.
- Intel Arc acceleration is optional. Current Intel documentation says active development and official quarterly IPEX releases stopped after IPEX 2.8; Intel's transition notice planned to keep it open through March 2026 before end-of-life absent a strong reason to continue. Do not make `intel_extension_for_pytorch` a dependency or assume it is supported for a new project. See Intel's current notice and PyTorch XPU documentation in doc 16.
- If an Arc GPU is available and compatible, the optional path is native PyTorch `torch.xpu` with PyTorch's XPU wheel index, after installing the Intel GPU driver; for example:

  ```bash
  python -m pip install torch torchvision torchaudio \
    --index-url https://download.pytorch.org/whl/xpu
  ```

  Verify the actual environment with `torch.xpu.is_available()` and record PyTorch, driver, GPU, and wheel versions. This is an offline `tools/ml/` training setup only. CPU must remain able to run the same training and evaluation pipeline.
- Model weights stay Float32 in the exported app artifact. The operation count, artifact bytes, peak workspace, training hours, and phone latency are all to measure before activation.

## 6. Risks and mitigations

| Risk | Symptom | Mitigation |
|---|---|---|
| Synthetic rooms do not transfer to the real home | High simulator score, poor real-session map completion | Randomize layouts and sensor errors; hold out room geometries; validate in manually surveyed real rooms; leave model disabled if it fails |
| Invented walls from 9A | UI shows furniture/walls that are not present or planner detours | Keep predictions as a separate faint layer; precision gate; predictions add cost only and never block A* |
| Too few real sessions due to battery | No reliable evidence that an ML model beats the classical baseline | Short paired runs from home, report uncertainty, repair/replace battery separately, and do not enable on inconclusive data |
| Training resource availability varies | GPU unavailable or PyTorch XPU setup fails | CPU-only path is mandatory; Intel Arc is optional and uses native PyTorch XPU, not IPEX |
| TS inference exceeds the latency/memory budget | Map UI or behavior loop stalls | Benchmark on the target phone; reduce crop/model width or run cadence; disable model if it affects safety or control |
| Model/schema mismatch or corrupt weights | Wrong channels, NaNs, or invalid actions | Versioned manifest, full weights hash, strict shape checks, one-time validation, classical fallback |
| RL reward exploits simulator quirks | High synthetic score but unsafe or ineffective behavior | Domain randomization, held-out scenarios, N = 150 evaluation, real paired tests, classical action executor and safety constraints |

## References

See doc 16 for papers and current framework/accelerator documentation. Phase 9 reads the Active SLAM literature as a planning reference; it does not change the project's existing SLAM algorithm or safety layer.
