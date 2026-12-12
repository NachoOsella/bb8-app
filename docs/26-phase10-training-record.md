# 26 — Phase 10 training record

This record separates simulated evidence, activation gates, and real-device verification. Classic
remains the default. No live Android inference, BLE driving, room coverage, or docking was measured.

## 1. Reproduction environment

Debian 13 x86-64 cloud VM, AMD EPYC 9V45 host CPU, 9 schedulable logical CPUs, 9.7 GiB RAM, no swap,
about 17 GiB initially free. The VM presents nine distinct virtual core IDs on one virtual socket; host physical allocation is unknown. No GPU was exposed; CUDA was
unavailable. Python 3.12.16, PyTorch 2.15.0+cpu, NumPy 2.5.5, Bun 1.4.5. No Android dependencies
were changed. Use the repository root after installing Bun and app dependencies.

```sh
bun install --cwd app --frozen-lockfile
python3 -m venv .venv-ml
.venv-ml/bin/python -m pip install --extra-index-url https://download.pytorch.org/whl/cpu -r tools/ml/requirements.txt
OUT="$PWD/tools/ml/runs/phase10/record-26"
mkdir -p "$OUT"
for spec in train:120 val:36 test:36; do
  split=${spec%:*}
  count=${spec#*:}
  bun tools/ml/map-completion/generate.ts --split "$split" --layouts "0:$count" \
    --workers 2 --shard-size 120 --profile phase10-connected-v1 --out "$OUT/p10-data" --resume
done
bun tools/ml/map-completion/generate.ts --split test --layouts 40:104 \
  --workers 2 --shard-size 120 --profile phase10-connected-v1 --out "$OUT/p10-data" --resume
.venv-ml/bin/python tools/ml/phase10/map_v2_data.py --data-dir "$OUT/p10-data" --split train --inspect 160
```

Training and validation have 1,937 / 562 crops from 120 / 36 layouts. The frozen test layout
indices are 0–35 and 40–103, extended at a shard boundary without replacing any of the first
529 crops. Split base seeds are 0 / 1,000,000 / 2,000,000. The optional sampler uses a cycle of seven: one two-zone floor
plan, one three-zone floor plan, and five draws from the original families. All six original
families are represented. Layouts, not crops, are the unit of separation. The schema is unchanged.
The stock Phase 9 sampler remains the default.

The first 160 training crops contained 6.00% wall, 5.96% orientation-supervised, 0.46% corner,
3.75% opening and 0.10% isolated-obstacle labelled cells within the scored mask. Those are label
rates, not accuracy, and the rare obstacle label needs more positive examples. The opening label
is derived from the truth raster, so it can mistake narrow furniture gaps for doorways. Boundary
alignment filtering also discards a portion of the noisiest crops. Random odometry and synthetic
contact thinning/segment dropout are not substitutes for physical recordings.

## 2. Audit and critical smoke tests

- Actor input is the same TypeScript 16 + 12 × 24 feature vector used on Android, with a separate
  12-slot mask. The critic has eight extra simulator-only scalars. Each episode resets actor and
  critic hidden state; Python attributes reward and elapsed wall-clock simulation time returned on
  the next frame to the previous action. GAE discounts by simulated duration, never across episodes.
- The KL anchor was previously initialized from the PPO actor's recurrent state at chunk boundaries.
  It now reconstructs its own frozen BC states. Checkpoints replace files atomically and log action
  availability alongside actual choices. A fresh BC + PPO smoke run with sequence length 4 resumed
  at iteration 2 under the same map hash.
- The map smoke run trained one epoch on 272 crops, validated on 113, and exported 128,596 bytes.
  The initial policy smoke run used BC followed by one PPO iteration. Maximum relative errors
  versus TypeScript were below `9e-8` for map and `4e-8` for resumed GRU; the two checks verify
  execution and export, not model quality. Capacity ceilings and fallback semantics are unchanged.
- Fixed the doorway candidate target so it must be beyond the crossing plane. The search tries
  several bounded destinations using A* and skips top-ranked openings with no reachable destination.
  The heuristic does not treat an empty frontier list alone as perimeter completion. Forced return,
  manual stop, battery checks, and all physical protections are unchanged.

