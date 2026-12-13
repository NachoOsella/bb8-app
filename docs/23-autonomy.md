# 23 — Phase 10 Autonomy: Session Memory, Structural Hypotheses, Candidate Ranking, and HUD

Status: robot-side autonomy and HUD implemented behind an explicit experimental opt-in (**Menu → Experimental → Smarter exploring**, off by default, classic `Explore` fallback). Phase 11 planner modules (§10, ADR-034–ADR-039) run inside the same opt-in. Pure deterministic TypeScript in `app/src/brain/autonomy/`; no real-robot or phone verification yet (§9).

## 1. Overview and Layer Placement

Phase 10 upgrades autonomous exploration from reactive frontier-hopping + high-rotation wall-following into a structured, multi-stage autonomy layer that runs on the same guarded classical behaviors and independent safety stack:

- **`app/src/brain/autonomy/`** (pure, deterministic, no React/BLE/timers/`Date.now()`):
  - `types.ts`: shared contract re-exports (`app/src/shared/phase10.ts`), HUD snapshot types, and `PHASE10_PARAMS`.
  - `SessionMemory.ts`: strictly bounded per-session spatial and localization memory, reset on new map or re-anchor.
  - `StructureHypotheses.ts`: read-only inference of wall line segments, corners, wall gaps, openings, isolated obstacles, and zone completion; never mutates `ChunkedGrid` or blocks A*.
  - `SawtoothTrace.ts`: low-turn sawtooth perimeter-tracing gait informed by doc 22a (E2/E4).
  - `CandidatePlanner.ts`: generates up to 32 raw proposals across the 10 `PHASE10_ACTIONS`, gates them for safety and budget, scores them and keeps 12 slots (§10.2).
  - `HomeRoutePlan.ts`, `Lookahead.ts`, `PassageTracker.ts`, `ZoneGraph.ts`, `LoopClosure.ts`, `RecoveryLadder.ts`, `GeometryHints.ts`: Phase 11 modules (§10).
  - `features.ts`: allocation-free builder for the flattened `Float32Array(304)` and `Uint8Array(12)` mask, plus fail-closed `selectPhase10Candidate`.
  - `Phase10Explore.ts`: implements `Behavior` (`name = 'Phase10Explore'`), orchestrating multi-stage exploration, active localization, loop/timeout recovery, budgeted return home, and honest arrival confidence.
- **`app/src/brain/behaviors/`**:
  - `AutonomyController.startExplore({ phase10?: boolean, phase10Decide?: Phase10Decide, phase10BudgetMs?: number })` opts in; omitted or `phase10: false` runs classic `Explore` (or `RlExplore` when `decide` is set).
  - `ReturnHome.dockedByWalls` exposes whether docking finished via two orthogonal home-wall contacts (physical evidence) without altering classic or persistent `ReturnHome`.
- **`app/src/expression/`**, **`app/src/runtime/`**, **`app/src/ui/`**:
  - `Runtime.setPhase10Autonomy(on)` defaults to off on launch. [Model loading](24-training.md) requires both gates and corrected baseline localization.
  - Compatible with **Better localization & return home** (doc 21): `Runtime` forwards `liveMap.localizationState` into `BehaviorContext.localization` and keeps `persistentReturnHome` active.
  - `RuntimeSnapshot.phase10` drives the Map's HUD card, Drive's task card, the next-target crosshair, Diagnostics block, and meaningful transitions through existing synthesized sounds, LED flashes, and safe gestures (`Expression.ts` / `Personality`).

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
| `zones` | 16 zones, 64 passages | `ZoneGraph` + `PassageTracker` (§10.3) | Home zone + connected zones registered on a geometric passage crossing; several passages per zone pair |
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

### 4.1 Assumed walls (ADR-050)

`assumedWalls.ts` (`ASSUMED_WALL_PARAMS`, on whenever Phase 10 runs) changes the gait above on straight walls:

