# 27 — Phase 11 rig training record

**Status:** planner validation finished. Offline map, GRU and spatial policy training and final
held-out evaluation are still pending. Classic remains the default; no model is enabled or bundled.
No phone, BLE or physical BB-8 behavior was evaluated.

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
