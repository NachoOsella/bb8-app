# 23 — Phase 10 Autonomy: Session Memory, Structural Hypotheses, Candidate Ranking, and HUD

Status: robot-side autonomy and HUD implemented behind an explicit experimental opt-in (**Setup → Phase 10 autonomy (Exp)**, off by default, classic `Explore` fallback). Pure deterministic TypeScript in `app/src/brain/autonomy/`; no real-robot or phone verification yet (§9).

## 1. Overview and Layer Placement

Phase 10 upgrades autonomous exploration from reactive frontier-hopping + high-rotation wall-following into a structured, multi-stage autonomy layer that runs on the same guarded classical behaviors and independent safety stack:

- **`app/src/brain/autonomy/`** (pure, deterministic, no React/BLE/timers/`Date.now()`):
  - `types.ts`: shared contract re-exports (`app/src/shared/phase10.ts`), HUD snapshot types, and `PHASE10_PARAMS`.
  - `SessionMemory.ts`: strictly bounded per-session spatial and localization memory, reset on new map or re-anchor.
  - `StructureHypotheses.ts`: read-only inference of wall line segments, corners, wall gaps, openings, isolated obstacles, and zone completion; never mutates `ChunkedGrid` or blocks A*.
  - `SawtoothTrace.ts`: low-turn sawtooth perimeter-tracing gait informed by doc 22a (E2/E4).
  - `CandidatePlanner.ts`: generates up to 12 concrete, reachable candidates across the 10 `PHASE10_ACTIONS` and ranks them deterministically.
  - `features.ts`: allocation-free builder for the flattened `Float32Array(304)` and `Uint8Array(12)` mask, plus fail-closed `selectPhase10Candidate`.
  - `Phase10Explore.ts`: implements `Behavior` (`name = 'Phase10Explore'`), orchestrating multi-stage exploration, active localization, loop/timeout recovery, budgeted return home, and honest arrival confidence.
- **`app/src/brain/behaviors/`**:
  - `AutonomyController.startExplore({ phase10?: boolean, phase10Decide?: Phase10Decide, phase10BudgetMs?: number })` opts in; omitted or `phase10: false` runs classic `Explore` (or `RlExplore` when `decide` is set).
  - `ReturnHome.dockedByWalls` exposes whether docking finished via two orthogonal home-wall contacts (physical evidence) without altering classic or persistent `ReturnHome`.
- **`app/src/expression/`**, **`app/src/runtime/`**, **`app/src/ui/`**:
  - `Runtime.setPhase10Autonomy(on)` defaults to off on launch. [Model loading](24-training.md) requires both gates and corrected baseline localization.
  - Compatible with **Better localization & return home** (doc 21): `Runtime` forwards `liveMap.localizationState` into `BehaviorContext.localization` and keeps `persistentReturnHome` active.
  - `RuntimeSnapshot.phase10` drives the Map HUD strip, next-target crosshair, Diagnostics block, and meaningful transitions through existing synthesized sounds, LED flashes, and safe gestures (`Expression.ts` / `Personality`).

## 2. Bounded Session Memory (`SessionMemory.ts`)

`SessionMemory` is reset whenever `reset()` is called, the `ChunkedGrid` object identity changes (`syncGrid`), or the user clears the map, loads a room, disconnects, or presses **I'm at home**.

| Store | Bound | Resolution / Key | Purpose |
|---|---|---|---|
| `visits` | 512 cells | 0.25 m × 0.25 m grid | Visit counts and recency (novelty & loop detection); oldest evicted when full |
| `contacts` | 200 entries | Ring buffer | Contact position (m), impact direction (rad), known/soft flags, map consistency |
| `failures` | 64 entries | `(action, target)` within 0.28 m | Attempt counts and cooldowns (`35 s × min(3, count)`) |
| `unexpectedObstacles` | 64 entries | Ring buffer | Contacts hitting previously mapped clearly free cells (`L < tauFree`) |
| `breadcrumbs` | 256 poses | ≥ 0.30 m spacing, confidence ≥ 0.45 | Trusted free-space reverse path for degraded-confidence return home |
| `references` | 48 anchors | Home `(0, 0)`, confirmed walls/corners | Reliable localization anchors (home is never evicted) |
| `zones` | 16 zones | Merge radius 1.4 m | Zone 0 (home) + connected zones added on opening traversal; tracks `pending`/`active`/`complete` |
| `loopWindow` | 24 samples | ≥ 0.15 m pose spacing | Revisit & orbit ratio (`loopRate ∈ [0, 1]`, triggers recovery at `≥ 0.65`) |