- The first stride after a new touch is `firstStrideM` 0.4 m at `strideBetaRad` 7° (convex corners keep `awayM`), so the second touch lands well along the wall.
- Two touches that look like one wall (`sameWall`: 0.08–1.6 m apart, impact directions within 25°, chord along the wall) make `assumeWall` write a straight wall through them into occupancy, two cells thick at log-odds 0.75, extended up to 1.2 m past each touch until a driven-over cell or another wall. The trace then ends as succeeded. One pass of the robot over free floor clears an assumed cell.
- `CandidatePlanner` drops targets on or behind an assumed wall (`blockedByAssumed`, as `unreachable`), traces the other way or not at all when 30 % or more of the wall ahead is already mapped (`mappedAheadFraction`), skips `needsLocalization`, and starts every route from `routeStart` (the nearest passable cell when the pose cell became a wall).
- Unlike the structure hypotheses (§3), assumed walls are occupancy, because frontiers, trace targets and A* read occupancy.

Simulated, 12 seeds of a 3 × 3 m room with a table and chairs: bumps 50.4 → 28.5 per mission, gap between touches 0.30 → 0.70 m, coverage 38 % → 64 %, home 12/12 → 11/12. Not checked on the robot.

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
- `InvestigateOpening`: `GoTo` through-point (or a reachable offset still across the opening plane); the estimated trajectory must cross the opening plane within its width and finish at least 12 cm beyond it. A target at the lip is not a crossing candidate. `PassageTracker` records the crossing from the pose whatever the active action (§10.3).
- `ConfirmCorner`: `GoTo` bisector standoff (0.24 m) + low-speed probe; contact confirms corner and registers a reliable reference.
- `BridgeWallGap`: `GoTo` gap standoff + low-speed probe; contact launches short `SawtoothTrace` (1.5 m cap), a probe with at least 30 cm of travel can suggest a pending zone. Timeout alone cannot confirm a passage.
- `ExploreInterior`: `GoTo` deep frontier probe from `FrontierTracker`.
- `InspectObstacle`: `GoTo` approach beside isolated obstacle + short capped `SawtoothTrace` (2.2 m / 18 s) to map its backside.
- `CloseLoop` / `RecoverLocalization`: `GoTo` reliable reference standoff + low-speed reference touch, refreshing `referenceAgeS` and confidence.
- `ReturnToZone`: `GoTo` the next passage on the weighted Dijkstra passage chain to a pending zone. A* checks the route.
- `ReturnHome`: executes the legs of the unified `HomePlan` (§10.1) through guarded `GoTo`, rebuilding at most twice, then hands off to guarded `ReturnHome` for docking. Phase 11 requests
  `preciseDock` (4 cm estimated radius, also on fallback). Classic and frozen Phase 10 keep
  6 cm. The 10 s docking timeout, speed check and two-wall completion still apply. The HUD shows `(direct)` for `known`/`graph`/`relaxed` plans and `(breadcrumbs)` for `trail` plans.

### 5.3 Proactive budget reservation and honest arrival confidence

A missing frontier list alone does not mean exploration is complete: the heuristic only assigns its
completion bonus after perimeter closure and when there are no frontiers, openings or pending zones.
The return reserve and low-battery/manual return override still apply independently.
- Default session budget: `240 s` (`phase10BudgetMs` overrideable).
- Required reserve: the `upperS` of the unified `HomePlan` (§10.1). If no plan is found, a fallback `(1.45 × straightHomeDistM / 0.20 m/s + 8 s) × 1.65 + 20 s` is used and never presented as a verified route.
- At the next decision after elapsed time reaches `budget - requiredReserve`, only `ReturnHome` is legal. Each other candidate is also dropped when its travel time plus the return upper bound from its target exceeds the remaining budget. Manual return keeps the active exploration memory and applies the same constraint.
- **Arrival confidence** (`classifyArrivalHonesty` in `LoopClosure.ts`, never fakes docking or promotes `none`):
  - `'evidence'`: within the 0.18 m home zone AND wall docking (`ReturnHome.dockedByWalls`), independent physical evidence (active `WallLineCorrector` with a fresh re-anchor, high inlier fraction and contact consistency) or strong SLAM evidence.
  - `'estimated'`: within 0.18 m of home by odometry without corroborating evidence.
  - `'none'`: `ReturnHome` failed, localization lost or invalid, or the estimate is outside the home zone.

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

