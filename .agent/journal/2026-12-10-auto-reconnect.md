# Session 2026-12-10: Reconnect after a drop, keeping the map

## Task

Any disconnect reset the live map, and reconnecting was always manual, so a brief BLE drop lost a whole mapping session.

## Changes

- `runtime/reconnect.ts`: `Reconnector` retries the last robot after 1, 3 and 8 s.
- `runtime/Runtime.ts`: an unexpected drop from `ready` keeps the map and starts the retries; Disconnect, a manual connect or scan, Bluetooth off, backgrounding and dispose cancel them. Reconnecting to the same robot shows the kept map, paused and with autonomy blocked (the existing `lifted` state, with its own notice) until **I'm at home**. Snapshot field `reconnecting`; the connect screen says so.
- `runtime/liveMap.ts`: `resumeAfterReconnect()` restarts the odometry reference and resends every chunk.
- `FakeTransport.dropLink()` for tests. One critical test: a drop reconnects on its own, keeps the path, sends no motion, and Explore waits for **I'm at home**.
- ADR-024, doc 05, `docs/manual-tests/reconnect.md`.

## Verification

- Typecheck (app and tools), lint, 25 tests, `check:sim`. The new test fails without the runtime change.

## Not verified

- Anything on the phone: whether BB-8 accepts a new connection seconds after a drop (doc 05 says a stuck link can leave it busy until it sleeps), and how well the kept map lines up after **I'm at home**.

## Notes

- Stacked on `fix/motion-safety` (connect takes about 1.3 s with the fake clock there).