## 3. Paired simulator references (validation only)

Three indices (0–2) in each of ten stages, 30 missions per variant. The rows share layouts and
simulation seeds. Stages 1–3 reuse empty-room layouts with different noise; this is not 30 unique
floor plans. The repaired heuristic was rerun on the exact same seeds.

| Variant | Coverage at 90 s | Final coverage | Precision | Declared / true return | All connected zones | Mean contacts | Mean duration |
|---|---:|---:|---:|---:|---:|---:|---:|
| Classic raw | 31.4% | 42.8% | 64.9% | 18/30 / 10/30 | 3/12 | 115.1 | 497.4 s |
| Classic + corrected localization | 35.1% | 48.3% | 72.8% | 27/30 / 20/30 | 5/12 | 101.3 | 502.9 s |
| Phase 9 RL + corrected localization | 39.2% | 62.9% | 78.1% | 28/30 / 25/30 | 5/12 | 161.3 | 415.3 s |
| Phase 10 heuristic before fix | 41.0% | 43.0% | 77.0% | 30/30 / 24/30 | 3/12 | 78.4 | 113.1 s |
| Phase 10 heuristic after fix | 41.4% | 44.1% | 78.1% | 30/30 / 25/30 | 4/12 | 82.4 | 114.8 s |

Median final distance to origin was 25.0, 11.2, 7.3, 6.1 and 6.1 cm respectively. The new heuristic
uses more contacts than the old and still covers less than corrected Classic by mission end. At
90 s, it covers more in this sample, and one seed's three-zone mission crossed the missing doorway
(stage 8, index 1: 8.2% → 39.8% coverage and 2/3 → 3/3 zones). On this seed wall precision dropped
from 63.3% to 60.3%. The difference in average coverage is not a statistically established
generalization gain. Report per-episode JSON, not a claim of better efficiency based on shorter
missions.

```sh
bun run ml:phase10-eval --episodes 3 --v1 --out "$OUT/baseline-all.json"
bun run ml:phase10-eval --episodes 3 --variants heuristic --out "$OUT/heuristic-all-after.json"
```

For the before-fix heuristic, run the first command on the commit with split-baseline instrumentation
and the original `CandidatePlanner.ts`, or temporarily use that file from upstream `6fdd25a`
in a separate checkout. Do not change the release branch to replay the baseline.

## 4. Map training and learned policy

```sh
.venv-ml/bin/python tools/ml/phase10/train_map_v2.py --run-name connected-v1 \
  --runs-dir "$OUT/map-runs" --data-dir "$OUT/p10-data" --epochs 25 \
  --batch-size 64 --eval-batch-size 64 --threads 4 --seed 0 --export-dir "$OUT/map-v2"
.venv-ml/bin/python tools/ml/phase10/train_map_v2.py --run-name transfer-v1 \
  --runs-dir "$OUT/map-runs" --data-dir "$OUT/p10-data" --epochs 12 \
  --batch-size 64 --eval-batch-size 64 --threads 3 --seed 0 --lr 0.0005 --warmup-steps 25 \
  --init-v1 tools/ml/artifacts/map-completer --export-dir "$OUT/map-transfer"
for model in map-v2 map-transfer; do
  .venv-ml/bin/python tools/ml/phase10/export.py verify "$OUT/$model"
  bun tools/ml/phase10/check_artifacts.ts "$OUT/$model"
  bun tools/ml/map-completion/evaluate.ts --split val --data "$OUT/p10-data" \
    --phase10-map "$OUT/$model" --select-threshold --out "$OUT/val-geometry-$model.json"
done
```