Additional tracked quantities:
- `elapsedMs` (ms), `traveledDistanceM` (m), `distanceSinceReferenceM` (m)
- `cumulativeTurnRadians` (rad), `netTurnRadians` (rad), `estimatedTurnDriftDeg` (°)
- `referenceAgeS` (s since last reliable reference verification or corrector wall re-anchor)
- `collisionAgeS` (s since last contact, saturated at 30 s before first contact)
- `contactConsistency` (`[0, 1]` over the latest 20 contacts)
- `localizationConfidence` (`[0, 1]`): blends SLAM confidence and `spread` when SLAM is active; on the baseline mapper, blends `WallLineCorrector` (`active`, `inlierFraction`, `sigmaDeg`, `establishedWalls`) with `contactConsistency`, `referenceAgeS`, `estimatedTurnDriftDeg`, and `unexpectedObstacles`, falling back to conservative odometry-drift decay when the corrector is inactive.

## 3. Structural Hypotheses (`StructureHypotheses.ts`)

Hypotheses are strictly read-only overlays derived from `SessionMemory.recentContacts` and `ChunkedGrid`. They **never** write to `ChunkedGrid`, **never** alter `CostMap`, and **never** block A* routes.

| Hypothesis | Bound | Inference rule | Action consuming it |
|---|---|---|---|
| Wall line segments | 64 | Clusters aligned consistent contacts (spacing 0.05–0.45 m, normal ≤ 22°, lateral ≤ 0.12 m, ≥ 2 contacts); ≥ 3 touches & ≥ 0.25 m promoted to reliable wall references | `TracePerimeter`, `BridgeWallGap`, `ConfirmCorner` |
| Corners | 32 | Intersections of wall segments 65°–115° apart within 0.45 m of endpoints; confirmed when supported on both sides within 0.22 m (promoted to reliable reference) | `ConfirmCorner`, `RecoverLocalization`, `CloseLoop` |
| Wall gaps | 24 | Collinear segments separated by 0.18–1.25 m whose midpoint cell is still unknown (`|L| ≤ 0.15`) | `BridgeWallGap` |
| Openings / doorways | 24 | Collinear gaps (0.30–1.50 m) or free wall ends with ≥ 3–5 unknown cells beyond the outward normal; crossing registers a connected zone | `InvestigateOpening` |
| Isolated obstacles | 24 | Compact 8-connected occupied clusters (2–40 cells, diameter ≤ 0.70 m) not on a long wall, with ≥ 2 free and ≥ 2 unknown cardinal neighbors | `InspectObstacle` |

## 4. Low-Turn Sawtooth Perimeter Gait (`SawtoothTrace.ts`)

Implements the doc 22a (E2/E4) perimeter-first low-rotation gait:

| Parameter | Value | Units | Rationale |
|---|---|---|---|
| `alphaRad` | 25 | ° | Approach angle into wall relative to tangent (doc 22a E4 CEM) |
| `betaRad` | 19 | ° | Forward away angle off wall relative to tangent (no full 90° stop-turn per bump) |
| `awayM` | 0.085 | m | Keeps consecutive contacts ~16–20 cm apart (`≤ MAP_PARAMS.dSeg = 0.25 m`) |
| `approachMaxM` | 0.22 | m | Distance before initiating convex-corner search |
| `cornerSearchStepRad` | 30 | ° | Inward step per 0.14 m around convex corners (exits at 210° or 0.55 m to avoid chair-leg orbiting) |
| `concaveRadiusM` | 0.15 | m | Close inward turn (> 45°) triggers a brief 0.08 m backoff |
| `closureMinM` / `closureWindingRad` | 1.2 m / 330° | m / ° | Marks perimeter closed on lap return (≤ 0.22 m from entry) or winding completion |
| `speed` | 47 (`vMapping`) | 0–255 | Capped by `ctx.maxSpeed` in `AutonomyController` |

## 5. Multi-Stage Execution, Candidate Ranking, and Return Home

