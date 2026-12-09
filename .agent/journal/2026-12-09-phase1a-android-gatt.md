# Session 2026-12-09: Phase 1A Android GATT fix

## Task

Address GATT write errors and disconnects reported on Android with `BB-533B`.

## Changes

- Use GATT writes with response for all command fragments without changing which Sphero packets request robot replies.
- Leave the link at its default MTU and connection priority in Phase 1A.
- On async `14` (didSleep), close the command queue before disconnecting. Do not send another motor command to the asleep robot.

## Verification

Root typecheck and lint passed. All eight Bun tests passed, including a new regression test for dropping queued commands and cancelling keepalive on didSleep.

## Next steps

Review the protocol constant independently. Rerun the [manual drive checklist](../../docs/manual-tests/phase-1a.md) with the patched Android build and check for GATT errors and unexpected disconnects.
