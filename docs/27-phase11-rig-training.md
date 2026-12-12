# 27 — Phase 11 rig training record

**Status:** planner validation, CPU training and frozen simulator evaluation finished. The wall
completer passed its wall-only simulation gate. Neither policy justifies promotion. Classic
remains the default; no model is enabled or bundled. No phone, BLE or physical BB-8 behavior was evaluated.

## Source and environment

PR #12 head `fa737ffbe03fef006c281e3ae9e072401c3a6f51` and its merge commit
`4c1f0bb3ea274e3e01c831dd9cb4e35a77294d1d` have identical trees. Debian 13 x86-64 VM, AMD EPYC
9V45, 9 vCPUs, 9.7 GiB RAM, no GPU. Bun 1.4.5, Python 3.12.16, CPU PyTorch 2.15.0,
NumPy 2.5.5. Typecheck, lint, 69 critical tests, Phase 10 determinism, simulator, replay
(no recorded sessions), unchanged model bundle, Phase 12C and full Python training checks passed.

## Paired planner benchmark (validation only)

138 s wall clock for the evaluator and summary. The 12 previously unused validation indices
1230–1241 were paired on all 18 stages: 216 missions per variant, 1,512 variant-missions.
No final test data was inspected. See [JSON summary and diagnostics](../tools/ml/reports/phase11/rig-2026-12-12/planner-validation.json).

```sh
OUT=tools/ml/runs/phase11-planner-val
mkdir -p "$OUT"
bun tools/ml/phase10/evaluate.ts --workers 7 --stages "$(seq -s, 1 18)" --episodes 12 --seed-start 1230 \
  --variants classic,heuristic-p10,heuristic,heuristic-lookahead,heuristic-zonegraph,heuristic-recovery,heuristic-p11-off \
  --out "$OUT/planner.json"
python3 tools/ml/phase10/summarize.py "$OUT/planner.json" --reference heuristic-p10 --out "$OUT/planner-summary.json"
```

Split: val. 216 paired missions per variant over 12 seed clusters.
All-zones + home only uses connected missions (stages 7+). Home error uses ground truth.

| Variant | Coverage | Coverage at 90 s | Precision | Success | All zones + home (connected) | Actually home | False home | Contacts | Stalls | Home error (cm, median) |
|:--|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| classic | 41.88 | 22.57 | 66.82 | 32.41 | 44.44 | 70.83 | 20.83 | 117.39 | 10.30 | 9.28 |
| heuristic-p10 | 31.54 | 29.68 | 73.51 | 26.39 | 51.39 | 90.28 | 9.72 | 65.25 | 0.24 | 6.17 |
| heuristic | 43.05 | 34.39 | 74.22 | 42.13 | 65.28 | 91.67 | 8.33 | 105.85 | 0.25 | 5.48 |
| heuristic-lookahead | 42.54 | 34.48 | 73.63 | 39.81 | 62.50 | 88.43 | 11.11 | 103.75 | 0.37 | 5.50 |
| heuristic-zonegraph | 43.05 | 34.41 | 74.14 | 42.13 | 65.97 | 91.67 | 8.33 | 105.72 | 0.25 | 5.57 |
| heuristic-recovery | 44.06 | 34.59 | 73.66 | 43.98 | 64.58 | 89.81 | 10.19 | 107.85 | 0.30 | 5.39 |
| heuristic-p11-off | 37.40 | 34.11 | 74.26 | 33.80 | 63.19 | 90.74 | 9.26 | 79.30 | 0.23 | 5.57 |

Paired deltas vs `heuristic-p10`: mean difference (median difference for home error), 95% percentile intervals, 2,000 resamples of seed clusters. Rates in percent/percentage points.

