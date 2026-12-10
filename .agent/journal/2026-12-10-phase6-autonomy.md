# Session 2026-12-10 — Phase 6 autonomy, planning, Tap-to-Go HUD, and simulator benchmarks

## Task

Implement Phase 6 Autonomy (`docs/08-exploration-navigation.md`): two-level inflated A* planning, single-pass frontiers, autonomous behaviors (`Explore`, `WallFollow`, `GoTo`, `ReturnHome`, `Relocalize`, `AutonomyController`), safety detectors (soft collision, battery, lifted robot, 500 ms watchdog), `Runtime` integration, dark HUD Map UI (Tap-to-Go, long-press diagnostic, planned route & frontiers, mode buttons), offline HTML viewer layers, and simulator acceptance benchmarks.

## Changes

- `app/src/brain/map/ChunkedGrid.ts` & `app/src/brain/planning/` (`params.ts`, `CostMap.ts`, `gridCells.ts`, `astar.ts`, `frontiers.ts`, `pathFollower.ts`, `index.ts`, `astar.test.ts`): implemented chunk-cached two-level inflated `CostMap` (1 hard + 1 soft cell, `unknownMaxAbsL = 0.15`), deterministic 8-connected A* with hard-cell escape and line-of-sight smoothing, single-pass incremental frontier segments (`L < -0.2`) with median targets and 60 s blacklist, monotonic lookahead `PathFollower` with 25°/50° hysteresis, 0.04 m internal stop radius (slowing over 0.25 m), stuck detection, and the 2 critical A* tests.
- `app/src/brain/behaviors/` (`types.ts`, `motion.ts`, `safety.ts`, `WallFollow.ts`, `GoTo.ts`, `ReturnHome.ts`, `Relocalize.ts`, `Explore.ts`, `AutonomyController.ts`, `index.ts`): implemented all Phase 6 behaviors and mode transitions, soft-collision and lifted-robot detectors (ignoring all-zero simulated accel), battery low/critical handling, and global speed clamping. Left `patrol.ts` unchanged.
- `app/src/runtime/` (`liveMap.ts`, `brainLoop.ts`, `Runtime.ts`, `index.ts`, `Runtime.test.ts`) & `app/src/recorder/schema.ts`: wired `AutonomyController` into `Runtime` (preserving ADR-022 steering/aim/tail-light APIs), added `startExplore()`, `goTo()`, `returnHome()`, `stopAutonomy()`, `inspectCell()`, late-failure `autonomyNotice`, lifted mapping pause/recovery, optional `plannedRoute`/`frontiers` on v1 `brain` NDJSON lines, and the critical 500 ms watchdog test (`Runtime.test.ts`).
- `app/src/ui/` (`mapScene.tsx`, `MapCanvas.tsx`, `useMapCamera.ts`, `MapNotice.tsx`, `sheets/Map.tsx`, `AppShell.tsx`, `DriveScreen.tsx`, `SpeedTrace.tsx`, `format.ts`): integrated Phase 6 into the new dark HUD (ADR-022) — amber square frontiers (`Frontiers` chip), cyan dashed planned route + target crosshair, Tap-to-Go with in-place occupied/unknown confirmation, long-press cell inspection, `Explore`/`Return home`/`Cancel go-to` keys, persistent lifted notice lighting up `I'm at home`, and keep-awake across all autonomous modes.
- `tools/` (`sim/autonomy.ts`, `sim/checkAutonomy.ts`, `sim/session.ts`, `sim/index.ts`, `replay/framesSchema.ts`, `replay/run.ts`, `checkSim.ts`, `viewer/index.html`): added `--behavior explore|goto`, `plannedRoute`/`frontiers` replay frames and HTML viewer layers (`R`/`T`), default Phase 6 autonomy smoke check in `check:sim`, and full doc 08 §7 benchmark in `bun tools/checkSim.ts --autonomy`.
- `docs/` (`08-exploration-navigation.md`, `09-map-ui.md`, `11-session-recording-replay.md`, `13-roadmap.md`, `manual-tests/phase-6-autonomy.md`, `AGENTS.md`): documented Phase 6 contracts, benchmark results, and phone manual test checklist.

## Verification

- Verification level reached (`docs/14-agent-workflow.md` §2.5): **Level 5** (HTML viewer verified in headless Brave on `explore`, `goto`, and `patrol` replays with zero errors; phone/hardware Level 6 pending).
- Tests: 3 critical tests added (2 A* tests in `astar.test.ts`, 1 500 ms watchdog test in `Runtime.test.ts`); **20 pass, 0 fail** in ~49 ms (includes the steering frame test from ADR-022). `bun run typecheck` (app + tools) and `bun run lint` passed.
- Simulator / replay:
  - `bun run check:sim`: passed 30/30 Patrol scenarios + Phase 6 autonomy smoke check (chair-leg exit, `GoTo` arrival, navigation frames, decoded/RX parity).
  - `bun tools/checkSim.ts --autonomy`:
    - `GoTo`: **100/100 (100%)** true arrivals `< 0.15 m` (median 0.127 m, max 0.144 m, 0 collisions).
    - `WallFollow` chair leg: **passed** (exits in 3.0 s with 0 repeat contacts).
    - `ReturnHome`: explicit return-home re-anchored 5/5 seeds within 0.064–0.076 m of true home.
    - `Explore`: contacted 93–100% of true surface cells across all 5 rooms, mapping 66.8–82.9% within 1 cell of truth (gap caused by baseline raw-odometry drift of 0.14–1.00 m over 15 min without intermediate re-anchor, per ADR-021).
  - `bun run check:replay`: passed (`No regression recordings in recordings/regression/.`).

## Not verified

- Android phone + BB-8 real-world autonomy, Tap-to-Go, lifted-robot IMU detection, and map height on compact phones ([manual test](../../docs/manual-tests/phase-6-autonomy.md)).

## Decisions and questions

- Aligned planning unknown deadband (`0.15`) and frontier free threshold (`-0.2`) with `mapPalette.ts` so single-pass traversed cells (`L = -0.375`) produce frontiers without waiting for 3 passes over the same cell; `MAP_PARAMS.tauFree = -1.0` stays unchanged for SLAM collision likelihoods.
- Tightened internal `PathFollower` arrival radius to `0.04 m` (slowing over `0.25 m`) so true robot arrival stays `< 0.15 m` despite locator scale error.

## Next steps

1. Run the Android APK manual tests on the phone + BB-8 ([phase-2.md](../../docs/manual-tests/phase-2.md), [hud-steering.md](../../docs/manual-tests/hud-steering.md), [phase-6-autonomy.md](../../docs/manual-tests/phase-6-autonomy.md)).
2. Proceed to **Phase 7 — Persistent rooms** once real-session validation confirms single-session mapping and autonomy behavior.