The scratch run uses the documented loss weights, 50% sparse augmentation and deterministic
dihedral transforms. The transfer run reuses Phase 9's backbone and wall head, initializes the
new refinement layer to an identity, and learns the other six channels from scratch. Before
fine-tuning, the wall output differs by at most `2.7e-7` from the two frozen Phase 9 reference crops.
At epoch 9, transfer reduced validation multitask loss from 1.442 (epoch 0) to 0.589 and
orientation error from 46.5° to 31.4°. The scratch model predicted essentially no scored walls
at 0.5 from epochs 1–10 despite improving validation loss. A low loss alone is not a release
criterion. Thresholds and candidate selection use validation only; the test split is not used
to retune the model.

One shallow counterfactual-teacher probe ran to completion on CPU (one simple BC episode,
5 decisions, 3.83 s). This does not establish efficiency or benefits on connected layouts, where
prefix replay repeatedly branches at each decision. The default pilot uses the fast privileged
teacher and evaluates action availability separately from selection.

### Frozen geometry results

The scratch run lasted 403.7 s (best epoch 24 of 25, validation loss 0.585); transfer lasted about
240 s (best epoch 11 of 12, loss 0.587). Both met 90% precision on the validation curve, but
transfer recovered 16.1% of missing wall cells versus 15.9% at each model's chosen threshold.
The difference is small, not a demonstrated generalization gain. Freeze transfer at 0.732 before
reading test results. The Phase 9 comparator uses its shipped 0.39 threshold and the line
extrapolator uses the frozen Phase 9 parameters.

| Wall completion, one-cell tolerance | Test precision | Test recall | False positives |
|---|---:|---:|---:|
| Phase 9 at shipped threshold | 72.3% | 40.6% | 0.8% |
| Classical line extrapolator | 54.2% | 52.5% | 2.5% |
| Map v2 transfer at 0.732 | 91.0% (95% CI 88.4–93.4%) | 16.3% (13.8–19.0%) | 0.07% |

This is 1,590 crops from 100 held-out layouts, with the same crops and layout-bootstrap confidence
intervals. The wall-only point-estimate gate from doc 18 passed; neither the point estimate nor
the interval means the maps are mostly complete. In the separate multitask diagnostic at threshold
0.5, wall precision/recall were 77.6%/31.4% on dense crops and 89.0%/37.6% after additional contact
thinning. Wall orientation mean absolute errors were 29.7°/27.5°. Wall-error-uncertainty AUROC was
0.847/0.851, and calibrated wall ECE was 0.0108/0.0046. Corners, openings, and isolated obstacles
all had F1 = 0 at 0.5 on both conditions. Their continuous outputs are not proof of reliable
object or doorway detection. The simulator passes the narrower wall test only; do not promote
the geometry or joint stack.

The [offline Map v2 artifact](../tools/ml/reports/phase10/map-completer-v2/) has 128,596 bytes of
weights, SHA-256 `7b713b79053192100fe18f0752992fb703e72e72e96317feaed66bec1b67736a` and
Python/TypeScript maximum relative error `7.42e-7`. Mean/p95 Bun inference were 15.24/23.60 ms
on this workload, with 1,765,376 bytes of preallocated workspace. These are not Android timings.
Its manifest records the validation-frozen threshold and leaves both activation gates pending.
Reports include the layout-stratified numbers and head metrics.

```sh
bun tools/ml/map-completion/evaluate.ts --split test --data "$OUT/p10-data" \
  --phase10-map "$OUT/map-transfer" --threshold 0.732 --out "$OUT/geometry-heldout-selected.json"
bun tools/ml/map-completion/evaluate.ts --split test --data "$OUT/p10-data" \
  --out "$OUT/geometry-heldout-v1.json"
.venv-ml/bin/python tools/ml/phase10/train_map_v2.py --evaluate "$OUT/map-transfer" \
  --data-dir "$OUT/p10-data" --val-split test --eval-batch-size 64 --threads 2
```

### Recurrent policy and mechanism checks

A coupled pilot held Map v2 weights fixed, ran 20 BC episodes and 8 PPO iterations, and took
33.3 s. It stayed in curriculum stage 1. On the 10 checkpoint-selection missions the best pilot
covered 8.9% on average and mostly selected ExploreInterior: 237 decisions out of 247, with
ReturnHome as the only other action. TracePerimeter was available in 164 decisions and
InvestigateOpening in 90. The fast teacher drew from six action types, but ExploreInterior still
made up 223 of 314 labels. This is action collapse, not evidence other actions were unnecessary.

