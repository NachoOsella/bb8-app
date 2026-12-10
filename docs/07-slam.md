# 07 — SLAM: occupancy map with a Rao-Blackwellized particle filter

This is the heart of the project. Everything in this document lives in `brain/map/` and `brain/slam/`, is **pure**, **deterministic with a seed**, and is tested on Linux with the simulator (doc 11).

> **Revision 2 (2026-12-09).** An external review found errors in the first version: free-space likelihood penalized exploration (P1), the motion model made particles move forward when reversing (P2), isolated collisions provided too little information (P3), the initial angle was contradictory (P6), and there were issues in collision marking and copy-on-write (P16). This version fixes them. See ADR-007 (revised) and ADR-018 in doc 01.

## 1. The problem

- **Input:** locator position (x, y in cm), IMU yaw, speed, collisions (with acceleration and axes), sent commands, and active behavior (to identify wall-following collisions).
- **Output:** the most likely robot pose, a 2D occupancy map, and a measure of system confidence.
- **Difficulty:** odometry drifts; collisions are sparse, provide information in only one direction (the obstacle normal), and do not identify what was touched; there is no prior map.

Therefore, estimate the **trajectory and map together** (ADR-007). The plan also includes a **simpler baseline** and an **exit criterion** (§12): if the filter does not clearly outperform it, use the baseline.

## 2. Conventions

- **Map frame:** locator frame at session start from *home* (ADR-009), with the locator configured using `flags = 0` (doc 04 §7.2). The axes match: locator +Y = map +Y.
- **Internal units:** meters and radians.
- **Internal angle θ:** mathematical, counterclockwise from +X. From Sphero heading: `θ = π/2 − heading·π/180`.
- **Initial pose at home:** Sphero heading 0° ⇒ **θ = π/2**. That is, `pose₀ = (0, 0, π/2)`. (The first version incorrectly said `(0, 0, 0)`.)
- **Pose:** `{ x, y, θ }`.
- **Cell:** `(i, j) = (floor(x / res), floor(y / res))`, with default `res = 0.05 m` (ADR-008).
- **Conversions** (cm → m, heading → θ, yaw → θ) happen in one place: `runtime/adapters.ts` (doc 02). `brain/` receives internal values only.

### 2.1 IMU yaw

- `spherov2` documents the yaw range as −179…180 degrees. VERIFIED.
- **Yaw increases counterclockwise**, like θ and opposite to Sphero headings, so `YAW_SIGN = +1` (`shared/angles.ts`; R9 in doc 15):
  `θ_odo = π/2 + YAW_SIGN · (yaw − yaw₀) · π/180`, where `yaw₀` is the yaw read at *home*.
- Evidence: in a real `BB-533B` session (2026-12-10, n = 240 moving samples), `yaw + heading` had a median of −3.0° (median absolute value 6.0°), and the locator course agreed with the heading (median 0.3°). A right turn lowers yaw.
- The simulator generates yaw with the same constant.

## 3. Representation

### 3.1 Particle

```ts
type Particle = {
  id: number;            // unique; changes when a copy is created during resampling
  pose: Pose;            // current hypothesis
  scale: number;         // locator scale factor (≈ 1), part of state
  logWeight: number;     // log weight (avoids underflow)
  map: ChunkedGrid;      // private map, copy-on-write
  wallTrace?: WallTrace; // latest wall-follow contact, for building segments (§5.3)
};
```

### 3.2 Chunked grid with copy-on-write by owner

- The world is divided into **16 × 16 cell chunks** (80 × 80 cm at 5 cm/cell).
- Each chunk is an `Int8Array(256)` with **quantized log-odds**: `L_real = value / 16` (range ±7.9), clamped to `[Lmin, Lmax]`.
- `ChunkedGrid` = `Map<chunkKey, Chunk>`; nonexistent chunks are "unknown" (`L = 0`). The map grows only where the robot travels.
- **Copy-on-write without reference counters:** each chunk stores `ownerId`. A particle writes to a chunk only if `chunk.ownerId === particle.id`; otherwise it **copies** the chunk, assigns its own `id`, and replaces the reference in its map. During resampling, copies get new `id`s, so all their chunks become "foreign" and are copied on first write. Chunks no longer referenced are released by the JS garbage collector. (The first version used manual `refCount`, fragile in JS because there are no destructors.)

Memory: a 5 × 5 m room = 7 × 7 = 49 chunks × 256 bytes ≈ 12.5 KB per complete map; × 150 particles ≈ 1.9 MB worst case, and much less with shared chunks.