| Variant | Coverage | Coverage at 90 s | Precision | Success | All zones + home (connected) | Actually home | False home | Contacts | Stalls | Home error (cm, median) |
|:--|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| classic | +10.33 [+7.68, +13.33] | -7.11 [-9.46, -4.67] | -6.68 [-9.26, -4.23] | +6.02 [+0.93, +10.65] | -6.94 [-16.67, +3.47] | -19.44 [-28.24, -10.19] | +11.11 [+3.24, +18.98] | +52.14 [+44.38, +59.77] | +10.06 [+9.42, +10.74] | +3.11 [+2.08, +4.39] |
| heuristic | +11.50 [+9.42, +13.57] | +4.72 [+3.10, +6.40] | +0.72 [-0.73, +1.98] | +15.74 [+10.19, +20.83] | +13.89 [+3.47, +25.00] | +1.39 [-3.70, +6.94] | -1.39 [-6.94, +3.70] | +40.60 [+35.00, +46.38] | +0.01 [-0.07, +0.08] | -0.68 [-1.66, +0.10] |
| heuristic-lookahead | +11.00 [+8.99, +13.22] | +4.80 [+2.95, +6.89] | +0.12 [-1.66, +1.90] | +13.43 [+6.48, +20.37] | +11.11 [-2.08, +25.00] | -1.85 [-8.33, +4.63] | +1.39 [-6.02, +8.33] | +38.50 [+33.98, +43.19] | +0.12 [+0.00, +0.25] | -0.67 [-1.20, +0.62] |
| heuristic-zonegraph | +11.50 [+9.43, +13.57] | +4.74 [+3.11, +6.42] | +0.63 [-0.79, +1.93] | +15.74 [+10.19, +20.83] | +14.58 [+4.17, +25.00] | +1.39 [-3.70, +6.94] | -1.39 [-6.94, +3.70] | +40.47 [+35.10, +45.98] | +0.01 [-0.08, +0.09] | -0.60 [-1.64, +0.12] |
| heuristic-recovery | +12.51 [+10.03, +14.86] | +4.91 [+3.18, +6.69] | +0.15 [-1.66, +1.61] | +17.59 [+10.65, +24.54] | +13.19 [+3.47, +22.92] | -0.46 [-6.48, +5.56] | +0.46 [-5.56, +6.48] | +42.60 [+36.95, +48.10] | +0.06 [-0.07, +0.21] | -0.78 [-1.64, -0.01] |
| heuristic-p11-off | +5.86 [+3.80, +8.19] | +4.44 [+2.49, +6.66] | +0.76 [-0.52, +2.29] | +7.41 [+1.85, +12.50] | +11.81 [+3.47, +21.53] | +0.46 [-4.63, +5.09] | -0.46 [-5.09, +4.63] | +14.05 [+10.09, +17.93] | -0.01 [-0.13, +0.11] | -0.60 [-1.49, -0.07] |

**Verdict.** Phase 11 beat frozen Phase 10 in final coverage (+11.50 percentage points, 95% CI
+9.42 to +13.57) and all zones plus home in connected scenarios (+13.89 points, +3.47 to +25.00).
Actual arrival changed by +1.39 points (−3.70 to +6.94), not a clear improvement. The coverage
gain cost 40.60 more contacts per mission (+35.00 to +46.38); default Phase 11 does not meet the
proposed contact reduction gate. Removing zone-graph routing barely changed aggregate results.
Removing recovery increased coverage descriptively but lowered actual arrivals; neither single
ablation establishes a better default. `heuristic-p11-off` still includes the Phase 11 scoring and
hypotheses and is not the frozen Phase 10 baseline. No release or hardware gate has passed here.

## Model fitting (CPU, training and validation only)

```sh
DEVICE=cpu bash tools/ml/phase10/retrain_all.sh train rig-2026-12-12
# After an interruption, preserve the checkout, flags, run name and model hashes:
DEVICE=cpu bash tools/ml/phase10/retrain_all.sh resume rig-2026-12-12
```

Test data was not generated until both fits, validation and artifact freezing were complete.
The recipe auto-sized to seven Bun workers and two Torch threads. The cloud executor interrupted
data generation once; completed shards were reused and no fitting was restarted. From the last
resume through model selection and validation was 59 min 08 s (includes data generation,
preflight, export/parity and three evaluations). The fit timers below exclude those other steps.

| Artifact | Fit time | Result selected on validation |
|:--|--:|:--|
| Map Completer v2 | 25 min 55 s | Best epoch index 31 of 32; threshold 0.678 selected on validation |
| Recurrent GRU | 10 min 57 s | Stage 2/10; validation plateau after 65 iterations; best at iteration 15 |
| Spatial v2 | 17 min 44 s | Stage 4/10; validation plateau after 80 iterations; best at iteration 30 |

Map recipe used 7,698 scored crops from 480 train layouts and 1,664 crops from 104 validation
layouts. Geometry and both policies passed PyTorch/TypeScript artifact checks. The comparison
below is the validation slice, 60 paired missions per variant (indices 300–305, stages 1–10);
do not compare these absolute numbers directly with the 18-stage planner benchmark.

