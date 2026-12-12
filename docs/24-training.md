# 24 — Phase 10 ML training, export, and pure-TypeScript inference

This document specifies the Phase 10 offline PyTorch training pipeline, artifact export/verification
tooling, and pure-TypeScript runtime inference for:

1. **Phase 10 recurrent exploration policy** (`phase10-policy-gru-v1`): a GRU candidate-scoring
   policy selecting among 12 concrete macro-action candidates, trained via behavior cloning (BC)
   from a privileged teacher followed by recurrent PPO with an asymmetric privileged critic and a
   10-stage curriculum.
2. **Map Completer v2** (`map-completer-v2`): a multitask U-Net trained from existing v1 map
   completion shards (`bb8-ml-mapcomp-dataset` v1) with sparse-contact augmentation and an optional connected-room sampling profile, predicting
   wall probability, wall tangent orientation, corners, openings, isolated obstacles, and
   calibrated uncertainty.

> **Phase 12A/12B (ADR-040):** the spatial policy v2 contract, its inference, DAgger and PPO
> diagnostics are in §8. They are tooling only; no v2 or DAgger model has been trained.

> **Status:** [Offline training and results](26-phase10-training-record.md). Research weights were
> trained and checked for parity, but are not bundled for use. No Phase 10 hardware or Android
> inference run has been measured. Shipped Phase 9 models and artifacts remain unchanged.

## Next run on Linux (trainer v3)

Use a new name. This recipe trains both models from scratch in an ignored directory under
`tools/ml/runs/phase10/<name>/`. The previous research pair is read only for paired evaluation.
Use an existing compatible Python environment or create one outside the checkout.

```bash
bun install --cwd app --frozen-lockfile
python3 -m venv "$HOME/.venvs/bb8-phase10"
export PYTHON="$HOME/.venvs/bb8-phase10/bin/python"
"$PYTHON" -m pip install --extra-index-url https://download.pytorch.org/whl/cpu -r tools/ml/requirements.txt
export WORKERS=4 THREADS=2
bash tools/ml/phase10/retrain.sh train rooms-v3
# Only after an interruption, with the same environment and run name
# bash tools/ml/phase10/retrain.sh resume rooms-v3
# Once validation is reviewed and the candidate is frozen
bash tools/ml/phase10/retrain.sh test rooms-v3
```

The recipe generates 480 training and 104 validation layouts with simulator-labelled doors,
checks the rollout and crop invariants, trains Map v2 for 32 epochs, and freezes its hash for
160 teacher episodes followed by up to 200 PPO iterations. Each validation check covers all
ten stages. Ten consecutive checks without improvement or advancement end the run. The final
validation report includes map and memory ablations. Test verifies both manifests, both weights
and the validation threshold report against the frozen hashes, then evaluates 120 fresh geometry
layouts and 24 fresh seeds per stage. Use the same split and seed for every comparator. Review
`test-vs-previous.json` and `test-vs-heuristic.json`, especially `pairedThreeRoom`, plus
`geometry-test.json` and `geometry-heads-test.json`. A fallback F1 threshold when validation
constraints fail does not qualify the wall model. Leave both activation gates pending.
The per-tool examples in §6 also support legacy datasets. Doc 26 describes the older run.

## 1. Layer boundaries and safety invariants

- **App runtime (`app/src/shared/phase10.ts`, `app/src/brain/ml/phase10*.ts`):**
  - Pure deterministic TypeScript only; imports only `app/src/shared/` (`phase10.ts`, `result.ts`,
    `sha256.ts`) and `./ops.ts`. No Python, PyTorch, ONNX, TFLite, or external dependencies.
  - All workspace buffers are allocated once at model construction (`createPhase10Policy`,
    `createPhase10MapCompleter`). Tensor workspaces are reused at each step.
  - **Fail closed:** schema/version mismatch, tensor shape mismatch, corrupted weights (SHA-256),
    non-finite weights/inputs/outputs, empty candidate mask, `untrained: true`, or unpassed
    simulator/real gates (`pending`/`failed`/missing when required) refuse activation or return
    `-1` / `err(...)` without mutating session hidden state.
  - Predictions never modify the confirmed `ChunkedGrid` or block A*; the policy selects high-level
    macro-action candidates only and never issues motor commands (doc 18 §1).
