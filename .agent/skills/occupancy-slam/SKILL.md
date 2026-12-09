---
name: occupancy-slam
description: Implement, tune, or debug robot SLAM (chunked occupancy map with copy-on-write by owner, Rao-Blackwellized particle filter with vector motion model, free-space and collision likelihoods, wall segments, home re-anchoring, resampling, baseline, and exit criterion). Use when working on app/src/brain/map/ or app/src/brain/slam/, or analyzing session maps.
metadata:
  project: bb8-app
  docs: docs/07-slam.md, docs/11-session-recording-replay.md
---

# Collision-based SLAM

Full design is in [`docs/07-slam.md`](../../../docs/07-slam.md) (revision 2). This skill is the work procedure.

## Non-negotiable rules

1. **Pure and deterministic:** no `Math.random()` or `Date.now()`. Pass a seeded RNG and `nowMs` as parameters.
2. **Internal units:** meters and radians; θ counterclockwise from +X. **Home = (0, 0, π/2)**. Convert only in `runtime/adapters.ts` (including `YAW_SIGN`, doc 07 §2.1).
3. **Vector motion:** use the locator vector rotated by `pose.θ − θ_odo`, never its magnitude (using magnitude makes particles move forward when the robot reverses).
4. **Free space:** only new cells in the disc, and the weight only penalizes cells with `L > τ_occ`. Unknown and free are neutral (otherwise the filter penalizes exploration).
5. **Collision:** first mark the robot's disc free, then mark occupied only ahead of the tangent plane. Calculate the weight using the **previous** map.
6. **Copy-on-write by `ownerId`**, without reference counters.
7. **Parameters belong in `params.ts`**, never hardcoded.

## Implementation order

1. `shared/rng.ts`, angles (`wrap`, `norm360`, circular mean).
2. `map/ChunkedGrid.ts` (keys with negative coordinates, quantization, copy-on-write by owner).
3. `map/raster.ts`: new cells of a disc between two poses; anisotropic Gaussian cut off at the tangent plane; segment with perpendicular Gaussian.
4. **Baseline** (Phase 3): a single map using raw odometry with the same models, and re-anchoring. Compare everything against it.
5. `slam/motion.ts`, `slam/observations.ts`, `slam/segments.ts`, `slam/resample.ts`.
6. `slam/ParticleFilter.ts` (tick from doc 07 §8), outputs, and events.

## Tests (critical only, doc 12)

- Copy-on-write does not affect another particle.
- Resampling with known weights and a fixed seed.
- Determinism of a short synthetic session.
- **No bias in empty space** (doc 07 §13).

Nothing else in `bun test`. Validate the rest with `bun run check:sim` and `bun run check:replay`, always comparing against the baseline and inspecting the result in the viewer (`tools/viewer/`).

## Exit criterion

If, after ~4 weeks in Phase 5, the filter does not reduce ATE by ≥ 25% compared with the baseline in the simulator and does not look more consistent in 3 real sessions: write an ADR (skill `docs-and-adr`) and continue with the baseline. Do not tune parameters indefinitely.

## Parameter tuning

1. Change one parameter at a time.
2. Run `check:sim` with ≥ 20 seeds per scenario; report the mean and worst case alongside the baseline.
3. Confirm with at least 2 real sessions.
4. Record it in the journal; if a default changes, update the table in doc 07 §9.

## Diagnosis

| Symptom | Check first |
|---|---|
| Particle cloud drifts toward visited areas without collisions | Are unknown cells penalized or repeated cells counted? (rule 4) |
| Pose advances when reversing or bouncing | Is magnitude used instead of the vector? (rule 3) |
| Map rotated 90° or mirrored | Initial pose (π/2) and `YAW_SIGN` |
| Map "bends" at corners | Angular noise (`k_rot`, `k_rotd`); yaw quality |
| All particles are identical and wrong | N_eff threshold; *roughening* |
| Ghost obstacles | False collisions (head, rugs); are `duringAnimation` collisions filtered? |
| Spread grows without limit | Too few collisions: check wall following and segments (doc 08) |
| Slow on the phone | Measure with replay; reduce N; inspect disc rasterization |

## What not to do

- Do not add ML to this layer (ADR-011).
- Do not "fix" one specific session by reducing noise: that is overfitting.