| Variant | Wall coverage | Actually home | Contacts/mission |
|:--|--:|--:|--:|
| Phase 11 rules | 46.50% | 88.33% | 98.25 |
| GRU | 44.55% | 91.67% | 95.05 |
| Spatial v2 | 43.53% | 93.33% | 89.38 |

## Frozen geometry

The threshold 0.678 and both policies were chosen before the test. Map test used 120 reserved
layouts (indices 400–519; 1,853 crops). It met the **wall-only simulation gate**: 94.87% precision
(95% layout-bootstrap CI 92.8–96.5%), 29.94% recall (26.7–33.2%), 0.07% false-positive rate.
The extrapolator had only 56.8% precision at 54.2% recall; it did not meet the 90% precision bar
during validation, so the comparable recall-gain baseline was zero, not 54.2%.

Dense/sparse F1 at 0.5 was 0.176/0.178 for corners, 0.395/0.356 for openings and 0.094/0.115
for isolated obstacles. These heads are not qualified. The `atPrecision90` entry in the separate
head diagnostics is descriptive only; it was not used to choose any test threshold.
The 16.3 ms p95 TypeScript forward time in Bun is from this VM, not Android.

## Frozen mission evaluation (one shot)

One paired evaluator run, 240 missions per variant (stages 1–10 × reserved indices 400–423),
1,680 variant-missions. We ran both newly selected policies, the exact previous research pair,
frozen pre-Phase-11, current Phase 11 rules, corrected Classic, and the Phase 9 RL comparator
(`v1` in the evaluator, distinct from the new GRU). All seven variants used matching scenario
seeds and defaults. The entire geometry and mission test phase took 5 min 11 s; 3 min 04 s
was the paired mission evaluator. Spatial v2 had zero TypeScript fallback decisions.

```sh
R=tools/ml/reports/phase11/rig-2026-12-12
OLD=tools/ml/reports/phase10
mkdir -p tools/ml/runs
(cd "$R" && sha256sum -c v1-trainer-freeze.sha256 && sha256sum -c v2-trainer-freeze.sha256)
bun tools/ml/phase10/evaluate.ts --test --episodes 24 --seed-start 400 --workers 7 \
  --variants classic,v1,heuristic-p10,heuristic,previous,gru,spatial-v2 --v1 \
  --map "$R/map" --policy "$R/policy" --spatial-policy "$R/policy-v2" \
  --previous-policy "$OLD/phase10-policy" --previous-map "$OLD/map-completer-v2" \
  --out tools/ml/runs/phase11-frozen-reproduction.json
```

Split: test. 240 paired missions per variant over 24 seed clusters.
All-zones + home only uses connected missions (stages 7+). Home error uses ground truth.

| Variant | Coverage | Coverage at 90 s | Precision | Success | All zones + home (connected) | Actually home | False home | Contacts | Stalls | Home error (cm, median) |
|:--|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| classic | 54.54 | 34.65 | 74.40 | 49.17 | 16.67 | 65.42 | 24.17 | 115.96 | 11.06 | 10.63 |
| v1 | 64.10 | 39.17 | 76.83 | 60.83 | 33.33 | 82.50 | 14.17 | 158.25 | 0.65 | 7.00 |
| heuristic-p10 | 44.74 | 42.87 | 80.97 | 45.42 | 25.00 | 93.75 | 6.25 | 74.13 | 0.05 | 6.22 |
| heuristic | 51.13 | 44.92 | 80.05 | 50.42 | 38.54 | 90.42 | 8.75 | 101.50 | 0.22 | 4.68 |
| previous | 45.87 | 36.88 | 78.07 | 42.92 | 35.42 | 85.00 | 14.58 | 95.84 | 0.34 | 5.78 |
| gru | 51.87 | 46.19 | 80.12 | 52.50 | 42.71 | 88.75 | 11.25 | 105.84 | 0.18 | 5.38 |
| spatial-v2 | 51.79 | 46.92 | 78.87 | 50.00 | 42.71 | 90.83 | 8.75 | 103.59 | 0.15 | 5.45 |

Paired deltas vs `heuristic`: mean difference (median difference for home error), 95% percentile intervals, 2,000 resamples of seed clusters. Rates in percent/percentage points.