- **Brain**: `AutonomyController.startExplore({ phase10: true, phase10Decide?, phase10GeometryHints?, phase10BudgetMs? })`, `controller.phase10Status`, `controller.phase10Stats`. `runtime/phase10Models.ts` returns `{ decide, geometryHints? }`; the hints are applied by `Phase10Explore` at each candidate's evidence point (§10.5), never inside `decide`.
- **Status** (`Phase10Status`, read-only, never fed back into decisions): `stage`, `intent`, `nextTarget`, `pendingZones`, `confidence`, `arrivalConfidence`, `returnRouteMode`, `budgetReserve`, `loopRecoveries`, `usedPolicy`, `hypotheses` (W/C/O counts), `returnReason`, `frameEpoch`, `activeZoneId`, `recoveryLevel`, and from 13B:
  - `intentSummary`: one HUD line (what and why), e.g. `Returning home — ETA 42 s (battery low)`.
  - `topCandidates`: the 3 best kept candidates plus the first dropped one with its drop reason, each with score, information gain, travel time, home cost, return margin and risk.
  - `homeEtaS`: the last decision's conservative return ETA counted down since that decision (s), or `null`.
  - `home`: the home route as last planned (`routeMode`, `routeId`, raw and upper ETA, reserve, remaining time).
  - `hypothesisGeometry`: flat wall, opening and gap geometry for the Map's dashed `guess` layer, rebuilt only when the hypotheses change (`revision`).
  - `recovering`: true while a recovery-ladder level > 0 drives the robot (the cue gate stays quiet).
- **Brain events**: `Phase10Cue` (personality, below) and, only in `boundedCorrection` mode, `PoseCorrection` (`dx`, `dy` in m, ≤ 0.15 m), which the runtime applies through the wall-line localization path and logs as `diag loop-closure-correction` (§10.4).
- **Runtime**: `runtime.setPhase10Autonomy(on: boolean)`, `RuntimeSnapshot.phase10Autonomy`, `RuntimeSnapshot.phase10`.
- **HUD**:
  - **Menu → Experimental**: **Smarter exploring** switch (default off).
  - **Map**: HUD card (top left) with the mode, the intent line (plus `(direct)` / `(breadcrumbs)` in the summary during return), the cue line and a low-confidence warning; a tap unfolds confidence, zones left, next target, route home and arrival support ("Home spot confirmed / estimated"); `MapCanvas` renders `phase10.nextTarget` when active. Drive's task card shows the same intent and cue lines (doc 09).
  - **Diagnostics**: `Smarter exploring (Phase 10)` block showing stage, intent, confidence, budget reserve, pending zones, arrival confidence, loop recoveries, and W/C/O hypothesis counts.
- **Personality cues** (`Phase10Cue`, kinds in `shared/phase10.ts` `PHASE10_CUE_KINDS`): every cue goes through the 13B `AutonomyCueGate` (`expression/autonomyCues.ts`, ADR-042; rules and sounds in doc 10 §13B), which may keep it quiet. The brain emits:
  - `openingDiscovered` when a crossing enters a zone with ≤ 2 visit samples or an `InvestigateOpening` crossing records a new zone; `cornerConfirmed` after a corner touch; `loopClosed` when a perimeter trace closes its loop (not the loop-closure engine of §10.4); `localizationDegraded` / `localizationRecovered` (confidence below 0.48 / back above the recovered threshold), `loopRecovery` (loop detector or ladder level 3), `returnHomeStarted`, and `arrivedHomeEvidence` / `arrivedHomeEstimated` from the arrival classification.
  - New in 13B: `openingSelected` the first time a decision picks `InvestigateOpening` for a given opening hypothesis; `obstacleProbed` when an `InspectObstacle` probe completes; `recoveryResolved` when the ladder level returns to 0; `goalsExhausted` once per mission when the return reason is `complete`.
  - Only `arrivalConfidence === 'evidence'` with the robot stopped can celebrate with the `nod`; anything else is the soft "I think I'm home".

## 8. Safety Invariants

All independent protections remain upstream of Phase 10:
- `AutonomyController` checks `LiftedDetector` and `BATTERY_CRITICAL` before any Phase 10 code executes (immediate `stop` → `idle`).
- `BATTERY_LOW` independently transitions to `ReturnHome`.
- Manual joystick input, `STOP`, Aim, Patrol, disconnect, and `BrainLoop` 500 ms sensor timeout cancel autonomy immediately.
- Every motor output is clamped to `ctx.maxSpeed` and `norm360(headingDeg)` in `AutonomyController.finish()`.

