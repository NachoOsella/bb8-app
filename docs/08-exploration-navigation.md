# 08 — Exploration, navigation, and behaviors

> [Experimental Phase 10](23-autonomy.md) adds session memory, perimeter tracing, candidate selection and return planning behind an opt-in. Classic remains the default.

Lives in `brain/planning/` and `brain/behaviors/`. Like SLAM, it is pure, deterministic, and tested with the simulator.

> **Revision 2 (2026-12-09).** Fixes issues found in an external review: A* inflation leaving the robot "inside" obstacles (P5), wall-following geometry (P5), frontiers with invalid centroids and no blacklist (P15), critical battery, angle normalization, and lifted-robot detection (P19).

## 1. Behaviors

A behavior receives brain state and returns a movement command (or none) and events. Only one behavior is active at a time.

```ts
interface Behavior {
  readonly name: BehaviorName;
  step(ctx: BehaviorContext): BehaviorResult;   // ctx: pose, confidence, map, events, battery, nowMs
}
type BehaviorResult = {
  command: { kind: 'roll'; speed: number; headingDeg: number } | { kind: 'stop' } | { kind: 'none' };
  status: 'running' | 'succeeded' | 'failed';
  events?: BrainEvent[];
};
```

| Behavior | What it does | Terminates when | Phase |
|---|---|---|---|
| `Manual` | Passes the joystick through as-is (SLAM keeps running if active) | User changes mode | 1 |
| `Patrol` | Tribute to the original app and **session collector**: moves slowly, collides, reverses, turns a random angle. No planning. | User intervenes, streaming stops, battery becomes critical, or 5 minutes pass | **2** |
| `Explore` | Classical baseline: chooses a frontier and heads toward it; on collision, switches to `WallFollow` | No reachable frontiers remain | 6 |
| `RlExplore` | Selects one of seven high-level exploration intents with the validated policy (its observation includes the 9A prediction); dispatches to `GoTo`, `WallFollow`, low-speed touches and `ReturnHome`, and falls back to the classic Explore choice when an action has no valid target (doc 18 §4) | No reachable frontiers, low/critical battery, safety event, invalid model, or policy fallback | 9 |
| `WallFollow` | Follows the touched obstacle with intermittent contacts (§3) | See §3 | 6 |
| `GoTo(target)` | Plans with A* and follows the route; replans after collisions | Reaches < 15 cm or no route exists | 6 |
| `ReturnHome` | `GoTo(approach point)` + slow final approach until it touches the home walls | Touches home (re-anchor, doc 07 §5.5) | 6 |
| `Tour` | Drives around floor already mapped: picks spots on known free floor (fewest visits first), plans a safe route with a wall margin, straightens it and drives it with `GoTo`; then `ReturnHome` (ADR-050) | 90 s, three empty picks, or **Go home** (then home) | after 13 |
| `Relocalize` | On `Lost`: goes toward the nearest known obstacle and touches it | `Relocalized` or timeout | 6 |
| `Dance(id)` | Plays an animation (doc 10) | Animation ends | later |

Patrol collects collision and drift sessions for simulator and SLAM calibration. At 10 Hz, it drives at speed 65 until a collision, backs off for 350 ms at speed 55, and turns in place for 300 ms by a seeded 100–200°. The loop checks deadlines on its next tick. The runtime requires a fresh streaming sample before moving and stops Patrol if samples stop arriving for 500 ms.

### Mode state machine (autonomy)

```
            ┌──────────── Lost ────────────┐
            ▼                              │
Explore ──bump──▶ WallFollow ──done──▶ Explore ──no frontiers──▶ ReturnHome ──▶ Idle
   │                                         ▲
   └────────── Relocalize ──Relocalized──────┘
GoTo / ReturnHome ──Lost──▶ Relocalize ──ok──▶ (resume)
low battery (state 3, any state) ──▶ ReturnHome ──fails──▶ Idle
critical battery (state 4) ──▶ immediate stop ──▶ Idle
```

## 2. Frontiers (exploration)

A **frontier cell** is a traversed **free** cell (`L < −0.2`, matching single-pass free cells `L = −0.375` when `l_free = −0.4`) with at least one 4-connected **unknown** neighbor (`|L| ≤ 0.15`, matching `mapPalette.ts`). `MAP_PARAMS.tauFree = −1.0` remains unchanged for SLAM collision likelihoods (doc 07 §5.2).

