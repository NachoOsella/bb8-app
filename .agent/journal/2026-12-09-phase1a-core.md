# Session 2026-12-09: Phase 1A core

## Task

Implement the [Phase 1A](../../docs/13-roadmap.md#phase-1a--drive-it-from-the-phone-sim--phone) protocol, transport, controller, and runtime without changing the screens.

## Changes

- Added the v1 packet builders, response parsers, and bounded notification collector.
- Added the native BLE adapter and the scripted test transport.
- Added the robot connection and startup flow, command queue, joystick dead man and keepalive, and runtime snapshot and intents.

## Verification

- Level 2: root typecheck, lint, and Bun tests passed. Five critical tests were added; seven tests passed in total. Replay is a Phase 3 placeholder.
- Native API calls were checked against the installed 13.0.3 declarations. This does not verify Android BLE behavior.

## Not verified

- Independent protocol review is pending. The [manual test](../../docs/manual-tests/phase-1a.md) needs the Connect and Drive screens and an Android phone with a charged BB-8.
- The firmware motion timeout and five-byte roll behavior are still open (doc 04 D2 and D6). The 500 ms joystick dead man needs a running JS thread and an intact BLE link.

## Next steps

1. Review the protocol against doc 04 and wire the screens to `src/runtime`.
2. Run the manual checklist on Android and record the outcome before closing Phase 1A or ADR-005.
