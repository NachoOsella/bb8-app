# Session 2026-12-10 — Phase 7 persistent rooms

## Task

Implement Phase 7 (doc 13): save and load maps per room, always starting from home (doc 07 §10).

## Changes

- `app/src/brain/map/roomMap.ts` (+ `roomMap.test.ts`): versioned room-map format (dense `Int8` log-odds bounding box, metadata, FNV-1a checksum), decode with validation and forgetting `γ = 0.98^days`. One critical test: a saved room loads back cell for cell, and a damaged file is refused.
- `app/src/brain/map/BaselineMapper.ts`, `app/src/brain/slam/ParticleFilter.ts`, `app/src/runtime/liveMap.ts`: optional starting grid (copied per owner, so particles share it copy-on-write).
- `app/src/runtime/roomStorage.ts`: `expo-file-system` storage under `Paths.document/maps/<roomId>/` (`meta.json` + `grid.bin`).
- `app/src/runtime/Runtime.ts`, `index.ts`: `refreshRooms`, `saveRoom`, `loadRoom`, `deleteRoom`; snapshot `rooms`, `room`, `roomBusy`, `roomError`; loading stops autonomy and re-anchors at home; recording header names the loaded room.
- `app/src/ui/sheets/Rooms.tsx`, `Sheet.tsx`, `Map.tsx`, `AppShell.tsx`: Rooms sheet reached from a Rooms chip on the Map sheet.
- `tools/sim/checkRooms.ts`, `tools/checkSim.ts --rooms`: two-day simulator check.
- Docs: ADR-026, 02, 07 §10, 09, 11, 13, AGENTS.md, `docs/manual-tests/phase-7-rooms.md`.

## Verification

- Verification level reached: **Level 4** (simulator). Phone not tested.
- `bun run typecheck`, `bun run lint`, `bun run test` (28 pass), `bun run check:sim`, `bun run check:replay` pass.
- `bun tools/checkSim.ts --rooms`: with home placed exactly, combined coverage and precision hold in all three rooms (box-center 70.1% / 0.743, l-shape 35.8% / 0.904, cluttered 59.4% / 0.724). With home 2 cm and 2° off, cluttered precision drops to 0.442.

## Not verified

- Phone and BB-8 ([manual test](../../docs/manual-tests/phase-7-rooms.md)).

## Decisions and questions

- Day 2 with a loaded map explores frontiers day 1 left, which in `l-shape` are far from home; it adds less coverage in 4 minutes than a fresh day 2 does on its own. The gate is coherence (nothing lost, walls land on walls), not coverage gained.
- Replay does not reconstruct a preloaded map; the recording only names the room.

## Next steps

1. Run the phone test over two days.