### 5.1 Multi-stage progression
`CandidatePlanner` derives one of five stages on each decision:
1. **`perimeter`**: while `!memory.perimeterClosed`, favors `TracePerimeter`, `BridgeWallGap`, and `ConfirmCorner`.
2. **`interior`**: after perimeter closure (or when no perimeter targets remain), favors `ExploreInterior`, `InspectObstacle`, and `InvestigateOpening`.
3. **`revisit`**: when pending connected zones remain, favors `ReturnToZone` and `InvestigateOpening`.
4. **`localization`**: whenever `localizationConfidence < 0.48` or `referenceAgeS ≥ 38 s` after ≥ 2.2 m travel, prioritizes `RecoverLocalization` and `CloseLoop` via reliable references.
5. **`return`**: when `BATTERY_LOW`, remaining conservative budget ≤ 0, or no frontiers/openings/pending zones remain, prioritizes `ReturnHome`.

### 5.2 Action execution summary
Every action runs through guarded behaviors (`GoTo`, `SawtoothTrace`, `ReturnHome`, or bounded low-speed `vApproach` touch ≤ 4.5 s / 0.45 m) with task timeouts (25 s navigation, 45 s trace), 8 s periodic re-evaluation, and loop recovery:
- `TracePerimeter`: immediate `SawtoothTrace` at contact, or `GoTo` wall endpoint + touch → `SawtoothTrace`.
- `InvestigateOpening`: `GoTo` through-point (or a reachable offset still across the opening plane); the estimated trajectory must cross the opening plane within its width and finish at least 12 cm beyond it. A target at the lip is not a crossing candidate. The passage links two zone anchors in a bounded undirected graph.
- `ConfirmCorner`: `GoTo` bisector standoff (0.24 m) + low-speed probe; contact confirms corner and registers a reliable reference.
- `BridgeWallGap`: `GoTo` gap standoff + low-speed probe; contact launches short `SawtoothTrace` (1.5 m cap), a probe with at least 30 cm of travel can suggest a pending zone. Timeout alone cannot confirm a passage.
- `ExploreInterior`: `GoTo` deep frontier probe from `FrontierTracker`.
- `InspectObstacle`: `GoTo` approach beside isolated obstacle + short capped `SawtoothTrace` (2.2 m / 18 s) to map its backside.
- `CloseLoop` / `RecoverLocalization`: `GoTo` reliable reference standoff + low-speed reference touch, refreshing `referenceAgeS` and confidence.
- `ReturnToZone`: `GoTo` the next passage on the minimum-hop path to a pending zone or its anchor. A* checks the route.
- `ReturnHome`: chooses `'direct'` safe A* route home vs `'breadcrumbs'` (reversing `SessionMemory.trustedBreadcrumbs` via guarded `GoTo` waypoints when direct safe A* fails or localization confidence is degraded), then hands off to guarded `ReturnHome`.

### 5.3 Proactive budget reservation and honest arrival confidence

A missing frontier list alone does not mean exploration is complete: the heuristic only assigns its
completion bonus after perimeter closure and when there are no frontiers, openings or pending zones.
The return reserve and low-battery/manual return override still apply independently.
- Default session budget: `240 s` (`phase10BudgetMs` overrideable).
- Conservative return ETA: `routeDistM / 0.20 m/s + 5 s` (or `1.45 × straightHomeDistM / 0.20 m/s + 5 s` if no direct route).
- Required reserve: `1.35 × returnETA + 20 s`. At the next decision after elapsed time reaches `budget - requiredReserve`, only `ReturnHome` is legal. Manual return keeps the active exploration memory and applies the same constraint. The breadcrumb leg does not request fresh exploration decisions.
- **Arrival confidence** (`ArrivalConfidence`, never fakes docking):
  - `'evidence'`: arrived within 0.18 m of home AND (`ReturnHome.dockedByWalls === true`, OR active `WallLineCorrector` with fresh wall re-anchor ≤ 35 s, `inlierFraction ≥ 0.55`, and `contactConsistency ≥ 0.70`, OR SLAM `confidence ≥ 0.72` with `spread ≤ 0.12 m`).
  - `'estimated'`: arrived within 0.18 m of home by odometry without corroborating physical/localization evidence.
  - `'none'`: not arrived or `ReturnHome` failed.

## 6. Feature Vector & Mask Contract (`app/src/shared/phase10.ts`)