### 3.3 Log-odds

For each cell, `L = log(p / (1 − p))`. Updating with an observation means adding: `L ← clamp(L + ΔL)`. `L = 0` means unknown (`p = 0.5`). Thresholds:

| Threshold | Value | Meaning |
|---|---|---|
| `τ_occ` | +0.5 | "probably occupied" (for likelihoods) |
| `τ_free` | −1.0 | "confidently free" |
| `τ_block` | +1.0 | blocked for planning (doc 08) |

## 4. Motion model (vector-based)

The first version used the **magnitude** of displacement (`Δd ≥ 0`), which moved particles forward when the robot reversed or bounced and inflated distance due to 1 cm quantization. This version uses the **displacement vector**.

### 4.1 Input per tick

```
Δ_loc = (x₂ − x₁, y₂ − y₁)          locator vector, in m (map frame at home)
θ_odo₁, θ_odo₂                       heading from IMU (§2.1)
Δθ = wrap(θ_odo₂ − θ_odo₁)
```

Since `x₂ − x₁` is added tick by tick, the vector sum is exactly `x_n − x₀`: 1 cm quantization **does not accumulate**.

### 4.2 Sampling per particle

The locator vector is expressed in the frame "according to odometry." Each particle believes the robot faces `pose.θ`, not `θ_odo`, so rotate it by their difference:

```
δ = pose.θ − θ_odo₁                              (difference between this hypothesis and odometry)
v = R(δ) · Δ_loc                                 (displacement according to this particle)
‖v‖ = d ;  û = v / d ;  n̂ = perpendicular to û

v̂ = scale · v
    + û · N(0, k_along · d)                      (along-track noise; variance ∝ distance)
    + n̂ · N(0, k_cross · d)                      (lateral noise, slip)
θ̂ = Δθ + N(0, k_rot · |Δθ| + k_rotd · d)        (variances, not standard deviations)

pose.x += v̂.x ;  pose.y += v̂.y ;  pose.θ = wrap(pose.θ + θ̂)
scale = clamp(scale + N(0, k_scale · d), 0.7, 1.3)   (slow random walk)
```

Properties:

- **Reverse, bounce, and lateral slip** are preserved: the vector can point backward or sideways.
- **Variances proportional to distance** (standard deviations ∝ √d): total noise does not depend on tick frequency.
- **Scale is part of the state**: models a systematically slippery floor (for example, tile) rather than independent noise that averages to zero.
- **Robot still** (`d < 0.5 cm` and `|Δθ| < 1°`): no noise is applied.
- **After a collision** (300 ms) and when measured speed differs from the nominal commanded speed by more than `slipSpeedMismatchMps`: multiply `k_along` and `k_cross` by `k_slip` (pushing against a wall makes the locator "believe" it moved forward).

## 5. Observation models

For each particle, first **weight** it using its current map, then **update** the map.

### 5.1 Traversed free space

The robot occupies a disc of radius `r_robot ≈ 0.035 m` (measure, doc 03).

**New cells only:** `S_new = disc(pose_t) \ disc(pose_{t−1})`. The first version counted the entire disc on every tick, so at low speed the same cell was counted about five times.

**Weight — only penalize entering cells the map believes are occupied:**

```
for each cell c in S_new:
  if L(c) > τ_occ:  log w += log(ε_f + (1 − ε_f) · (1 − p_occ(c)))
  else:              (no effect)
```

Unknown and free cells are **neutral**. The first version assigned them a cost (an unknown cell subtracted −0.64), so the filter penalized exploration and "sucked" the particle cloud toward already visited areas even with perfect odometry.

**Map:** `L += l_free` for each cell in `S_new`.

### 5.2 Collision

When a `CollisionEvent` arrives (and is not marked `duringAnimation`, doc 10):

