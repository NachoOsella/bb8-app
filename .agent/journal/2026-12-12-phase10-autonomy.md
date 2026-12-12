# Session 2026-12-12 — Phase 10 robot-side autonomy and HUD

## Task

Implement full Phase 10 robot-side autonomy (`app/src/brain/autonomy/`), controller/runtime/expression integration, and Map/Setup/Diagnostics HUD behind an experimental opt-in (default off, classic fallback), aligned to `app/src/shared/phase10.ts`, plus `docs/23-autonomy.md`.

## Changes

- `app/src/brain/autonomy/` (new pure module):
  - `types.ts`: re-exports shared Phase 10 action/feature constants and `Phase10Decide`, defines HUD snapshot types, arrival confidence, cues, and `PHASE10_PARAMS`.
  - `SessionMemory.ts`: bounded deterministic memory (visits, contacts, failed attempts with cooldown, loops, unexpected obstacles, trusted breadcrumbs, reliable references, zones, travel/turn/drift, contact consistency, corrected localization confidence), reset on new map or re-anchor.
  - `StructureHypotheses.ts`: read-only inference of wall line segments, corners, wall gaps, openings, isolated obstacles, and zone/coverage progress; never mutates `ChunkedGrid` or blocks A*.
  - `SawtoothTrace.ts`: low-turn sawtooth perimeter-tracing gait per doc 22a (E2/E4).
  - `CandidatePlanner.ts`: generates up to 12 concrete reachable candidates across all 10 `PHASE10_ACTIONS` with deterministic weighted heuristic ranking, multi-stage priority, and conservative return-home budget/ETA calculation.
  - `features.ts`: allocation-free `Float32Array(304)` + `Uint8Array(12)` builder and fail-closed `selectPhase10Candidate`.
  - `Phase10Explore.ts`: full multi-stage `Behavior` executing all 10 actions via guarded `GoTo`, `SawtoothTrace`, `ReturnHome`, controlled low-speed touches, active localization, reverse trusted breadcrumbs vs direct return home, loop/timeout recovery, and honest arrival confidence (`estimated` vs `evidence`).
  - `phase10.test.ts`: 4 critical tests (contract/fallback/determinism, hypothesis separation & bounded memory reset, independent safety & arrival honesty, Simulator smoke).
- `app/src/brain/behaviors/`:
  - `types.ts`, `ReturnHome.ts` (`dockedByWalls` flag), `AutonomyController.ts` (`startExplore({ phase10, phase10Decide, phase10BudgetMs })`, `phase10Status`, `phase10Stats`), `index.ts`.
- `app/src/expression/Expression.ts`: Phase 10 meaningful transition events mapped to existing synthesized recipes, colors, and safe `nod` gesture.
- `app/src/runtime/Runtime.ts`, `index.ts`: `phase10Autonomy` (default `false`), `phase10` HUD snapshot, `setPhase10Autonomy`, `setPhase10Decide`, `RuntimeOptions.phase10Decide`, `WallLineCorrector` localization forwarding, personality cues, arrival notices.
- `app/src/ui/`: `Setup.tsx` (`Phase 10 autonomy (Exp)` toggle), `Map.tsx` (`Phase10Hud` strip), `MapCanvas.tsx` (next-target marker), `Diagnostics.tsx` (`Phase 10 autonomy` block).
- `docs/23-autonomy.md`: full architecture, exact 16 + 12×24 feature/unit specification, APIs, safety invariants, and limitations.

## Verification

- Verification level reached (docs/14-agent-workflow.md §2.5): **3** (critical tests + Simulator smoke + typecheck + lint + `check:sim` + `check:replay`).
- Tests: 4 critical tests added in `app/src/brain/autonomy/phase10.test.ts`; `bun test` passes 44/44 across 18 files in ~0.39 s.
- `bun run typecheck`, `bun run lint`, `bun run check:sim`, and `bun run check:replay` all pass.

## Not verified

- Multi-room held-out simulator evaluation and learned Phase 10 policy weights (owned by parent / ML track).
- Any phone or real BB-8 testing (sawtooth gait traction/slip, BLE latency, Hermes timing, real impact-direction accuracy, and physical home docking).

## Decisions and questions

- Defined `Phase10Explore` as a separate pure module (`app/src/brain/autonomy/`) importing shared constants/types from `app/src/shared/phase10.ts` so `brain/ml/` remains untouched and layer boundaries stay clean.
- Left ADR, general doc updates, manual test guide, and PR assembly to the parent agent as requested.

## Next steps

1. Wire trained Phase 10 policy weights / simulator harness in parent via `AutonomyController.startExplore({ phase10: true, phase10Decide })` and `Runtime.setPhase10Decide`.
2. Benchmark multi-room simulator coverage, bump efficiency, and return-home accuracy with and without **Better localization & return home**.
3. Run manual phone tests on BB-533B once parent adds manual test instructions.
