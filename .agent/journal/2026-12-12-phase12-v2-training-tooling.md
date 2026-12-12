# Session 2026-12-12 — Phase 12A/12B training tooling for Spatial Policy v2

## Task

Close the ADR-040 gaps so a v2 run can be launched: v2 observations from the bridge, a v2 trainer,
DAgger warm start on all workers, a `spatial-v2` evaluator variant, v2 artifact parity and a recipe.
Smoke runs only; no long training.

## Changes

- `brain/autonomy/spatialObservationV2.ts`: the single v2 observation builder (patch, 12 × 32
  candidates, graph neighbours and summary, fixed packed layout of 8,644 floats, `robot` patch frame
  by default) and `unpackSpatialObservationV2`. One critical test: bit-identical rebuild and slot
  alignment under candidate permutation.
- `Phase10Explore`: read-only `lastDecisionContext` (plan, pose, time, grid, cost-map resolution),
  set before `decide`. `SessionMemory`: read-only `visitRecords`. No behavior change
  (`check:phase10` trajectories are identical with v2 on).
- `mission.ts`/`bridge.ts`: `observationV2` option; reset `obs: "v2"` (+ `orientation`) or
  `BB8_PHASE10_OBS=v2` adds base64 `obsV2` to decision frames. `check.ts` now also proves v2 frames are
  v1 frames plus `obsV2`.
- Python: `bridge_client.py` decodes `obsV2`; `models.py` adds `SpatialPolicyV2Packed` and
  `PrivilegedCriticV2Packed` (v1 trainer interface, same state-dict keys);
  `train_policy.py --policy-version 2` (BC → optional DAgger → PPO, same logs and checkpoints,
  resume from `bc.pt`/`dagger.pt`); `dagger.py` collects through a new `mix` rollout mode on all
  workers, warm-starts (`--init-checkpoint` or inside `train_policy.py`) and handles v1 and v2.
- `check_artifacts.ts` checks v2 artifacts; `evaluate.ts --spatial-policy` adds `spatial-v2`.
- `retrain_v2.sh` recipe under `tools/ml/runs/phase10-v2/<name>/`, reusing a v1 run's map (and GRU).
- Docs: doc 24 §2.2 and §8, ADR-040 update, roadmap row.

## Verification

- Level 3 (simulator and offline tooling). typecheck (app + tools), lint, 68 critical tests in
  ~0.7 s, `check:phase10` (47 decisions, v1 and v2), `check:ml-bundle`,
  `check_training.py` (diagnostics and the PyTorch checks).
- Smoke: `retrain_v2.sh train` with the record-26 map and GRU and tiny `TRAIN_ARGS` ran end to end
  in 149 s (training 40 s, artifact parity 5e-8, 60 validation missions, 0 fallbacks). A v1
  `train_policy.py` smoke and a v2 `--resume` also passed. PyTorch vs TypeScript logits on six real
  bridge observations matched within 5e-8.
- Full-size timing on this machine (4 workers, 2 threads): PPO iteration of 24 episodes 6–10 s,
  validation check 47 s, DAgger round 27 s, BC 24 episodes 25 s. Estimated full run 1–2 h.

## Not verified

- No real v2 or DAgger training run, so no claim about v2 quality.
- Robot frame vs world frame patch not compared (`--patch-orientation`).
- Nothing on the phone; no app runtime path loads v2 (still ADR-040 default inactive).

## Next steps

1. After a finished v1 `retrain.sh` run: `V1_RUN=tools/ml/runs/phase10/<v1> bash tools/ml/phase10/retrain_v2.sh train <name>`.
2. Read `validation-vs-heuristic.json` and `validation-vs-gru.json` before `test`.
3. S1 ablation (`--no-graph`) and world-frame patch as separate short runs if v2 helps.