## 9. Verification and Limitations

- **Verified (Level 3)**: critical tests in `app/src/brain/autonomy/` (`phase10.test.ts`: feature/mask contract, invalid callback fallback, replay determinism, hypothesis/occupancy separation, bounded `SessionMemory` reset, independent safety, honest arrival, forced-return masking, home plans that never cut through walls or trust wrapped breadcrumbs, lookahead that never mutates the map; `zoneGraph.test.ts`, `loopClosure.test.ts`, `recoveryLadder.test.ts`, `geometryHints.test.ts` for §10), `bun run check:phase10`, `bun run typecheck`, `bun run lint`, `bun test`, `bun run check:sim`, and `bun run check:replay`.
- **Measured (small)**: on 36 validation missions the Phase 11 planner covered less than the frozen pre-Phase-11 planner `heuristic-p10` (coverage −0.13, zones + home −0.13) with slightly better true home arrival (doc 25 §6.5). The full benchmark across stages 1–18 and Classic is not run.
- **Not verified**:
  - Large multi-room held-out simulator evaluation with trained policies.
  - Real phone and BB-8 hardware testing (sawtooth gait traction/slip on real floors, BLE latency on short away legs, impact-direction convention, Hermes CPU timing per decision).
  - Real-world docking accuracy: `'evidence'` arrival relies on two orthogonal wall contacts or active `WallLineCorrector` / SLAM corroboration, whose real-robot calibration remains open (doc 21 §8).

## 10. Phase 11 planner modules

All modules are pure and deterministic, bounded in memory, and never write `ChunkedGrid`, `CostMap`
or SLAM state. They run only inside `Phase10Explore`, so they inherit the Menu → Experimental opt-in (off by
default). `AutonomyController.startExplore` passes `decide`, `geometryHints` and `budgetMs`; the
other `Phase10ExploreOptions` keep their defaults on the phone.

| Option | Default | Effect when changed (offline only) |
|---|---|---|
| `useUnifiedHomePlan` | `true` | `false` restores the legacy reserve formula (evaluator variant `heuristic-legacy`) |
| `useLookahead` | `true` | `false` skips the depth-2 rescoring (`heuristic-lookahead`) |
| `useZoneGraphRouting` | `true` | `false` aims `ReturnToZone` at the zone anchor and drops home Route C (`heuristic-zonegraph`) |
| `useRecoveryLadder` | `true` | `false` ignores ladder directives and approach cooldowns; the stale-telemetry halt stays (`heuristic-recovery`) |
| `useEvidencePoints` | `true` | `false` samples hints at the route-cost reconstruction (§10.5) |
| `geometryHints` | none | Map-completer hints; the phone passes one only with a bundled model |
| `loopClosureMode` | `'diagnostic'` | `'boundedCorrection'` applies a capped translation on an accepted closure (§10.4) |
| `onDecision` | none | Receives one `DecisionTrace` per decision (used by `tools/ml/phase10/mission.ts`) |

The pre-Phase-11 planner itself is not reachable through these switches (the 11B pool and scoring
are a rewrite); the evaluator runs a frozen copy of it as `heuristic-p10` (ADR-043, doc 25).

### 10.1 Unified home plan (`HomeRoutePlan.ts`, ADR-034)

One versioned plan serves both the budget and the executed return. It compares four route families
and keeps the first valid one by priority `known` → `graph` → `trail` → `relaxed`:

| Mode | Route |
|---|---|
| `known` | A* through known free cells to one of 16 approach points 0.20 m from home |
| `graph` | Passage chain from `ZoneGraph` (§10.3), each leg validated |
| `trail` | Trusted breadcrumbs pruned only along strictly clear lines; origin, portals and turns > 40° kept; gaps > 0.65 m or 12 s break the trail |
| `relaxed` | Unknown cells allowed; marked `uncertain-eta` |