- **Offline training (`tools/ml/phase10/`):**
  - Runs on CPU-only Linux using the pinned `torch` + `numpy` environment in
    `tools/ml/requirements.txt` (doc 19 §2). No extra Python packages (such as `scipy` or `cv2`)
    are required.
  - Simulator execution stays exclusively in TypeScript/Bun (`tools/ml/phase10/bridge.ts`,
    `scenarios.ts`, `mission.ts`); Python contains no duplicate simulator.

## 2. Shared contract (`app/src/shared/phase10.ts`)

### 2.1 Action taxonomy and feature layout (`featureVersion: 1`, `actionSetVersion: 1`)

Ordered action categories (`PHASE10_ACTIONS`, candidate one-hot indices `0..9`):

| Index | Action |
|---|---|
| 0 | `TracePerimeter` |
| 1 | `InvestigateOpening` |
| 2 | `ConfirmCorner` |
| 3 | `BridgeWallGap` |
| 4 | `ExploreInterior` |
| 5 | `InspectObstacle` |
| 6 | `CloseLoop` |
| 7 | `RecoverLocalization` |
| 8 | `ReturnToZone` |
| 9 | `ReturnHome` |

Normalized policy input vector `features` has length `16 + 12 × 24 = 304` (`Float32Array`),
paired with `mask` of length `12` (`Uint8Array`, `1` = legal candidate, `0` = invalid):

- **Global features `[0..16)`:**
  `elapsed`, `distance`, `homeDistance`, `homeSin`, `homeCos`, `returnETA`, `reserve`,
  `confidence`, `referenceAge`, `contactConsistency`, `loopRate`, `coverageProgress`,
  `pendingZones`, `collisionAge`, `turnDrift`, `batteryState`.
- **Per-candidate slice `i ∈ [0, 11]` at `[16 + 24·i .. 16 + 24·(i+1))` (length 24):**
  - `[0..10)`: one-hot vector over `PHASE10_ACTIONS`.
  - `[10..24)`: `distance`, `sinBearing`, `cosBearing`, `expectedArea`, `infoGain`, `uncertainty`,
    `travelTime`, `expectedContacts`, `homeCost`, `attempts`, `visits`, `confidence`, `novelty`,
    `heuristicScore`.
- **Decision callback signature:**
  `export type Phase10Decide = (features: Float32Array, mask: Uint8Array) => number;`
  Returns a legal candidate slot index in `[0, 11]`, or `-1` when failing closed.

### 2.2 Python ↔ Bun bridge JSON-lines protocol

Python (`tools/ml/phase10/bridge_client.py`) launches `bun tools/ml/phase10/bridge.ts` from the
repository root as a pool of long-lived worker processes speaking newline-delimited JSON on
stdin/stdout:

- **Reset (Python → Bun):**
  `{"cmd":"reset","seed":0..999999,"stage":1..10,"split":"train"|"val"|"test","teacher"?:true}`
  Passing `"teacher": true` enables counterfactual lookahead teacher labels during BC.
- **Step (Python → Bun):**
  `{"cmd":"step","action":0..11}` (must satisfy `mask[action] === 1`).
- **Frame (Bun → Python):**
  `{"features":number[304],"mask":number[12],"privileged":number[8],"teacher":number,"reward":number,"dt":number,"done":boolean,"success":boolean,"metrics":object}`
  where `dt` is elapsed macro-action duration in seconds (`>= 0`).
- **Transition alignment:** `reset` returns `frame_0` (first decision state, or an immediate
  terminal frame with `done: true` if no decision occurs). Sending `step(action_t)` produces
  `frame_{t+1}` carrying the transition `reward`, duration `dt` (s), and `done` flag for taking
  `action_t` at `frame_t`.

## 3. Phase 10 Policy (`phase10-policy-gru-v1`)

### 3.1 Architecture and parameter budget

Mirrored between `tools/ml/phase10/models.py` (`Phase10PolicyGRU`) and
`app/src/brain/ml/phase10Policy.ts`:

| Stage | Operation | Shape / Parameters |
|---|---|---|
| Candidate encoder | Shared `Linear(24 → 32) + ReLU` on valid slots (`mask == 1`, zeroed otherwise) | 800 |
| Set pooling | Masked mean `[32]` and masked max `[32]` over valid candidate embeddings | 0 |
| Context encoder | Concat `[globals(16), cand_mean(32), cand_max(32)]` → `Linear(80 → 64) + ReLU` | 5,184 |
| Recurrent state | `GRUCell(64 → 64)` using exact PyTorch `r, z, n` gate equations | 24,960 |
| Candidate scorer | Shared `Linear(32 + 64 → 32) + ReLU → Linear(32 → 1)` per valid slot; masked slots set to `-1e9` | 3,137 |

- **Total exported actor size:** **34,081 Float32 parameters** (**136,324 bytes**, ~133 KB).
- **Preallocated TS workspace:** **4,948 bytes** reported by the TypeScript verifier.
- **Session state:** `policy.reset()` zeroes the 64-element hidden state at session/episode start
  or map reset/re-anchor. On any invalid input (`NaN`, empty mask, non-finite output), `step()`
  and `decide()` fail closed **before** committing the next hidden state.

### 3.2 Privileged asymmetric critic (training-only)

`Phase10AsymmetricCritic` in `tools/ml/phase10/models.py` mirrors the actor's candidate encoder
and GRU (`hidden = 64`), concatenating the 8 privileged simulator features (`privileged[8]`) into
the context projection (`88 → 64`) and ending in `64 → 64 → 1`. It has separate weights from the
actor and is **never exported** to `weights.bin`.

### 3.3 Behavior cloning + Recurrent PPO + 10-stage curriculum

Implemented in `tools/ml/phase10/train_policy.py` and `tools/ml/phase10/curriculum.py`:

1. **Behavior cloning warm start (`--bc-episodes > 0`):**
   Rolls out teacher trajectories across `1..--bc-max-stage` (`teacher=True` by default, or fast
   heuristic with `--no-bc-lookahead`). Fits the recurrent actor via full-episode masked
   cross-entropy from zero hidden state and pretrains the asymmetric critic on time-discounted
   Monte Carlo returns. Saves `bc.pt` (also used as an optional KL anchor via `--bc-kl-coef`).
2. **Time-based discounting and GAE:**
   For variable-duration macro-actions (`dt_t` in seconds) with time constant `τ` (`--discount-tau`,
   default `150.0 s`):
   - Per-step discount: `γ_t = exp(-max(dt_t, 0) / τ)`.
   - TD residual and GAE per episode independently (zero cross-episode leakage):
     `δ_t = r_t + γ_t (1 - d_t) V(s_{t+1}) - V(s_t)`,
     `A_t = δ_t + γ_t λ (1 - d_t) A_{t+1}`, `R_t = A_t + V(s_t)`.
3. **Trajectory-boundary-safe BPTT chunks:**
   Each episode is sliced into non-overlapping sequence chunks of length `--seq-len` (default 32)
   that never cross episode boundaries, paired with the exact actor/critic hidden states at chunk
   start and a `step_mask` that freezes hidden state and zeros loss on padded tail steps.
   PPO uses clipped surrogate loss, masked entropy over valid slots only, target-KL early stop
   (`--target-kl`), and separate gradient-norm clipping.
4. **Ten-stage curriculum (`curriculum.py`):**
   - About one third of each batch rotates through enabled stages 7–10. Up to one sixth
     previews later single-room stages through stage 6. The remainder mixes current, earlier
     (25%) and hard training seeds (15%) with at least one current episode. Both cursors,
     seed counters and the replay pool survive resume.
   - On alternate rotations through stages 8–10 the teacher drives until entry into room two
     or eight decisions. PPO starts from the resulting map, trail and detached recurrent state.
     Forced choices still carry reward through GAE and train the critic. Actor losses, advantage
     statistics and action histograms only count decisions with alternatives after guidance.
   - Validation runs without guidance. Selection uses coverage, precision, true return after
     departure, mission success and completion with return in stages 8–10, with deductions for
     false arrivals, contacts and stalls. The coefficients in `train_policy.py` are experimental.
   - Stage advancement (`stage → stage + 1`) requires meeting explicit per-stage held-out
     validation thresholds (`min_iters`, `min_success_rate`, `min_coverage`, and
     `min_actual_home_rate` on stages 9–10).
   - Held-out `split='val'` episodes run in deterministic masked-argmax mode with reset hidden
     state per episode to select `best.pt` and gate advancement.