A separate ten-mission validation diagnostic (stages 1, 7–10; indices 0–1) found the full pilot at
4.4% coverage versus 33.3% for the deterministic heuristic. The map-ablation pilot returned within
15 cm in 4/10 missions vs. 7/10 with hints; resetting recurrence each decision decreased coverage
from 4.4% to 3.7% and kept true return at 7/10. These deliberate inputs are out of distribution
and the sample is small; the check does not establish a benefit of either component in a release.

```sh
export BB8_PHASE10_MAP="$OUT/map-transfer"
.venv-ml/bin/python tools/ml/phase10/train_policy.py --run-name coupled-pilot \
  --runs-dir "$OUT/policy-runs" --bc-episodes 20 --bc-epochs 4 --no-bc-lookahead \
  --iterations 8 --episodes-per-iter 10 --workers 5 --threads 2 --stage-val-episodes 5 \
  --full-val-episodes-per-stage 1 --ppo-epochs 2 --val-every 2 --export-dir "$OUT/policy-pilot"
bun run ml:phase10-eval --episodes 2 --stages 1,7,8,9,10 --policy "$OUT/policy-pilot" \
  --map "$OUT/map-transfer" --ablate map,memory \
  --variants heuristic,gru,gru-no-map,gru-reset-memory --out "$OUT/policy-pilot-ablation.json"
.venv-ml/bin/python tools/ml/phase10/train_policy.py --run-name coupled-v1 \
  --runs-dir "$OUT/policy-runs" --bc-episodes 60 --bc-epochs 12 --no-bc-lookahead \
  --iterations 200 --episodes-per-iter 24 --workers 6 --threads 2 --stage-val-episodes 12 \
  --full-val-episodes-per-stage 3 --val-patience 6 --seed 1 --export-dir "$OUT/policy-final"
```

The longer run completed 50 PPO iterations (1,200 sampled missions after 60 BC missions),
taking 243.7 s on CPU. It stopped on the pre-set validation plateau criterion, not on a time-out.
Stage 1 cleared at iteration 15 (10/12 validation successes). Stage 2 reached 9/12 successes
and did not reach the existing 0.78 gate. The best checkpoint across all ten stages was
iteration 20; its 30 validation missions reached 46.0% wall coverage, 83.7% precision and
28/30 true returns. It selected ExploreInterior (161), InvestigateOpening (104),
TracePerimeter (91), and ReturnHome (30); the other six actions were legal in some
decisions but were not selected. The initial pilot's two-action collapse improved, but
selective behavior in hard rooms remains unresolved.

| PPO iteration | Validation coverage (10 stages) | Stage success | Entropy | Value loss | Approx. KL | Clip fraction | Explained variance |
|---|---:|---:|---:|---:|---:|---:|---:|
| 5 | 18.6% | 25.0% | 1.69 | 2.53 | -0.00005 | 0 | 0.12 |
| 15 | 35.3% | 83.3% | 1.54 | 3.44 | 0.00064 | 0 | 0.07 |
| 20 | 46.0% | 58.3% | 1.57 | 1.63 | 0.00124 | 0 | 0.31 |
| 50 | 45.8% | 75.0% | 0.98 | 1.75 | 0.00122 | 0 | 0.34 |

The validation plateau and reduced entropy gave no basis to continue spending iterations on
this configuration. The critic shows some explained variance but does not establish physical
robustness. The selected GRU weights occupy 136,324 bytes, with SHA-256
`72cbe3f4b3ff3175112e38ccdccc7e84deaaf415169f9864ca03026407ddd810`; the export records the exact
Map v2 hash. Float32 parity max relative error was `1.78e-7`. Mean Bun actor inference was
0.169 ms with 4,948 bytes of workspace, excluding map inference, bridge calls, and Android.

## 5. Frozen mission test and decision