1. **Impact direction in the robot frame**, `φ`: direction of recent motion according to the odometry vector over the last 300 ms (0 if moving forward, π if reversing, intermediate if slipping). If the acceleration sign has been verified (Q5), refine using `φ_acc` with weight `w_acc`.
2. **Direction in the map:** `ψ = pose.θ + φ`; `ê = (cos ψ, sin ψ)`.
3. **Contact point:** `c = pose.xy + (r_robot + δ) · ê`, with `δ ≈ 0.01 m`.
4. **Free first, occupied second:**
   - Mark the robot's disc cells free (the robot was there).
   - Add `l_occ · g(cell)` **only to cells in front of the tangent plane and outside the robot's own footprint disc**: `(cell_center − pose.xy) · ê > r_robot − res/2` and `‖cell_center − pose.xy‖ > r_robot`. `g` is an anisotropic Gaussian centered at `c`: `σ_∥ ≈ 0.03 m` along `ê`, `σ_⊥ ≈ 0.05 m` perpendicular to it.
   - (The first version marked the impact and then partially erased it when marking free; it also contaminated the robot's own cell. Excluding the `r_robot` footprint ensures the collision Gaussian never contradicts the disc-free update on cells whose centers sit between `r_robot − res/2` and `r_robot`.)
5. **Weight** (calculated before step 4, using the previous map):

```
if L(contact cell) < τ_free:                p = ε_b                       (collision where "there is definitely nothing": bad hypothesis)
else, d = distance to nearest cell with L > τ_occ, searching up to R_search:
   if found:                                p = p_u + (1 − p_u) · exp(−d² / 2σ_h²)
   if not found (unknown area):             p = p_u
log w += log p
```

With `ε_b = 0.05`, `p_u = 0.3`: a collision exactly on a known obstacle weighs ~3.3 times more than one in unknown space, while one in "confidently free" space weighs 6 times less. This is much more informative than the earlier version (ratio 1.44).

### 5.3 Wall segments (wall following)

This is the main improvement to observability: an isolated collision constrains pose in one direction, but a continuous wall constrains it much more.

During `WallFollow` (doc 08 §3), each particle stores the last contact point and the side being followed. When the next collision on the same wall arrives:

- if the distance between the two contacts (in that particle's frame) is ≤ `d_seg` (0.25 m),
- rasterize the segment between them using `l_seg · g_⊥` (Gaussian only in the direction perpendicular to the segment, `σ_⊥ = 0.03 m`).

Thus the next collision against the same wall finds occupied cells nearby even if it does not land exactly on a previous contact. Accepted risk: at convex corners the segment "cuts" the corner by a few centimeters; short `d_seg` limits this.

### 5.4 "Soft collision" (heuristic, Phase 6)

If commanded to move forward at speed > v_min and measured speed is ≈ 0 for more than 400 ms without a recorded collision (curtain, thick carpet, soft object), treat it as a collision with reduced `l_occ`. Disable during animations and for the first 500 ms after a command change (acceleration).

### 5.5 Re-anchor at home

Two high-confidence observation sources:

- **"I'm at home" button** (doc 09): user confirms they placed the robot at home. Set all particles to `pose₀` with small noise (`σ = 1 cm`, `1°`); each keeps its map. Particles whose maps are consistent with reality gain weight on subsequent collisions.
- **`ReturnHome` finishes by touching the home walls** (doc 08): process this as two collisions against walls that should be at known positions in the initial map; use the same likelihood as §5.2.

## 6. Resampling

- Normalize weights in log space (subtract the maximum before exponentiating).
- **N_eff = 1 / Σ wᵢ²**. Resample only if `N_eff < N/2`.
- Method: **systematic resampling**, O(N). Copies receive new `id`s (§3.2).
- After resampling, all weights return to `1/N`.
- **Anti-depletion:** if fewer than `N/5` distinct particles remain, apply *roughening* (small noise in pose and scale) to copies.

## 7. Per-tick outputs

```ts
type SlamOutput = {
  bestParticleId: number;        // with hysteresis (§7.1)
  bestPose: Pose;
  meanPose: Pose;                // weighted mean (circular mean for θ)
  spread: { posM: number; angRad: number };
  confidence: number;            // 0..1
  map: MapExport;                // see doc 09: chunks with revision, fullRefresh if best particle changed
  particles: Array<{ x: number; y: number; w: number }>; // subsampled, for debugging
  events: SlamEvent[];
};
```

**As built:** `ParticleFilter.step()` returns `SlamOutput` without copying map chunks on every tick (`map` is fetched separately). Callers export chunks on demand via `filter.exportMapSnapshot(cache, forceFullRefresh)` using an explicit `{ sourceParticleId, revisions }` cache; the filter forces `fullRefresh = true` whenever the selected particle changes or the cache cannot be incrementally reconciled, without mutating the caller's cache state.

### 7.1 Best-particle hysteresis

Switch the "best" particle only if the new one exceeds its weight by a factor of `h ≈ 1.5`. On a switch, report it (`fullRefresh`) so the UI redraws the whole map instead of mixing chunks from two particles (doc 09).

### 7.2 Semantic events

| Event | Condition | Use |
|---|---|---|
| `NewObstacle` | Collision in an area unknown to the best particle | "discovery" sound |
| `KnownObstacleHit` | Collision within 5 cm of a cell with L > τ_occ | "I found my position" |
| `Lost` | `spread.posM > 0.25 m` or low mean likelihood for 5 s | confused mood; `Relocalize` |
| `Relocalized` | After `Lost`, `spread` falls below threshold | relief sound |
| `Reanchored` | Home button or `ReturnHome` completed | diagnostic |
| `Resampled` | Resampling occurred | diagnostic |

## 8. Tick pseudocode

```
function slamStep(state, input, rng):
  odo = odometryDelta(state.lastOdometry, input.odometry)        # vector + Δθ
  for p in particles:
    prev = p.pose
    p.pose, p.scale = sampleMotion(p, odo, noiseFor(input), rng)
    newCells = disc(p.pose) \ disc(prev)
    p.logWeight += freeSpaceLogLik(p.map, newCells)              # penalizes only L > τ_occ
    for c in input.collisions (not duringAnimation):
      p.logWeight += bumpLogLik(p.map, contactPoint(p, c))        # using previous map
    p.map.markFree(newCells)
    for c in input.collisions (not duringAnimation):
      p.map.markFree(disc(p.pose))
      p.map.markHitAheadOfTangent(p.pose, c)
      if c.fromWallFollow: maybeAddSegment(p, c)
  if input.reanchor: reanchorAll(particles, rng)
  normalize(particles)
  if neff(particles) < N/2: particles = systematicResample(particles, rng); roughenIfNeeded(rng)
  return outputs(particles, state.best, input.nowMs)
```

## 9. Initial parameters

All in `brain/slam/params.ts` (tune with simulator and replay):

| Parameter | Value | Note |
|---|---|---|
| `N` (particles) | 150 | Adjust based on measured CPU time |
| `res` | 0.05 m | ADR-008 |
| `r_robot` | 0.035 m | Measure |
| `l_free` | −0.4 | Per new cell |
| `l_occ` | +1.2 | Collision Gaussian peak |
| `l_seg` | +0.6 | Wall segments |
| `Lmin`, `Lmax` | −4, +4 | Clamp |
| `τ_occ`, `τ_free`, `τ_block` | +0.5; −1; +1 | §3.3 |
| `ε_f` | 0.05 | Free-space likelihood on occupied cells |
| `ε_b`, `p_u` | 0.05; 0.3 | Collision likelihood |
| `σ_h`, `R_search` | 0.03 m; 0.15 m | Collision likelihood |
| `σ_∥`, `σ_⊥` | 0.03 m; 0.05 m | Collision Gaussian |
| `d_seg` | 0.25 m | Segments |
| `k_along`, `k_cross` | 0.004 m; 0.002 m | Variance per meter traveled |
| `k_rot`, `k_rotd` | 0.02 rad; 0.01 rad²/m | Angular variances |
| `k_scale` | 0.0005 /m | Scale random walk |
| Initial scale | N(1; 0.05²) | Per particle |
| `k_slip` | 3 | After collision or slip |
| `slipSpeedMismatchMps` | 0.25 m/s | Against `MPS_PER_SPEED_UNIT` = 0.0053 m/s per `roll` unit. On `BB-533B` (2026-12-10) the earlier 0.1 and 0.0045 called 69% of driving a slip; these call 24%, nearly all of it stalls against walls and starts. Note: at autonomy mapping speed (`vMapping = 47`, ~0.249 m/s) or `vApproach = 34`, a stall cannot exceed 0.25 m/s; switch to a relative threshold when SLAM is re-evaluated |
| `h` | 1.5 | Hysteresis |

## 10. Persistence and relocalization (Phase 7)

- **Save:** the live mapper's grid (the best particle's under SLAM) as a dense log-odds grid + metadata (resolution, origin, date, `roomId`, format version, checksum). Format and storage in ADR-026 and `brain/map/roomMap.ts`.
- **Load and continue:** only from *home*: the pose starts at `pose₀ = (0, 0, π/2)` with the loaded map (shared copy-on-write by every particle under SLAM). Always start from home; global relocalization without home is out of scope.
- **Gradual forgetting:** when loading, multiply L by `γ = 0.98^days` since the map was saved.
- **Simulator check:** `bun tools/checkSim.ts --rooms` saves a 4-minute Explore map, loads it a day later and explores again from home. With home placed exactly, the combined map keeps day 1's coverage and precision in `box-center`, `l-shape` and `cluttered`; with home 2 cm and 2° off it is shown for comparison and loses precision in `cluttered` (0.72 → 0.44).

## 11. Computational cost

Per tick (10 Hz) with N = 150: sampling (150 operations), new disc cells (~3–8 per particle, ≈ 1,000 accesses), occasional collisions (~50 cells per particle + search in `R_search`). On the order of **tens of thousands of simple operations per second**. Measured in Bun on Linux (`bun tools/checkSim.ts --exit-check`): **~0.073 ms/tick** (`N = 150`) vs ~0.0007 ms/tick for the baseline. Phone latency remains to be measured.

## 12. Baseline and exit criterion

The **baseline** (Phase 3) is a single occupancy map built from raw odometry, using the same models from §5 (without particles) and home re-anchoring from §5.5 (the baseline resets pose there).

**Exit criterion in Phase 5:** adopt the filter only if, compared with the baseline:

- in the simulator with realistic noise (scenarios `box-center`, `l-shape`, `cluttered`, 20 seeds each), it reduces **ATE by at least 25%** and does not reduce occupancy accuracy, and
- in at least 3 real sessions, the map looks visibly more consistent (human review in the viewer).

If this is not met after a bounded period (for example, 4 weeks of work in Phase 5), record an ADR, use the baseline with frequent re-anchoring, and continue to Phase 6. The filter can be revisited later.

**Phase 5 status (2026-12-10, ADR-021):** Across the 60-run simulator exit suite (`bun tools/checkSim.ts --exit-check`, 60 s Patrol, after the 0.0053 m/s speed calibration), the filter with §9 defaults scored **1.119 m** best-particle ATE (**0.427 m** posterior-mean ATE) vs **0.324 m** baseline (`−245.6%`) and lower occupancy precision/recall, and the 3 real-session reviews are still open. Per **ADR-021**, live mapping remains on `BaselineMapper` by default while `ParticleFilter` stays available in replay, benchmarks, and opt-in `RuntimeOptions.mapper = 'slam'` for re-evaluation after Phase 2 odometry calibration and Phase 6 `WallFollow`/`ReturnHome`.

## 13. How to test

1. **Critical tests in `bun test`** (doc 12 policy):
   - copy-on-write: writing to one particle's map does not change another particle's map when they shared chunks;
   - resampling: expected proportions with known weights and a fixed seed;
   - determinism: short synthetic session + seed → same `bestPose` and map in two runs;
   - **no bias in empty space:** perfect odometry, a straight 2 m path and another parallel path 10 cm away, no collisions → particle mean stays < 1 cm from ground truth and there are no resampling events. (This test would have detected P1.)
2. **Simulator scenarios** (`bun run check:sim`, opt-in) with known ground-truth map; metrics:
   - **ATE:** RMSE between estimated and true trajectory.
   - **Occupancy precision/recall** over cells with |L| > 1, against the ground-truth map dilated by 1 cell.
   - **Calibration:** fraction of time actual error is less than 2 × `spread.posM`.
   - Always compare against the baseline (§12).
3. **Regression** (`bun run check:replay`, opt-in): real sessions + fixed seed → approved snapshot.

## 14. Known risks

| Risk | Symptom | Mitigation |
|---|---|---|
| Sparse information | Spread grows between collisions | Wall following with segments (§5.3), low speed, re-anchor at home, exit criterion (§12) |
| Particle depletion | All particles are identical and wrong | Resample only when N_eff is low; *roughening*; N = 150 |
| Symmetric ambiguity | Jumps between two hypotheses | Report low confidence; fixed home |
| False collisions (head, rugs) | Ghost obstacles | `Dead` time, likelihood with ε_b, suppress during animations; tactile detector is a later idea, not Phase 9 (doc 13) |
| Pushing objects | Object moves | Clamp L to ±4; gradual forgetting |
| Systematic slip | Biased scale | `scale` in particle state |
| Wrong yaw sign | Mirrored θ | Resolved: `YAW_SIGN = +1` (R9), guarded by a test in `shared/angles.test.ts` |

## Further reading

- Thrun, Burgard, Fox — *Probabilistic Robotics* (2005): chapters 4 (particle filters), 5 (motion models), 6 (*likelihood fields*), 9 (occupancy maps), 13 (FastSLAM).
- Montemerlo et al. — *FastSLAM* (2002).
- Grisetti, Stachniss, Burgard — *Improved Techniques for Grid Mapping with Rao-Blackwellized Particle Filters*, IEEE T-RO (2007).