## 4. Map Completer v2 (`map-completer-v2`)

### 4.1 Multitask outputs and v1 dataset processing

`tools/ml/phase10/map_v2_data.py` reads existing v1 shards (`bb8-ml-mapcomp-dataset` v1,
`tools/ml/data/map-completion/<split>/shard-*.{json,bin}`) via memory maps and derives geometric
targets directly from each `[64, 64]` truth solid grid:

| Channel | Name | Activation | Ground-truth derivation / supervision |
|---|---|---|---|
| 0 | `wallProb` | `sigmoid` | Truth solid cell (`targets`), masked BCE on scored unobserved cells |
| 1 | `wallCos2` | `tanh` | `cos(2θ)` of wall tangent from 3×3 Sobel gradient on truth wall surfaces |
| 2 | `wallSin2` | `tanh` | `sin(2θ)` of wall tangent (undirected mod 180°, smooth across 0/π) |
| 3 | `cornerProb` | `sigmoid` | Wall-surface cells with strong 3×3 structure-tensor corner eigenvalues |
| 4 | `openingProb` | `sigmoid` | Simulator door cells on connected-v2, geometric gap proxy on older shards |
| 5 | `isolatedObstacleProb` | `sigmoid` | Interior 8-connected solid components not touching crop border (area ≤ 196 cells) |
| 6 | `uncertainty` | `sigmoid` | Predicts stop-gradient wall error `|sigmoid(wall_logit) - wall_target|` |

- **Rare targets.** The connected-v2 profile stores row-major free cells within each labelled
  passage and one approach cell on each side. Other layouts carry explicit empty lists so that
  gaps between furniture are negatives. These labels are never inputs. Corners, passages and
  isolated obstacles use masked focal BCE plus soft Dice on positive batches. Report positive
  support and binned average precision alongside fixed-threshold F1. Resume rejects earlier
  loss versions and mixed passage schemas.
- **Exact dihedral augmentation:** flips (`x → -x`) negate `wallSin2`; odd 90° rotations negate
  both `(wallCos2, wallSin2)`.
- **Sparse contact augmentation (`--sparse-aug-prob`, default `0.5`):** randomly applies spatial
  contact thinning (stride `3..9` cells, simulating 15–45 cm sparse probes) and/or contiguous
  rectangular wall-segment dropout (`6..18` cells), resets dropped contacts to unobserved in the
  input, and adds dropped truth wall-surface cells into the training loss mask.
- **Model size (`MapCompleterV2`):** same separable U-Net encoder/decoder backbone as v1 plus a
  `SepConv(16 → 16)` refinement block and `1×1` 7-channel head: **32,149 Float32 parameters**
  (**128,596 bytes**, ~125 KB; workspace **1.7 MiB**). Combined weight budget for Policy + Map v2
  is **~259 KB** (well under the 500 KB budget).
- **Calibration and evaluation metrics (`train_map_v2.py`):**
  Every epoch evaluates both **dense** and **sparse-thinned** validation splits, reporting:
  - Wall ECE (15 bins), Brier score, NLL, and post-hoc **wall temperature scaling**
    (`metadata.calibration.wallTemperature`) fitted to minimize validation NLL;
  - Wall precision / recall / FPR at `0.5` under both exact-cell and **1-cell Chebyshev tolerance**
    (matching ADR-028), plus best recall at precision ≥ 0.90;
  - Orientation mean angular error (degrees, mod 180°);
  - Corner, opening, and isolated-obstacle precision / recall / F1;
  - Uncertainty error-detection AUROC.

## 5. TypeScript inference and evaluation APIs

Import from `app/src/brain/ml/phase10Index.ts` and `app/src/shared/phase10.ts`:

```ts
import { PHASE10_ACTIONS, type Phase10Decide } from 'app/src/shared/phase10';
import {
  loadPhase10Policy,
  loadPhase10MapCompleter,
  extractMapV2Channel,
} from 'app/src/brain/ml/phase10Index';

// Offline evaluation (e.g. tools/ml/phase10/evaluate.ts) before sim gate passes:
const policyRes = loadPhase10Policy(manifestJson, weightsBytes);
if (!policyRes.ok) throw new Error(policyRes.error);
const policy = policyRes.value;
policy.reset(); // call at the start of every episode / session
const decide: Phase10Decide = policy.decide; // returns 0..11 or -1 fail-closed

// Production app loading (fail closed unless both gates passed):
const gatedRes = loadPhase10Policy(manifestJson, weightsBytes, {
  requireSimGate: true,
  requireRealGate: true,
});

// Map Completer v2 (NHWC [64,64,3] -> NHWC [64,64,7]):
const mapRes = loadPhase10MapCompleter(mapManifest, mapWeights, { requireSimGate: true, requireRealGate: true });
```