`Phase10Decide = (features: Float32Array, mask: Uint8Array) => number` is called on every decision whenever provided (even without trained weights). `features` has length `16 + 12 × 24 = 304`; `mask` has length `12` (`1` = valid candidate, `0` = zero-padded unused slot). Any throw, non-integer, out-of-range, or masked-out return falls back to the highest-heuristic valid candidate.

### 6.1 Global features (`features[0 .. 15]`)

| Index | Name | Raw quantity & units | Normalization formula | Range |
|---:|---|---|---|---|
| 0 | `elapsed` | Elapsed session time (s) | `clamp01(elapsedS / 300)` | `[0, 1]` |
| 1 | `distance` | Traveled distance (m) | `clamp01(traveledDistanceM / 40)` | `[0, 1]` |
| 2 | `homeDistance` | Straight distance to `(0, 0)` (m) | `clamp01(homeDistM / 10)` | `[0, 1]` |
| 3 | `homeSin` | Relative bearing to home (rad) | `sin(wrapRad(atan2(-y, -x) - theta))` | `[-1, 1]` |
| 4 | `homeCos` | Relative bearing to home (rad) | `cos(wrapRad(atan2(-y, -x) - theta))` | `[-1, 1]` |
| 5 | `returnETA` | Conservative return-home ETA (s) | `clamp01(returnEtaS / 60)` | `[0, 1]` |
| 6 | `reserve` | Remaining conservative budget ratio (unitless) | `clamp01((budgetS - elapsedS - requiredReserveS) / (budgetS - 20))` (`0` on low battery) | `[0, 1]` |
| 7 | `confidence` | Corrected localization confidence (unitless) | `clamp01(localizationConfidence)` | `[0, 1]` |
| 8 | `referenceAge` | Time since last reliable reference (s) | `clamp01(referenceAgeS / 60)` | `[0, 1]` |
| 9 | `contactConsistency` | Consistent fraction of last 20 contacts | `clamp01(contactConsistency)` | `[0, 1]` |
| 10 | `loopRate` | Recent revisit/orbit rate (unitless) | `clamp01(loopRate)` | `[0, 1]` |
| 11 | `coverageProgress` | Estimated room/zone completion ratio | `clamp01(coverageProgress)` | `[0, 1]` |
| 12 | `pendingZones` | Count of pending zones (count) | `clamp01(pendingZones / 8)` | `[0, 1]` |
| 13 | `collisionAge` | Time since last contact (s) | `clamp01(collisionAgeS / 30)` | `[0, 1]` |
| 14 | `turnDrift` | Estimated heading drift magnitude (°) | `clamp01(|estimatedTurnDriftDeg| / 45)` | `[0, 1]` |
| 15 | `batteryState` | Discrete battery state observation | `1.0` OK/unknown, `0.15` Low (`3`), `0.0` Critical (`4`) | `[0, 1]` |

### 6.2 Per-candidate features (`features[16 + k × 24 .. 16 + k × 24 + 23]`, `k ∈ 0..11`)

| Offset | Name | Raw quantity & units | Normalization formula | Range |
|---:|---|---|---|---|
| `0..9` | `onehot10` | `PHASE10_ACTIONS` index in exact order (`TracePerimeter`, `InvestigateOpening`, `ConfirmCorner`, `BridgeWallGap`, `ExploreInterior`, `InspectObstacle`, `CloseLoop`, `RecoverLocalization`, `ReturnToZone`, `ReturnHome`) | `1` at `actionIndex`, `0` elsewhere | `{0, 1}` |
| 10 | `distance` | A* route length (or straight distance if immediate) (m) | `clamp01(distanceM / 10)` | `[0, 1]` |
| 11 | `sinBearing` | Relative bearing to target (rad) | `sin(wrapRad(bearingRad - theta))` | `[-1, 1]` |
| 12 | `cosBearing` | Relative bearing to target (rad) | `cos(wrapRad(bearingRad - theta))` | `[-1, 1]` |
| 13 | `expectedArea` | Expected newly revealed area (m²) | `clamp01(expectedAreaM2 / 4)` | `[0, 1]` |
| 14 | `infoGain` | Normalized information gain (unitless) | `clamp01(infoGain)` | `[0, 1]` |
| 15 | `uncertainty` | Target / localization uncertainty (unitless) | `clamp01(uncertainty)` | `[0, 1]` |
| 16 | `travelTime` | Estimated traversal duration (s) | `clamp01(travelTimeS / 60)` | `[0, 1]` |
| 17 | `expectedContacts` | Expected bumps for this candidate (count) | `clamp01(expectedContacts / 10)` | `[0, 1]` |
| 18 | `homeCost` | Conservative return time from target (s) | `clamp01(homeCostS / 60)` | `[0, 1]` |
| 19 | `attempts` | Prior failed attempts near target (count) | `clamp01(attempts / 5)` | `[0, 1]` |
| 20 | `visits` | Prior visits to target's 0.25 m cell (count) | `clamp01(visits / 5)` | `[0, 1]` |
| 21 | `confidence` | Structural / candidate confidence (unitless) | `clamp01(confidence)` | `[0, 1]` |
| 22 | `novelty` | `1 / (1 + 0.65 × visits + 0.9 × attempts)` | `clamp01(novelty)` | `[0, 1]` |
| 23 | `heuristicScore` | Sigmoid-squashed deterministic heuristic utility | `clamp01(1 / (1 + exp(-3.2 × (utility - 0.28))))` | `[0, 1]` |