The selected checkpoint was not retuned after evaluating 120 paired nominal missions (indices
0–11 in each of ten test stages, five variants, 600 executions). The tests use the planner's
default budget and the same initial room, battery and noise seed within a pair; actions can
produce different later collisions. Stages 1–3 share the same empty-room layout for each index.
Coverage at fixed horizons carries the final measurement forward after a mission ends.

| Variant | 30 s | 60 s | 90 s | 120 s | 180 s | Final | Precision |
|---|---:|---:|---:|---:|---:|---:|---:|
| Classic raw | 13.4% | 23.7% | 32.6% | 38.1% | 42.0% | 46.9% | 66.2% |
| Classic corrected | 13.5% | 24.7% | 34.7% | 40.2% | 44.1% | 52.5% | 74.8% |
| Phase 9 RL corrected | 13.6% | 28.2% | 41.0% | 48.2% | 54.2% | 64.5% | 75.5% |
| Phase 10 heuristic | 20.1% | 36.7% | 43.2% | 45.4% | 45.6% | 45.6% | 79.8% |
| Phase 10 GRU | 18.2% | 35.7% | 43.7% | 46.9% | 47.5% | 47.5% | 81.3% |

| Variant | Declared return | True return ≤15 cm | Origin error median / p95 | All connected zones | ≥80% in 90 s, stages 1–3 | Mean contacts | Mean duration |
|---|---:|---:|---:|---:|---:|---:|---:|
| Classic raw | 72/120 | 43/120 | 23.3 / 200.2 cm | 19/48 | 10/36 | 121.6 | 529.0 s |
| Classic corrected | 109/120 | 84/120 | 10.1 / 61.3 cm | 26/48 | 12/36 | 115.6 | 526.9 s |
| Phase 9 RL corrected | 117/120 | 93/120 | 8.3 / 23.0 cm | 18/48 | 13/36 | 157.1 | 426.1 s |
| Phase 10 heuristic | 120/120 | 108/120 | 6.5 / 19.5 cm | 15/48 | 19/36 | 72.2 | 113.0 s |
| Phase 10 GRU | 120/120 | 111/120 | 7.1 / 16.8 cm | 13/48 | 17/36 | 80.8 | 111.1 s |

Compared with the Phase 10 heuristic, GRU final coverage was +1.84 percentage points
(95% paired seed-cluster bootstrap interval −0.10 to +3.78), precision +1.57 points
(−0.24 to +3.16), and true return +2.5 points (−3.3 to +8.3). GRU gave up 1.87 coverage points
at 30 s (−3.20 to −0.71) and incurred 8.6 more contacts per mission (+5.2 to +12.1).
Mean absolute turn accumulation increased from 127.9 to 136.2 rad. Raw total turns in longer
Classic missions are not an estimate of unnecessary rotations. Position RMSE averaged
6.4 cm heuristic and 6.1 cm GRU. Median return-attempt duration fell from 17.1 s to 11.4 s.
Exploration efficiency decreased from 2.82 to 2.62 wall cells per reported exploring contact,
roughly 7.1 to 7.6 contacts per meter at 5 cm/cell if using each variant's mean wall-cell ratio;
this is a raster-based proxy, not physical wall length. The report JSON includes per-stage
metrics and tail cases. Corrected stall accounting (a recovery needs a previously observed stall)
found 6/6 heuristic and 18/18 GRU recoveries, too few to establish a 95% recovery rate.
The GRU encountered three times as many stalls. Other variants' stall counts were not rerun after
this diagnostic-only fix and are omitted.

In stage 7 (two zones), the GRU entered both zones on 11/12 missions versus 10/12 heuristic.
In stage 8 (three zones) it dropped to 1/12 versus 4/12, in stage 9 to 0/12 versus 1/12, and
in stage 10 it reached all zones on 1/12 versus 0/12. In a separate validation ablation
(10 missions not used to select weights), removing map hints reduced coverage from 36.3% to
30.8% but increased precision from 67.0% to 70.4%; resetting the recurrent state did not
change coverage or true returns. This small diagnostic provides no convincing evidence of a
recurrent memory benefit yet.

