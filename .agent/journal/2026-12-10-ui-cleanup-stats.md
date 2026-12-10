# Session 2026-12-10: Drive UI cleanup and per-session + historical stats

## Task

Declutter the Drive screen (the user reported it felt saturated with too many controls and readings at once) and add a per-session and historical stats section.

## Changes

- `app/src/recorder/stats.ts`, `schema.ts`, `Recorder.ts`, `stats.test.ts`: added pure `SessionStatsAccumulator`, `parseSessionStats`, and `aggregateHistoricalStats` (distance with >0.5 m jump rejection, duration, active drive time, peak & average moving speed, bounding area, collisions, marks breakdown, modes, battery, sample/gap counts). New recordings write optional `stats` in the v1 `footer` (backwards-compatible). Added 1 critical test verifying stats & historical aggregation invariants.
- `app/src/runtime/sessionStorage.ts`, `telemetry.ts`, `Runtime.ts`, `index.ts`: wired live per-connection `liveStats` in `Telemetry` and `RuntimeSnapshot`, read `footer.stats` in O(1), and added a `recordings/stats-cache.json` cache so older NDJSON files are parsed at most once.
- `app/src/ui/screens/DriveScreen.tsx`, `components/SpeedSwitch.tsx`, `components/SteeringSwitch.tsx`, `sheets/Setup.tsx`, `sheets/Diagnostics.tsx`, `screens/ConnectScreen.tsx`, `AppShell.tsx`:
  - Simplified Drive to a calm, spacious layout: compact single-line battery header (`Stats`, `Setup`, `Disconnect`), single-row live readout (Speed, Distance, Mode), compact segmented `SpeedSwitch`, contextual `AimCue` / `RecordingPanel` only when active, and the 4 `DriveKeys` above an uncluttered joystick + STOP area.
  - Moved occasional controls (`Steer from`, `Blue tail light`, `ColorPicker`, and `Diagnostics` entry) into a new `Setup` sheet, and moved the 15 s `SpeedTrace` chart into `Diagnostics`.
- `app/src/ui/sheets/Sessions.tsx`, `sheets/Sheet.tsx`, `format.ts`: upgraded the sheet into **Stats** with two tabs — **History** (current-connection live stats card, all-time totals/records grid, tappable recent-drives distance bar chart) and **Sessions** (per-session list + tap-to-inspect detailed breakdown, Share, and confirmed Delete).
- `docs/09-map-ui.md`, `docs/11-session-recording-replay.md`, `docs/manual-tests/hud-steering.md`: updated UI architecture, v1 footer optional `stats` + cache, and manual test steps.

## Verification

- `bun run typecheck` (app + tools), `bun run lint`, `bun test` (**23 pass, 0 fail** in ~59 ms), `bun run check:sim` (30/30 + autonomy smoke), and `bun run check:replay` all passed.
- Verified `parseSessionStats` against real `BB-533B` session `20261210-170019-manual.ndjson`: `69.9 s`, `56.4 s` active drive, `16.48 m`, `0.78 m/s` peak, `0.29 m/s` avg, `2.19 × 1.78 m`, `0` HW collisions, `5` marks (`Bump ×3, Corner ×1, Slip ×1`), `8.25 V → Low`, `697` samples, `0` BLE gaps.

## Not verified

- Visual layout, touch targets, and on-device caching on Android phone ([hud-steering.md](../../docs/manual-tests/hud-steering.md)).

## Next steps

1. Run the Android build on the phone to validate the cleaner Drive screen, Setup sheet, and Stats (History + per-session detail) alongside the Phase 2 / HUD steering checks.