## 7. Public APIs

- **Brain**: `AutonomyController.startExplore({ phase10: true, phase10Decide?, phase10BudgetMs? })`, `controller.phase10Status`, `controller.phase10Stats`.
- **Runtime**: `runtime.setPhase10Autonomy(on: boolean)`, `RuntimeSnapshot.phase10Autonomy`, `RuntimeSnapshot.phase10`.
- **HUD**:
  - **Setup**: `Phase 10 autonomy (Exp)` toggle (default off).
  - **Map**: compact HUD strip showing current intent (plus `(direct)` / `(breadcrumbs)` during return), confidence %, pending zones, target coordinates, and arrival support (`Home · evidence` vs `Home · estimated`); `MapCanvas` renders `phase10.nextTarget` when active.
  - **Diagnostics**: `Phase 10 autonomy` block showing stage, intent, confidence, budget reserve, pending zones, arrival confidence, loop recoveries, and W/C/O hypothesis counts.
- **Personality cues** (`Expression.ts` / `Personality`): reuses existing synthesized recipes, LED flashes, and safe `nod` gesture (enforcing `idle()` and `roomToMove()`):
  - Opening discovered → `curious` + amber flash
  - Corner confirmed / loop closed / localization recovered → `relief` + blue flash
  - Localization degraded / loop recovery → `confused` + violet flash
  - Proactive return home → `curious` + blue flash
  - Arrived home (`evidence`) → `chirpHappy` + green flash + safe `nod`
  - Arrived home (`estimated`) → `relief` + blue flash (no celebratory `nod`, honestly reflecting lower certainty)

## 8. Safety Invariants

All independent protections remain upstream of Phase 10:
- `AutonomyController` checks `LiftedDetector` and `BATTERY_CRITICAL` before any Phase 10 code executes (immediate `stop` → `idle`).
- `BATTERY_LOW` independently transitions to `ReturnHome`.
- Manual joystick input, `STOP`, Aim, Patrol, disconnect, and `BrainLoop` 500 ms sensor timeout cancel autonomy immediately.
- Every motor output is clamped to `ctx.maxSpeed` and `norm360(headingDeg)` in `AutonomyController.finish()`.

## 9. Verification and Limitations

- **Verified (Level 3)**: critical tests in `app/src/brain/autonomy/phase10.test.ts` (feature/mask contract, invalid callback fallback, replay determinism, hypothesis/occupancy separation, bounded `SessionMemory` reset, independent safety, honest arrival confidence, and forced-return masking), `bun run check:phase10`, `bun run typecheck`, `bun run lint`, `bun test`, `bun run check:sim`, and `bun run check:replay`.
- **Not verified**:
  - Large multi-room held-out simulator evaluation with trained policies.
  - Real phone and BB-8 hardware testing (sawtooth gait traction/slip on real floors, BLE latency on short away legs, impact-direction convention, Hermes CPU timing per decision).
  - Real-world docking accuracy: `'evidence'` arrival relies on two orthogonal wall contacts or active `WallLineCorrector` / SLAM corroboration, whose real-robot calibration remains open (doc 21 §8).