## 6. Exact runnable commands (CPU PyTorch + Bun)

All commands are run from the **repository root**. First create the offline Python venv once
(doc 19 §2):

```bash
python3 -m venv .venv-ml
.venv-ml/bin/python -m pip install -r tools/ml/requirements.txt
```

### 6.1 Phase 10 policy training, export, and verification

For joint use, first train and verify the map in §6.2. Set
`export BB8_PHASE10_MAP="$PWD/tools/ml/artifacts/map-completer-v2"` before starting or resuming
the policy. Without the variable the GRU uses only geometric features from the deterministic planner.
The trainer records the map hash, reward v3, bridge v1 and feature/action versions in its checkpoints.
The simulator and phone use the same `GeometryHints` adapter. The policy must match the map hash.
See [doc 25](25-mission-evaluation.md) for paired evaluation. Run `bun tools/ml/bundle.ts` after
changing canonical artifacts. Phone loading additionally requires corrected localization on the baseline
mapper and both gate statuses set to passed, with supporting evidence.

```bash
# Train BC warm start + Recurrent PPO with 10-stage curriculum (writes tools/ml/runs/phase10/policy/p10-v1/):
.venv-ml/bin/python tools/ml/phase10/train_policy.py \
  --run-name p10-v1 \
  --bc-episodes 60 --bc-epochs 12 --bc-lr 1e-3 \
  --iterations 200 --episodes-per-iter 24 \
  --discount-tau 150.0 --gae-lambda 0.95 --seq-len 32 \
  --workers 4 --threads 2 --seed 1 \
  --export-dir tools/ml/artifacts/phase10-policy \
  --model-version 2.0.0

# Resume an interrupted run:
.venv-ml/bin/python tools/ml/phase10/train_policy.py --run-name p10-v1 --resume

# Re-export a versioned artifact from any saved checkpoint (also generates reference.json):
.venv-ml/bin/python tools/ml/phase10/export.py export-policy \
  --checkpoint tools/ml/runs/phase10/policy/p10-v1/best.pt \
  --out tools/ml/artifacts/phase10-policy \
  --model-version 2.0.0

# Verify PyTorch schema/hash + pure-TypeScript forward parity (tolerance <= 1e-4) + determinism:
.venv-ml/bin/python tools/ml/phase10/export.py verify tools/ml/artifacts/phase10-policy
bun tools/ml/phase10/check_artifacts.ts tools/ml/artifacts/phase10-policy
```

### 6.2 Map Completer v2 dataset check, training, export, and verification

```bash
# Optional: generate v1 dataset shards if not already present (doc 19 §3):
bun tools/ml/map-completion/generate.ts --split val   --layouts 0:400  --out tools/ml/data/map-completion --workers 4
bun tools/ml/map-completion/generate.ts --split test  --layouts 0:400  --out tools/ml/data/map-completion --workers 4
bun tools/ml/map-completion/generate.ts --split train --layouts 0:2000 --out tools/ml/data/map-completion --workers 4

# For Phase 10, add a share of two- and three-zone layouts, without changing the Phase 9 profile.
# Use a new output directory; --resume checks the sampler profile and layout boundaries.
bun tools/ml/map-completion/generate.ts --split train --layouts 0:120 \
  --profile phase10-connected-v1 --out tools/ml/data/phase10-connected --workers 4 --resume

# Inspect derived multitask label rates on a split (read-only):
.venv-ml/bin/python tools/ml/phase10/map_v2_data.py \
  --data-dir tools/ml/data/map-completion --split val --inspect 64

# Train Map Completer v2 on CPU (writes tools/ml/runs/phase10/map-v2/v2-base/):
.venv-ml/bin/python tools/ml/phase10/train_map_v2.py \
  --run-name v2-base \
  --data-dir tools/ml/data/map-completion \
  --epochs 25 --batch-size 64 --sparse-aug-prob 0.5 \
  --threads 4 --seed 0 \
  --export-dir tools/ml/artifacts/map-completer-v2 \
  --model-version 2.0.0

# Resume an interrupted run:
.venv-ml/bin/python tools/ml/phase10/train_map_v2.py --run-name v2-base --epochs 25 --resume

# Re-export from any checkpoint and verify PyTorch <-> TypeScript parity:
.venv-ml/bin/python tools/ml/phase10/export.py export-map-v2 \
  --checkpoint tools/ml/runs/phase10/map-v2/v2-base/best.pt \
  --out tools/ml/artifacts/map-completer-v2 \
  --model-version 2.0.0
.venv-ml/bin/python tools/ml/phase10/export.py verify tools/ml/artifacts/map-completer-v2
bun tools/ml/phase10/check_artifacts.ts tools/ml/artifacts/map-completer-v2
```