**Do not activate the models.** The GRU does not establish superiority on elapsed-time matched
coverage, contact/turn efficiency, and connected rooms. It did not reach the physical-return
target of 95% in simulation, the 7 cm median target, or the 90% connected-zone target. Better
home behavior than Classic and high wall precision do not substitute for exploration coverage.
The experimental deterministic improvements remain opt-in. Classic stays the default.

```sh
for stages in 1,2 3,4 5,6 7,8 9,10; do
  bun run ml:phase10-eval --test --episodes 12 --stages "$stages" --v1 \
    --policy "$OUT/policy-final" --map "$OUT/map-transfer" --out "$OUT/nominal-${stages/,/-}.json"
done
python3 tools/ml/phase10/summarize.py "$OUT"/nominal-*.json --out "$OUT/nominal-summary.json"
```

### Robustness

Eight paired test missions per impact-noise setting (two indices across stages 7–10), with
connected layouts, varied drive dynamics, false/omitted impacts, locator drift, and stage-10
telemetry interruptions and an appearing obstacle as applicable. The runs are a diagnostic,
not precise estimates of noise sensitivity.

| Impact RMS | Corrected Classic final coverage / true return | Phase 10 heuristic | Phase 10 GRU |
|---|---:|---:|---:|
| 0° | 28.7% / 5 of 8 | 16.1% / 8 of 8 | 20.7% / 8 of 8 |
| 5° | 23.2% / 5 of 8 | 19.4% / 8 of 8 | 18.4% / 6 of 8 |
| 10° | 16.3% / 2 of 8 | 15.2% / 4 of 8 | 15.0% / 6 of 8 |
| 15° | 18.8% / 3 of 8 | 11.7% / 7 of 8 | 12.5% / 8 of 8 |

A separate four-pair stage-10 stress used a 110 s simulated battery and 0.06 false head impacts/s
at 15°; true returns were 3/4 Classic, 3/4 heuristic, 2/4 GRU. None entered all zones. A
depleted-battery or dropped-telemetry sim run does not verify the independent Android watchdog.

```sh
for n in 0 5 10 15; do
  bun run ml:phase10-eval --test --episodes 2 --stages 7,8,9,10 --noise "$n" \
    --policy "$OUT/policy-final" --map "$OUT/map-transfer" --variants classic,heuristic,gru \
    --out "$OUT/stress-test-$n.json"
done
bun run ml:phase10-eval --test --episodes 4 --seed-start 20 --stages 10 --noise 15 \
  --battery-seconds 110 --false-contact-rate .06 --policy "$OUT/policy-final" \
  --map "$OUT/map-transfer" --variants classic,heuristic,gru --out "$OUT/stress-test-battery.json"
```

## 6. Integration and hardware still required

The experiments are stored under `tools/ml/reports/phase10/`, outside the bundle's canonical
artifact paths. `bun tools/ml/bundle.ts` therefore preserves the existing runtime and
`bun run check:ml-bundle` confirms it. No inference or Android dependency changed. Confirmed
occupancy, A* hard collision checks, stop/lift/low battery protections, and the motor-action
boundary are unchanged. A reported return means arrival near the mapped origin, not charging.

Collect the four impact-direction calibration groups, record a low-speed 1 m square on the
actual floor, and check STOP/manual takeover and lift before testing the opt-in deterministic
mode. Record identical Classic and experimental runs from a taped point and heading; test a
doorway crossing and measure true distance before re-anchoring. Follow the
[Phase 10 phone checklist](manual-tests/phase-10.md). No steps have been marked passed.

## 7. Phase 12A/12B tooling (no results)

Spatial policy v2, DAgger and the PPO diagnostics were added as offline tooling (ADR-040,
[training §8](24-training.md#8-phase-12a12b-spatial-policy-v2-dagger-and-ppo-diagnostics-adr-040)).
No v2 or DAgger run has been made, so there are no measurements to record. The rooms-v3 retrain of
§1–5's recipe is also still pending. When a run is made, record it here with the commit, command,
hashes, validation reports and the paired comparison against `heuristic` (doc 25 §6.5).
