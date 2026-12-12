# Session 2026-12-12 — Training throughput and bounded loop closure

## Task

Address the independent review of 2223594 and improve the offline Linux recipes on the Phase 11 branch.

## Changes

- ADR-037 now limits cumulative translation since re-anchor, subtracts applied shifts, captures
  per-target ambiguity, shares the wall offset and waits for runtime or simulator acknowledgement.
  The pose epoch drops active routes and cached plans without clearing zones. The jump contributes
  no travel or calibration. Diagnostic remains the default.
- A* packs common signed coordinates exactly, avoids allocating rejected cells and reuses the last
  cost chunk until sync. No change to scoring, candidate generation, expansion order or tie breaks.
- ADR-044 through ADR-046 cover binary spatial observations, ordered evaluation workers,
  cached labels, train-only class weights, calibration, policy selection and bounded DAgger.
  See [training](../../docs/24-training.md) for the combined recipe, resume and device options.

## Verification

Level 3. Bun typecheck, lint, 69 tests under 1 s, bridge determinism (47 decisions with both
observation versions), simulator (30 scenarios plus autonomy smoke), bundle, Phase 12C and
both Python checks passed. Replay had no regression recordings. Extended the existing closure
test with six repeated proposals for a 0.22 m fit. The translation total stayed at 0.22 m.

Single CPU wall-clock samples in seconds on the development host, before the other planner
work, starting at 2903c50. Python 3.14, torch 2.15.0+cpu, NumPy 2.5.5. Python timings include
cProfile, imports and export. These are smoke measurements, unsuitable for forecasting the rig.

| Workload | Before | After | Speedup |
|---|---:|---:|---:|
| Map trainer, two epochs, 73 training and 65 validation crops | 4.705 | 3.879 | 1.21× |
| GRU BC and PPO | 5.659 | 4.256 | 1.33× |
| Spatial BC, one DAgger round and PPO | 23.132 | 10.944 | 2.11× |
| Heuristic evaluation, stages 1–10, validation seed 300, serial | 22.910 | 8.370 | 2.74× |
| Same evaluation with four workers after optimization | 22.910 | 3.584 | 6.39× |

- Policy profile settings for both revisions used 4 workers, 2 threads, seed 1, no geometry,
  4 fast BC episodes, one BC epoch, one PPO iteration of 4 episodes, two promotion missions,
  one validation mission per stage. Spatial added 4 mixed episodes, one imitation epoch,
  one validation episode per stage and no branching for the matched timing. With speed changes
  alone, both exported weight hashes matched. Trainer v5 intentionally changes optimization.
  The serial and parallel evaluation reports matched the baseline byte for byte.
- Bun CPU profile attributed 30.8% self time to codeAt, 17.8% to cellKey and 16.8% to the
  hottest enqueue entry. cProfile measured 19.1 s waiting on spatial bridge reads and 1.54 s
  deriving map targets. Map shard generation (four layouts per split, one shard per split)
  took 12.35 s before and 12.18 s after. No material generation speedup at this size.
- Combined recipe with doc 24 smoke settings and CUDA fallback took 78.5 s for four DAgger
  rounds. After batching the encoder, a second run with one round took 63.8 s and recorded
  eight valid tutor branches, zero spatial fallbacks and export relative error below 1e-7.
  Verified actor and critic sequence outputs against recurrent steps. Resuming from dagger.pt
  reproduced the uninterrupted spatial weights byte for byte. Verified two loader workers
  and frozen-recipe resume.

## Not verified

No full run, test-split tuning, GPU execution, hardware, or real correction session. No claim of
improved mission quality. The map smoke was intentionally too small to pass quality gates.
No weights were bundled or activated.

## Decisions and questions

Keep rollout and optimization synchronous for on-policy PPO. The simulator dominated elapsed
time, so torch.compile was left out. Keep promotion criteria intact and use a larger sample.

## Next steps

1. Run the combined recipe in doc 24 on the rig and compare validation return rates, useful
   three-room outcomes, contact cost and map AP before freezing any candidate for test.
2. Keep loop closure diagnostic pending independent re-review and calibration evidence.