1. Detect frontier cells in the best particle's map (only in chunks changed since the last calculation).
2. Group them into regions (8-connected components); discard regions smaller than 3 cells.
3. **Split long regions** into segments no longer than 0.5 m along the frontier. (A region centroid in a U or ring shape lies in the middle of free space or inside an obstacle.)
4. **Segment target:** the **median** frontier cell in the segment (not the centroid), adjusted to the nearest traversable free cell.
5. Score: `score = size^a / (1 + routeCost)` using A* cost.
6. **Blacklist:** a target that fails twice (no route, stuck, or timeout) is blocked for 60 s.

Recalculate every 2 s or on `NewObstacle`.

**Why frontiers are not enough:** a robot that senses only by contact "believes" an area is free because it passed through it, without knowing what is beside it. Therefore, on collision `WallFollow` takes over: wall following is the most efficient way to outline an obstacle, and its contacts form **wall segments** that help SLAM localize (doc 07 §5.3).

## 3. Wall following (`WallFollow`)

Intermittent-contact strategy:

1. After a collision with direction `ψ` (toward the obstacle, doc 07 §5.2), **reverse 8–10 cm** (5 cm left the robot inside the inflated zone).
2. **Turn `±(90° + β)` relative to `ψ`**, pointing slightly **away** from the wall (β = 15°). Choose the side (left/right) based on the nearest frontier and keep it until completion. (The first version turned `90° − β`, pointing toward the wall and colliding again after ~10 cm.)
3. Move in an **arc** that curves back toward the wall (turn `+γ` every 300 ms) until colliding again.
4. Repeat. Each collision adds a point and, if close to the previous point, a segment (doc 07 §5.3).

Special cases:

- **Concave corner:** 2 collisions less than 15 cm apart → reverse and turn 90° away from the wall-following side, then continue.
- **End of wall / convex corner / chair leg:** if accumulated turning without contact exceeds 210°, or 40 cm are traveled without a collision, **exit** wall following (avoids circling in open space around a leg).
- **Scrapes that do not trigger a collision** (at low speeds, the threshold may not be reached): if measured speed drops by > 60% for 300 ms without a collision, treat as soft contact (doc 07 §5.4).

Finish after traveling `L_wf` (1.5 m), returning within < 15 cm of the entry point (the object was circled), or one of the exits above.

Initial parameters (as tuned in Phase 6 simulator checks): reverse 9 cm, β = 5°, γ = 8° every 100 ms, no-contact exit distance 0.50 m (or accumulated turn > 210°), trace cap 16 m / 180 s, exit after three consecutive known contacts, low wall-following speed. Tune further against real Phase 2 recordings.

## 4. Planning (A*)

- **Graph:** map cells (8-connected), diagonal cost √2.
- **Confirmed occupancy:** blocked cell if `L > τ_block`. Unknown: traversable with extra cost (`× 2`) during exploration; blocked in `GoTo` if the user chooses "safe route."
- **Predicted occupancy (Phase 9, doc 18):** may add a soft cost (`4 · p`, unobserved cells only) to an otherwise traversable cell, but **never marks a cell blocked and never removes a route**. The cost applies only when the model's simulator and real-room gates have both passed (ADR-028), so it is off in this release. The confirmed map remains authoritative.
- **Two-level inflation** (the first version used 10 cm hard inflation, leaving the robot inside blocked cells after almost every collision):
  - **Hard:** 1 cell (5 cm) around blocked cells → impassable.
  - **Soft:** 1 additional cell → traversable at cost `× 3`.
- **Exit an inflated cell:** if the current pose is in a hard cell, A* starts by allowing movement to the neighbor with the **greatest distance from obstacles** until it exits, rather than returning `failed`.
- **Heuristic:** octile distance. **Expansion order stable** on ties (replay determinism).
- **Smoothing:** remove intermediate points with *line-of-sight* over the inflated map.
- **Limit:** 20,000 expanded nodes; if no route exists, return `failed` (and blacklist the frontier).
- **Cost map** precomputed by chunk; invalidate only changed chunks.

### `ReturnHome`

Home is next to walls, inside the inflated zone. Therefore:

1. Plan with A* to the **approach point**: 20 cm in front of home, along the corner bisector.
2. Turn toward home and move **slowly, without a planner**, until touching both walls (front and side collisions).
3. Re-anchor (doc 07 §5.5).

## 5. Path following

```
target = first waypoint more than lookahead (0.2 m) from pose
θ_target = atan2(target.y − pose.y, target.x − pose.x)
error = wrap(θ_target − pose.θ)

with hysteresis:
  if turning and |error| < 25°  → start moving forward
  if moving and |error| > 50°   → start turning
turn:     speed = 0, heading = θ_target  (roll with speed 0, mode GO: turn in place)
move:     speed = v_nav · cos(error)

headingSphero = norm360(90 − θ_target·180/π)   with norm360(a) = ((a % 360) + 360) % 360
```

