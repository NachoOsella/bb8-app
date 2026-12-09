---
name: exploration-planning
description: Implement or adjust robot autonomy (Patrol, Explore, WallFollow, GoTo, ReturnHome, Relocalize behaviors; frontier segments, median, and blacklist; two-level A* inflation; hysteresis path following; stuck detection; battery and lifted-robot safety). Use when working on app/src/brain/planning/ or app/src/brain/behaviors/.
metadata:
  project: bb8-app
  docs: docs/08-exploration-navigation.md
---

# Exploration and navigation

Design is in [`docs/08-exploration-navigation.md`](../../../docs/08-exploration-navigation.md) (revision 2).

## Rules

1. Behaviors are **pure**: `step(ctx) → { command, status, events }`, with `ctx.nowMs`.
2. The planner uses the best particle's map and a cost map cached by chunk.
3. Output headings: `headingSphero = norm360(90 − θ·180/π)`. **Never** use `%` alone (it produces negatives in JS).
4. Every movement output respects the mode's speed limit. The controller keepalive keeps `roll` active; do not resend it from the brain.

## Design mistakes already found (do not repeat)

- **Inflation:** 1 hard cell + 1 soft cell. With 10 cm hard inflation, the robot ends up "inside" an obstacle after a collision and A* returns `failed`. If the pose is in a hard cell, exit along the distance gradient.
- **Wall following:** reverse 8–10 cm and turn `90° + β` **away** from the wall; exit if accumulated turning without contact exceeds 210° or after 40 cm without a collision; handle concave corners (2 collisions < 15 cm apart).
- **Frontiers:** split regions into segments ≤ 0.5 m and use the **median** cell, not the centroid; blacklist for 60 s after 2 failures.
- **ReturnHome:** plan to an approach point 20 cm away and finish slowly without a planner.
- **Battery:** state 3 → `ReturnHome`; state 4 → immediate `stop`.
- **Path following:** hysteresis of 25°/50° between turning and moving forward.

## Implementing a new behavior

1. Add a row to the table in doc 08 §1 (inputs, output, termination, phase).
2. If the mode machine changes, update its diagram.
3. Implement in `behaviors/<Name>.ts`. No dedicated tests except for safety rules (doc 12).
4. Add a simulator scenario with a measurable success criterion (`bun run check:sim`); inspect it in the viewer.

## Critical tests (only two)

- A* does not cross hard-inflated obstacles.
- No route → `failed`.

Expansion order must be stable on ties (replay determinism).