| Variant | Coverage | Coverage at 90 s | Precision | Success | All zones + home (connected) | Actually home | False home | Contacts | Stalls | Home error (cm, median) |
|:--|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| classic | +3.41 [-0.06, +6.75] | -10.27 [-13.24, -7.32] | -5.65 [-7.82, -3.42] | -1.25 [-7.08, +5.00] | -21.88 [-32.29, -12.50] | -25.00 [-30.00, -20.00] | +15.42 [+11.25, +19.58] | +14.46 [+6.42, +22.03] | +10.85 [+10.18, +11.51] | +5.95 [+4.79, +7.24] |
| v1 | +12.97 [+10.14, +15.62] | -5.76 [-8.35, -3.20] | -3.22 [-5.43, -1.30] | +10.42 [+4.58, +15.83] | -5.21 [-16.67, +5.21] | -7.92 [-12.50, -3.75] | +5.42 [+1.25, +9.58] | +56.75 [+49.73, +63.27] | +0.44 [+0.20, +0.72] | +2.32 [+1.63, +3.48] |
| heuristic-p10 | -6.39 [-8.65, -4.17] | -2.05 [-3.60, -0.51] | +0.92 [-0.39, +2.22] | -5.00 [-9.58, +0.42] | -13.54 [-22.92, -4.17] | +3.33 [-0.42, +7.08] | -2.50 [-5.83, +0.83] | -27.38 [-32.69, -22.57] | -0.16 [-0.34, -0.03] | +1.54 [+0.94, +2.23] |
| previous | -5.26 [-7.99, -2.73] | -8.05 [-10.45, -5.82] | -1.98 [-3.30, -0.75] | -7.50 [-12.50, -2.08] | -3.12 [-15.62, +9.38] | -5.42 [-11.25, +0.42] | +5.83 [-0.00, +11.67] | -5.67 [-13.13, +1.62] | +0.12 [-0.06, +0.28] | +1.10 [+0.35, +1.97] |
| gru | +0.74 [-1.22, +2.72] | +1.27 [+0.06, +2.42] | +0.07 [-1.08, +1.32] | +2.08 [-2.08, +6.25] | +4.17 [-6.25, +14.58] | -1.67 [-5.00, +1.25] | +2.50 [-0.42, +5.83] | +4.34 [-0.78, +9.32] | -0.04 [-0.20, +0.10] | +0.70 [+0.20, +1.48] |
| spatial-v2 | +0.66 [-1.77, +2.88] | +2.00 [+0.61, +3.53] | -1.18 [-2.09, -0.33] | -0.42 [-4.17, +3.33] | +4.17 [-7.29, +14.58] | +0.42 [-3.33, +3.75] | +0.00 [-3.33, +3.75] | +2.08 [-4.08, +7.80] | -0.07 [-0.26, +0.07] | +0.77 [+0.12, +1.28] |

### Decision

- **Phase 11 did recover and beat frozen Phase 10 on coverage.** On the reserved stages 1–10,
  coverage was +6.39 pp (95% CI +4.17 to +8.65), and all connected zones plus home was +13.54 pp
  (+4.17 to +22.92). It added +27.38 contacts per mission (+22.57 to +32.69), and true return
  was −3.33 pp (−7.08 to +0.42). This is not a reason to make the opt-in the default.
- **Neither policy passed release criteria.** GRU and spatial v2 moved the 90 s coverage
  measure by +1.27 pp and +2.00 pp respectively against Phase 11 rules. Their final
  coverage and true-return intervals include no gain, neither reduces contacts, and both
  increase median true return error. Spatial v2 reduced precision by 1.18 pp (−2.09 to −0.33).
  GRU achieved 213/240 true returns, spatial v2 218/240, and rules 217/240, below the proposed
  95% true return target. Compared directly, spatial v2 did not show a clear final coverage,
  contact or true-return improvement over GRU. Both policies also fell well short of the
  proposed 90% coverage target.
- **Map v2 passed only the wall gate.** No evidence supports promoting the other output heads,
  learned exploration or Android activation. Keep the exports for reproduction, not deployment.
- **Next:** collect short matched physical sessions at a marked home and doorway using Classic
  and only the already gated deterministic opt-in, after the manual stop/lift checks. Calibrate
  actual contacts, map drift and return distance. Improve useful information per contact in
  connected rooms before further policy training; do not trim wall sampling solely to cut counts.
  Do not tune against these held-out seeds.

The [report directory](../tools/ml/reports/phase11/rig-2026-12-12/) holds compact per-stage
summaries, four reference comparisons, frozen mission rows (gzip), weights/manifests and hashes.
The published freeze lists use archive path labels. See `freeze-provenance.json` for the exact
original validation-report hash (checked before test); only absolute paths were redacted. Neither
the generated app model file nor any runtime source is changed by this record.