### 6.3 Critical repository checks

```bash
bun test app/src/brain/ml/phase10.test.ts
bun run lint
bun run check:ml-bundle
```

### 6.3 Frozen map evaluation

Use the validation split while developing. For a frozen map, score dense and sparse test crops without
refitting calibration or changing model gates:

```sh
.venv-ml/bin/python tools/ml/phase10/train_map_v2.py --evaluate tools/ml/artifacts/map-completer-v2 --val-split test
```

When resuming policy training, keep all training flags and the exact map directory from the original
command and add `--resume`. Policy trainer contract v2 gives the frozen BC regularizer its own
recurrent history rather than reusing the PPO actor's history. The trainers replace completed
checkpoints atomically. Use `--val-patience` to stop after repeated validation checks
without either a new best checkpoint or a curriculum advance; this does not relax any gate. Logs report PPO advantages, value explained variance, and the number of
decisions where each action type was legal as well as the selection counts.

To test transfer, add `--init-v1 tools/ml/artifacts/map-completer` to a fresh map run.
The shared backbone and wall head are copied from the verified Phase 9 artifact, and the new
refinement layer starts as an identity. The six remaining output channels still learn from scratch.
The checkpoint and manifest record the source hash; resuming requires the identical source.

Compare frozen Map v2, Phase 9 and the line extrapolator on identical dense held-out shards with
`bun tools/ml/map-completion/evaluate.ts --split test --data DATA --phase10-map MODEL --out REPORT`
and repeat without `--phase10-map` for Phase 9. You can first run Map v2 with
`--split val --select-threshold` and pass the chosen threshold explicitly on test. This leaves the
Phase 9 extrapolator configuration untouched. Map v2 compares its frozen threshold and calibration
against the same extrapolator; this does not grant a gate or activate either model.

## 7. Limitations and open items

- **Release boundaries:** Both models have offline results, but the wall-only map gate is not a
  complete multitask or joint-robot qualification. Both models fail closed without real gates.
  The history and failed cases are in [doc 26](26-phase10-training-record.md).
- **Checks without optimization:** temporary randomly initialized CPU models were exported outside the
  repository and checked against PyTorch reference vectors. Maximum reported relative errors were
  below 1e-7 for both models. This verifies inference parity only.
- **Synthetic label approximations for Map v2:** Corner, opening, and isolated-obstacle targets
  are derived geometrically from the 64×64 truth solid raster in v1 shards (so isolated obstacles
  larger than 196 cells or touching the crop edge are treated as room walls, and doorways wider
  than 0.95 m are not tagged as narrow openings).
- **Bundling:** the optional Phase 10 exports are undefined in the current build. Phase 9 bytes
  and gates remain unchanged.
- **Hardware unverified:** Inference latency on the target Android phone, real-room Map v2
  calibration, and real-BB-8 policy transfer remain unmeasured.

## 8. Phase 12A/12B: spatial policy v2, DAgger and PPO diagnostics (ADR-040)

Nothing in this section is trained, bundled or loaded by the app. Rule 9 holds: inference is
pure TypeScript in `brain/ml/`, training stays in `tools/ml/phase10/`.

### 8.1 Spatial policy v2 contract (`featureVersion: 2`, `actionSetVersion: 2`)

Defined in `app/src/shared/phase10.ts` next to v1, which is unchanged.

