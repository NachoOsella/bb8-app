# Session 2026-12-09: Phase 3 logic

## Task

Implement the raw-odometry baseline mapper, deterministic simulator, and Bun simulation and replay tools. The UI and HTML viewer are separate work.

## Changes

- `app/src/shared/`: Added the quantized Ceramic map palette and the provisional yaw conversion. The runtime adapter exports the conversion.
- `app/src/brain/map/`: Added revisioned 16 × 16 chunk storage with copy-on-write, the free-space and impact rasterizers, and a raw-odometry mapper that preserves its map when re-anchored.
- `app/src/sim/` and `app/src/transport/testing/`: Added six worlds, seeded physics and locator errors, and a transport using real controller commands and fragmented v1 async RX.
- `tools/`: Added session generation, decoded and RX replay, PNG and frames export, snapshot checking, and baseline metrics. Doc 11 describes the viewer inputs and commands.

## Verification

- Root typecheck, lint, and `git diff --check` passed. 12 critical tests passed, including two new map tests.
- `bun run check:sim` passed all 30 cases for repeatability and decoded/RX parity. Mean trajectory RMSE ranged from 0.237 to 0.354 m.
- `bun run check:replay` found no repository regression fixtures. A temporary fixture matched its approved snapshot and failed after the snapshot changed.
- Bun controller smoke verified connection through `SimTransport`, a Roll without a protocol reply, five fragmented streaming frames, and disconnect.
- Viewer fixture: `/tmp/bb8-phase3-sample/`, box-center, seed 1, 45 s. RX replay decoded seven collisions with no packet errors.

## Not verified

- Real BB-8 yaw direction, frontal acceleration sign, and noise calibration are still open. Use the Phase 2 manual test and measurements.
- Viewer and on-device rendering were not tested or changed.

## Decisions and questions

- Streaming simulation supports the app's single-sample packets (doc 04 §6.5). The simulator's error defaults are provisional.
- The baseline has no spread, particle cloud, or accuracy gate. Its metrics are a reference for later SLAM checks.

## Next steps

1. Load `box-center.ndjson`, `frames.ndjson`, and `truth.json` in the separate viewer work.
2. Use real sessions to verify yaw and acceleration conventions and tune the simulator defaults.
