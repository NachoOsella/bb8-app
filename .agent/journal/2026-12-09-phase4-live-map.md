# Session 2026-12-09: Phase 4 live map runtime

## Task

Feed the Phase 3 baseline from the live controller and publish map snapshots for the separate Map sheet.

## Changes

- `app/src/runtime/liveMap.ts`: Converts locator and yaw readings, tracks bounded path and collision history, and exports copied chunks by revision.
- `app/src/runtime/Runtime.ts` and `index.ts`: Publish map updates on the 250 ms telemetry timer, log baseline poses and events, expose full snapshots on mount, and handle re-anchor, reset, and disconnect.
- Docs 09 and 11 describe the runtime and recording contracts.

## Verification

- Root typecheck, lint, and all 12 critical tests passed. No new tests were added to the suite.
- Bun smoke with `Runtime`, `SimTransport`, and an in-memory recorder exercised driving and collisions, throttled deltas, copied full snapshots, re-anchor without a stationary locator jump, NDJSON events and sample cadence, reset, and disconnect.

## Not verified

- Android rendering and hardware behavior. Run [the Phase 4 manual test](../../docs/manual-tests/phase-4-map.md) once the Map sheet is connected.

## Next steps

1. Wire the Map sheet through `app/src/runtime/index.ts` and hydrate its chunk cache on mount.
2. Run the manual test on Android.