| Input | Shape | Content |
|---|---|---|
| Spatial patch | 32 × 32 × 8, NHWC, 0.10 m cells (3.2 m) | observed occupied, observed free, unknown or out of crop, visit recency, trusted trail, opening support, repeat contacts/failures, reliable references; `world` or `robot` orientation |
| Globals | 16 | same as v1 (doc 23 §6.1) |
| Candidates | 12 × 32 | 10-way action one-hot + 22 scalars: radial distance, route length, route cost, turn count, bearing sin/cos, expected area, info gain, segment uncertainty, `etaLog` = `log(1+eta)/log(1+180 s)` with saturation and uncertainty bits, return risk, pending work behind, side failures, uncertainty reduction, attempts, visits, confidence, novelty, heuristic score, evidence support |
| Graph | 4 × 8 + 4 | per neighbour zone: cost, bearing sin/cos, utility, unexplored behind, traversable confidence, failures, `etaLog`; summary: distant pending zones, distant pending work, min distant return `etaLog`, connectivity |

`SpatialPolicyNetV2` (S1 with `use_graph=False`, G1 with the graph): Conv 3×3 s2 (8→12), two separable
convs (→16, →24), 2×2 quadrant pooling, linear to 32; shared candidate MLP (32→32→32) with masked mean
and max; graph MLP (8→16→16); GRUCell(64); shared per-slot scoring head. 45,037 float32 parameters
(180,148 bytes) against a 500 KB budget. `LinearPolicyNet` (L1) and `MlpPolicyNet` (M1) are memoryless
ablations. `PrivilegedCriticV2` is training-only and shares no parameters with the actor.
`brain/ml/phase10SpatialPolicy.ts` mirrors the actor (`loadPhase10SpatialPolicy`,
`stepPhase10SpatialPolicy`, `extractSpatialPatchV2`); its critical tests check a float64 reference,
bit-identical repeats, reset between missions, slot-permutation equivariance and fail-closed loading.

Export a checkpoint and check it:

```bash
"$PYTHON" tools/ml/phase10/export.py export-spatial-policy-v2 --checkpoint CKPT.pt \
  --out tools/ml/artifacts/phase10-spatial-policy-v2 --model-version 0.1.0
"$PYTHON" tools/ml/phase10/export.py verify tools/ml/artifacts/phase10-spatial-policy-v2
```

Pending: `train_policy.py` does not train v2 yet, no app code builds the v2 patch, candidate or graph
features from `Phase10Explore`, and `evaluate.ts` has no v2 variant.

### 8.2 Sequence-preserving DAgger (`dagger.py`)

```bash
"$PYTHON" tools/ml/phase10/dagger.py --run-dir tools/ml/runs/phase10/dagger/<name> \
  --rounds 4 --schedule 0.5,0.25,0.1,0.0 --episodes-per-round 24 --epochs-per-round 6 --seed 12
```

Each round runs the student through the Bun bridge on curriculum stages 1–10. At every decision it
records the student choice, the tutor choice and the executed one; the tutor is executed with the
round's probability. Tutor targets are masked to legal slots before normalising, and near ties are not
penalised. Training replays whole sequences with warm-up prefixes so the GRU state is never zeroed
mid-episode. After each round the student is validated without intervention; `best_dagger.pt` keeps the
best round that passes the safety screen (false-home rate ≤ 5%, true-home rate ≥ 60%), ranked by
success, coverage, true home and precision minus contacts and false homes. The buffer and checkpoints
are tagged `dagger_off_policy` and `ppoOnPolicyEligible: false`; `assert_not_ppo_on_policy` refuses them
as PPO rollouts. `dagger_report.json` has the per-round history.

Limits of the current code: the actor is the v1 `Phase10PolicyGRU`, initialised from scratch (no BC
warm start is loaded); collection uses only the first bridge worker; the tutor is the default
ray-cast tutor of `mission.ts` (selective branching needs the lookahead teacher).

### 8.3 PPO diagnostics

```bash
"$PYTHON" tools/ml/phase10/check_training.py --diagnostics-only
```

Runs without PyTorch. It checks relative policy entropy (`H / log(legal count)`, excluding forced
single-option states), per-stage p10/p50/p90 and share of each reward component, the split between
guided-prefix, padding, forced and genuine autonomous steps, and the DAgger invariants above. Without
`--diagnostics-only` it also runs the existing PyTorch checks.
