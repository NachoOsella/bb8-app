---
name: ml-map-exploration
description: Design, train, evaluate, or integrate the Phase 9 synthetic map-completion model and Active SLAM exploration policy. Enforce offline Python/PyTorch training under tools/ml/, pure deterministic TypeScript inference in app/src/brain/ml/, model artifact/version contracts, measured classical baselines, and safe RL high-level actions. Use for docs/18-ml-map-exploration.md or any Phase 9 ML task.
metadata:
  project: bb8-app
  docs: docs/18-ml-map-exploration.md, docs/01-decisions.md, docs/02-architecture.md, docs/08-exploration-navigation.md
---

# ML map completion and exploration

The design and activation gates are in [`docs/18-ml-map-exploration.md`](../../../docs/18-ml-map-exploration.md). This skill describes how to work within those boundaries.

## Non-negotiable boundaries

1. **No ML runtime in the app:** no Python, PyTorch, TFLite, ONNX Runtime, or native ML library under `app/`.
2. Python/PyTorch is used only to train and export models under `tools/ml/`. Dataset generation, simulation episodes, replay, and evaluation run in TypeScript/Bun workers.
3. Runtime inference lives in `app/src/brain/ml/`, pure TypeScript, deterministic, no external dependencies, and imports only `shared/`.
4. Export Float32 tensors as `weights.bin` plus `manifest.json` with model/format/feature versions, tensor shapes/offsets, and SHA-256. Check the model-package size against the ~500 KB design budget; measure rather than assume.
5. Do not allocate in the forward pass. Build fixed workspace buffers once and reuse them.
6. Do not alter confirmed map cells with predictions. Predicted occupancy is a separate map layer and can only add soft A* cost, and only when the manifest's `gates.sim` and `gates.real` both passed (ADR-028); it never blocks a route.
7. RL emits high-level actions only. Existing `GoTo`, `WallFollow`, `Relocalize`, and `ReturnHome` execute them under the existing safety limits. Never issue motor commands from a policy.
8. Keep classical `Explore` as default/fallback. Do not activate either model (soft cost, RL as default) unless it beats the classical alternative on both held-out simulator evaluation and real-session evaluation. Until then the 9A prediction is a display-only overlay and RL an opt-in switch (ADR-028). Never mark `gates.real` passed without real-room or real-session evidence.
9. Phase 9 runs on the live map of whichever mapper is running, `BaselineMapper` by default (ADR-021, re-plan in ADR-028); data, rollouts and evaluations use it. RL needs a validated 9A model because its observation includes the prediction. After any export or manifest edit, run `bun tools/ml/bundle.ts` (CI checks it with `--check`).
10. CPU-only training is mandatory; Intel Arc is optional. Do not rely on `intel_extension_for_pytorch`; check current vendor/PyTorch docs before updating accelerator guidance.

## Work sequence

1. Read the feature tensors, action schema, artifact format, and activation criteria in doc 18 before changing an interface.
2. Check Phase 5/6 readiness and existing classical baselines. If prerequisites or real ground-truth evaluation data are missing, record the gap instead of weakening the gate.
3. Keep the simulator and SLAM in TypeScript. Keep offline training, dataset manifests, PPO, and export tooling under `tools/ml/`.
4. Version feature layout, normalization, action list, reward configuration, and rollout buffer independently. Reject mismatched model or buffer versions.
5. Run the one critical `brain/ml` test from doc 12: compare exported reference vectors from PyTorch within relative tolerance ~1e-4 and verify repeatability. Do not add a broad ML unit-test suite.
6. Evaluate each candidate against its named classical baseline on held-out simulated rooms and real sessions. Record model hash, data/split version, seeds, metric confidence, CPU/GPU environment, model bytes, workspace, and measured inference latency.
7. Leave the model disabled if either simulator or real gate fails, data are inconclusive, or safety checks are bypassed. Update doc 18, the roadmap, open questions, and journal with the evidence.

## PPO rollout protocol review

When working on `tools/ml/rl/`, verify each complete-episode buffer includes its schema, feature/action/reward versions, frozen policy hash/version, deterministic episode seed, scenario ID, array dtypes/shapes/offsets, and the full sequence of observations/actions/rewards/log-probabilities/termination flags. Keep Python↔Bun communication at job/episode boundaries, not per simulation step.
