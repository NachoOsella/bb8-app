# Session 2026-12-09: Ceramic UI for Diagnostics, Patrol, recording, and Sessions

## Task

Wire the Phase 1B and Phase 2 runtime into the Ceramic UI without tabs.

## Changes

- Drive: Aim, Patrol, and Record keys above the discs. While patrolling or recording, a live panel replaces the light color. Header links open Sessions and Diagnostics (also on Connect).
- New `ui/sheets/`. A sheet replaces Drive's header and middle but not its discs: unmounting `Joystick` calls `emergencyStop`, which would end Patrol, and STOP must stay reachable.
- Marks fire on touch start, because the joystick holds the JS responder and blocks `onPress`.
- `ErrorBanner` also shows `sessionError`. Screen kept awake while patrolling or recording.
- Doc 09 and the Phase 1A and 2 manual tests match.

## Verification

- Verification level reached (docs/14-agent-workflow.md §2.5): Level 1 + Android JS bundle export. No tests added (doc 12).
- In a throwaway react-native-web harness: layouts at 360×640 and 360×800; 40 telemetry updates caused no `Joystick`, `ColorPicker`, or `SpeedSwitch` re-render; the joystick stayed mounted through opening a sheet and starting Patrol.

## Not verified

- Anything on the phone or BB-8, including sharing, keep-awake, Back, and marks with a thumb on the joystick ([manual test](../../docs/manual-tests/phase-2.md)).

## Next steps

1. Run the Phase 2 manual test.
2. Runtime: expose why Patrol ended. On a sensor timeout it returns to manual within 0.5 s and the UI cannot say why.
3. Recordings have no label prompt; `startRecording` is called without one.