(In JS, `%` returns negative values for negative operands; without `norm360`, the packet `u16` would be invalid.)

- Speeds on the 0–255 scale: `v_mapping = 47`, `v_nav = 60`, `v_approach = 34`. They keep the 0.25, 0.32, and 0.18 m/s the behaviors were tuned for, now that `BB-533B` proved faster per unit (0.0053 m/s, doc 03). **Max speed** still caps them, and starts at 50.
- **Stuck detection:** over 2 s, actual travel < 3 cm while commanded speed > 0 → soft collision (doc 07 §5.4) and replan. Requires the controller to keep `roll` alive (doc 06 *keepalive*); otherwise the robot stops on its own and false stalls are detected.
- Arrival: internal stop radius `0.04 m` (slowing linearly over the final `0.25 m`) so true robot arrival stays within `< 15 cm` despite locator scale drift → `stop`.

## 6. Safety

- **Battery:** state 3 (low) → `ReturnHome`; if that fails → `Idle`. State 4 (critical) → immediate `stop`.
- **Global speed limit** for autonomous modes. `RlExplore` chooses actions, not motor commands; existing classical behaviors execute them and retain their safety checks.
- Keep `Explore` as the default and fallback. `RlExplore` runs only when the user picks RL under *Explore with* in Map options (Classic / RL), which appears only when both models validate and the policy's manifest records a passed simulator gate (ADR-028); it becomes a candidate for default only after its model beats the classical baseline in held-out simulator evaluation and real-session comparisons (doc 18).
- **Robot lifted or overturned:** any one of these signals, each lasting longer than it does in normal driving:
  - free fall: acceleration magnitude < 0.45 g for 250 ms;
  - tipped or overturned: signed `az < 0.5 g` for 800 ms (upright reads +1 g, upside down −1 g);
  - wheels spinning in the air: commanded speed > 0.10 m/s and the locator advancing, with horizontal acceleration < 0.05 g and `|az|` outside 0.85–1.15 g for 300 ms;
  - saturated gyroscope (async `0C`) as an additional signal, although it triggers only on very sharp turns.

  Real driving is rough: on a flat floor, `BB-533B` (2026-12-10) read `|az| < 0.85 g` in 45% of samples, stayed below 0.5 g for up to 500 ms, and dipped below 0.45 g for a single sample. The earlier limits (0.85 g for 400 ms, one sample below 0.4 g) raised 24 false alarms in 70 s; these raise none. A slow, level lift by hand may go unnoticed: confirm on hardware.

  → `stop`, pause SLAM, and prompt the user to "Return to home" (button).
- **Autonomy dead-man:** see doc 06 (keepalive) and doc 02 (loop watchdog). In single-threaded JS, an infinite loop in `brain.step()` also blocks the watchdog; the actual safety net is the robot **stopping by itself if it stops receiving `roll`** (if firmware has a motion timeout, configure it; see doc 04 §4.2 and Q16).

## 7. Testing

- **Critical tests** (doc 12): A* does not cross hard-inflated obstacles; no route → `failed`. Nothing else in `bun test`.
- **Simulator** (`bun run check:sim` + `bun tools/checkSim.ts --autonomy`, opt-in): test rooms (empty, box in the middle, L-shaped, narrow corridor, chair legs). Criteria and Phase 6 measurements (baseline mapper + default simulator noise):
  - `Explore` covers ≥ 90% of actual walls in < 15 simulated minutes: **66.8%–82.9%** mapped walls against the 1-cell truth gate across the five rooms (93%–100% of true surface cells contacted within 14.5 cm; gap comes from baseline odometry drift of 0.14–1.00 m without intermediate re-anchoring, per ADR-021).
  - `GoTo` reaches an achievable target in ≥ 95% of 100 seeds: **100/100 (100%)** within 0.15 m (median 0.127 m, max 0.144 m, 0 collisions).
  - `WallFollow` does not circle in open space around a chair leg: **passed** (exits in 3.0 s with 0 repeat contacts).
  - `ReturnHome`: explicit return-home re-anchored 5/5 seeds within 0.064–0.076 m of true home.
  - Known-obstacle collisions: 0/100 in `GoTo`, 39/739 hardware hits across 5 × 15 min `Explore`+`WallFollow` runs.