| ETA term | Value |
|---|---|
| Expected | `length / 0.20 m/s + turns / (π/2 rad/s) + 5 s` approach (2 s inside the home zone) |
| Multiplier | 1.35; 1.65 with unknown cells; ≥ 1.55 + 0.3 × deficit when confidence < 0.48 |
| Upper bound | `(expected + 0.4 × unknownM / 0.20 m/s) × multiplier + 20 s` |

A plan records its frame epoch and chunk revisions; a re-anchor makes it `stale-frame`. Search is
capped at 12,000 nodes per leg. The speeds are simulator values pending Phase 13A calibration.

### 10.2 Candidate pipeline (`CandidatePlanner.ts`, `Lookahead.ts`, ADR-035)

1. Up to 32 raw proposals across all families.
2. Drop before scoring: cooldown, unreachable, unsafe, duplicate, must-return, and per-action budget.
3. Score: swept-disk information gain (disk = robot radius + 3 cm, ≤ 2.5 m, each cell counted once,
   capped at 4.0 per 0.5 m block, normalized by 14), plus weighted new-zone value, uncertainty
   reduction, continuity, novelty and task closure, minus time, contact risk, repetition, extra
   home cost and turns (`PHASE11_SCORING_WEIGHTS` v2). The active target gets +0.08 while it
   progresses. Immediate perimeter tracing while the loop is open earns an additional
   `0.30 × novelty` for continuing along the measured wall tangent beyond the short target.
   No bonus accrues per impact. Contact risk and repeat penalties still apply.
   Cells are weighted 1.0 unknown, 0.45 mixed, 0.05 confirmed.
4. With at least two non-home candidates, rescore the top 3–4 with a two-step projection that reads
   the map only. The discounted follow-up contributes
   `(1 − score1) × discount × expectedStep2` before subtracting the uncertainty penalty.
5. Keep 12 slots: `ReturnHome` always, then the best of each active family, then by score.

The 304-float feature vector and mask of §6 are unchanged.

### 10.3 Passages and zone graph (`PassageTracker.ts`, `ZoneGraph.ts`, ADR-036)

| Item | Bound / rule |
|---|---|
| Passages | 64; canonical normal so A→B and B→A observations match; states `candidate`, `traversed`, `verified`, `temporarilyBlocked` (35 s cooldown), `rejected` |
| Crossing | Pose crosses the passage plane within its span by ≥ 12 cm (24 cm immediate), 6 cm hysteresis, 2 samples; rejected on epoch change, > 1.5 s telemetry gap, or > 0.60 m pose jump |
| Zones | 16; up to 8 anchors 1.2 m apart; states `tentative`, `active`, `pending`, `exhausted`, `uncertain`; home zone protected from compaction |
| Connectivity | Geodesic flood over the read-only `CostMap` (≤ 20,000 cells); a detour > 2.2× straight distance keeps zones separate |
| Routing | Dijkstra over passages; cost = length at 0.25 m/s + uncertainty × 1.5 + failures × 6 + narrowness × 2 + turns × 0.5 |

### 10.4 Loop closure and arrival honesty (`LoopClosure.ts`, ADR-037)

Keyframes are recorded every 0.55 m of travel, at the origin, at portals and at confirmed corners
(≤ 96, origin never evicted). Landmarks are confirmed corners and wall segments within 1.8 m. A
closure is proposed after ≥ 2.2 m since the last reference. Association needs independent
evidence (≥ 0.14 m separation, ≥ 25° maneuver or ≥ 0.35 m travel, 400 ms bounce guard), a ratio
test (second/best < 0.80, margin ≥ 0.10) and a well-conditioned normal matrix. Fits beyond 0.80 m
or 35° are rejected. In the default `diagnostic` mode nothing outside the engine changes.

In `boundedCorrection` (offline only, ADR-037) an accepted closure goes through `boundedPoseCorrection`:

| Rule | Value |
|---|---|
| Translation applied per closure | ≤ 0.15 m (larger fits are scaled down, same direction) |
| Heading | never applied; refused if the fit's heading residual > 6° |
| Independent evidence | held-out residual must drop by ≥ 2 cm |
| Ambiguity | any ambiguous target in this call or the preceding 8 blocks a shift |

