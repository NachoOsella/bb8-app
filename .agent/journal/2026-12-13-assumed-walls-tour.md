# Session 2026-12-13 — Assumed walls and Tour

## Task

The owner watched a simulated Phase 10 mission in a 3 × 3 m room with a table and chairs and found
it "a bumping machine": BB-8 touched a long straight wall every 10–20 cm and went back to walls it
had already touched. They asked that BB-8 assume an obvious wall continues after two touches and
explore something else, and for a mode that drives around what it has already mapped. After a video
of both, they asked for a PR with a Tour key to try it on the robot.
Decision: [ADR-050](../../docs/01-decisions.md). Branch `feat/assumed-walls-tour`.

## Process

1. Built the room (polygon walls, table, four chairs) in the Phase 10 mission simulator and rendered
   videos with the map, the hypotheses and the planner's choice. Measured each idea on the same 12
   seeds: bumps, bumps per minute, gap between touches, repeated touches, coverage, home.
2. Tried and dropped: a wall stub from one touch (home 12/12 → 7/12, a stub at a chair leg closes
   passages) and repeating touches on a blob (no gain). The owner confirmed the two-touch rule.
3. Kept: two touches on one straight wall → `assumeWall` writes a line into occupancy and ends the
   trace; a long first stride (0.4 m at 7°) so the second touch lands well along; the planner drops
   targets on or behind assumed walls and skips walls already mapped ahead.
4. Tour: tried pure safe routes (often none on thin trails, ended early), zig-zag routes (fixed with
   a straightening pass), and a wider wall margin (0.26 m, no fewer bumps). Kept the hybrid route
   (≤ 0.35 m over unknown floor) and the 0.14 m margin.
5. Wired `Runtime.startTour`, mode `tour` (*Touring*, **Stop tour**), and **Map options → Drive →
   Tour**, since the Map's action row already holds three keys (ADR-049).

The video tooling (a copy of the RL env with an `afterHome` hook so the simulated tour runs after the
re-anchor, and the renderer) stayed outside the repo.

## Changes

- `app/src/brain/autonomy/assumedWalls.ts` (new), `SawtoothTrace.ts`, `CandidatePlanner.ts`.
- `app/src/brain/behaviors/Tour.ts` (new), `AutonomyController.ts`, `types.ts` (mode `tour`).
- `app/src/runtime/Runtime.ts` (`startTour`, Go home ends a tour), `ui/format.ts`,
  `ui/components/MapOptions.tsx`, `ui/sheets/Map.tsx`.
- Tests: `assumedWalls.test.ts` (a wall drawn past both touches, stopped at driven floor, targets
  behind it blocked; a corner is not one wall) and `Tour.test.ts` (targets only on known free
  floor; Go home sends it home).
- Docs: ADR-050, doc 08 (Tour row), doc 09 (Map options), doc 13 (status), doc 23 §4.1, `AGENTS.md`,
  `docs/manual-tests/assumed-walls-tour.md`.

## Verification

- Level reached: simulator. 12 seeds, Phase 10 explore before → after: bumps 50.4 → 28.5,
  per minute 21 → 10, gap between touches 0.30 → 0.70 m, repeated touches 19 → 4.6, coverage
  38 % → 64 %, home 12/12 → 11/12. The PR code run in the simulator matched these numbers exactly.
  Tour, 90 s, 12 seeds: about 19 m, 3.0 bumps (chair and table legs), 39 % of known floor visited,
  home within 15 cm in 9/12.
- typecheck, lint, `bun test`, `check:ml-bundle`, `check:sim`, `check:phase10`, `check:replay`.

## Not verified

- Nothing on the phone or robot: the impact direction on a real wall, chair legs on a real floor,
  odometry drift during a tour (it rarely touches walls; one simulated tour got stuck under the
  table and drifted 0.5 m). All in the manual test.

## Next steps

1. Rebuild the APK and run [`assumed-walls-tour.md`](../../docs/manual-tests/assumed-walls-tour.md).
2. If tours drift, touch a known wall now and then during a tour to correct the pose.