Each fit subtracts the shifts already applied since re-anchor. Their cumulative length is
limited to the fit magnitude and 0.80 m. The brain emits a `PoseCorrection` request. The runtime
and simulator update the shared wall offset and call the baseline mapper's `setPose`, so no free space is painted
across the jump. Without the wall-line corrector (raw odometry, particle filter) it is ignored. Only the next tick's
acknowledgement increments the count and pose epoch, drops the active route and resets reference
distance. The jump contributes no travel or calibration. The zone graph survives. The map already drawn is not
moved. In the simulator no closure has been applied yet: on 24 validation missions every proposal
lacked held-out evidence.

### 10.5 Robust structure and geometry evidence points (`StructureHypotheses.ts`, `GeometryHints.ts`, ADR-038)

Wall segments use weighted orthogonal PCA with robust Huber/Tukey reweighting and record the
residual RMS. Two collinear clusters stay separate when observed free or traversed space crosses
the gap, so a doorway is not merged into one wall. Each kept candidate carries an
`EvidencePointMeta` (`navigationTarget` vs `evidencePoint`); `GeometryHints.applyWithEvidence`
samples the map-v2 crop at the evidence point with `max` or distance-weighted 5×5 pooling and
invalidates its cache on epoch change or when the pose leaves the crop margin.

`Phase10Explore.chooseAndRun` is the only place hints are applied, on the phone and in
`mission.ts`: the runtime passes the geometry model next to the policy, and the policy receives the
already-hinted features. If inference fails or exceeds 200 ms on the phone, the policy is skipped
for the rest of the session (deterministic ranking) so it never sees unhinted features. Hints only
rescore a feature copy; they never change occupancy, the cost map or A*. No geometry model is bundled.

### 10.6 Recovery ladder (`RecoveryLadder.ts`, ADR-039)

| Issue | Trigger (summary) |
|---|---|
| `slip` | Commanded ≥ 0.08 m/s forward and < 12 cm net in 5 s (2.5 s if pose unreliable) |
| `oscillation` | A→B→A target switch within 20 s and < 25 cm net progress |
| `orbiting` | ≥ 0.90 m path, ≥ 1.75 turns, revisit density ≥ 0.55 and < 0.12 m² new area in 15 s |
| `boxedIn` | Contacts from ≥ 3 directions 55° apart within 0.55 m in 12 s |
| `uncertainLocalization` | An unexpected contact in 12 s with confidence < 0.48, or two with confidence < 0.62 |
| `transientObstacle` | Contact on a previously verified free leg within 6 s while confidence ≥ 0.48 |
| `staleTelemetry` | Telemetry older than 1.5 s (`BehaviorContext.telemetryAgeMs`, measured by the caller on the brain clock) |

Intentional turns, braking, pauses and stopped inspections never count as stalls. Levels escalate
every 3 s without 15 cm of progress:

| Level | Directive | `Phase10Explore` response |
|---|---|---|
| 1 | `replanLocal` | Continue the task |
| 2 | `retreatAndShiftApproach` | Record a side failure and re-decide (other side allowed) |
| 3 | `cooldownAndSwitch` | 30 s cooldown on (target, approach side), record failure, re-decide |
| 4 | `seekReference` / `returnHome` / `haltSafe` | Re-decide, request return (`recovery-budget`), or stop in place |

The ladder estimates revisit density from spaced poses in the orbit window. New area is the
increase in visit-cell insertions × 0.0625 m² over that window. This proxy can count a cell again
after eviction. It never reads simulator truth. The separate 24-sample loop guard remains active.

The ladder records side failures once on entry to levels 2 and 3. Only that transition interrupts
the task or rebuilds the current home leg. Repeated samples of the same issue let the new task
move. Level 4 and stale-telemetry checks still run continuously.
After 6 recoveries without a defensible route, level 4 halts safely. The ladder returns directives,
never motor commands; STOP, lift, battery and the watchdog stay upstream.

### 10.7 Decision trace

`DecisionTrace` (in `types.ts`) records per decision the mission id, the candidates with drop
reasons and pre-truncation ranks, the selected slot, the raw and upper home ETA, the reserve and the
return reason. The app does not record it; `mission.ts` uses it for the doorway funnel and failure
taxonomy (doc 25 §6).
