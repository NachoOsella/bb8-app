# Session 2026-12-09: Phase 0.2 Expo skeleton

## Task

Implement the Android-only [Phase 0.2 skeleton](../../docs/13-roadmap.md#02-skeleton) with Bun tooling.

## Changes

- `app/`: Expo SDK 58, React Native 0.88, a placeholder screen, and the first BLE candidate (`react-native-ble-manager` 13.0.3). No web entry or deferred native libraries.
- `app/eslint.config.mjs`: layer checks and an explicit `any` ban in protocol and brain code.
- `app/src/shared/`: `Result`, deterministic Mulberry32 RNG, angle utilities, and critical angle tests.
- The root `package.json` forwards the checks into `app/` without a workspace.

## Verification

- Level 2 (doc 14): typecheck, lint, and two tests passed. The tests ran in 3 ms on Bun 1.4.5. A temporary UI import of `transport/BleTransport` failed lint as expected and was removed.
- Frozen lockfile install passed. Metro exported the Android bundle, and Expo prebuild generated the Android project in a scratch directory. Its app manifest had `BLUETOOTH_CONNECT`, `BLUETOOTH_SCAN` with `neverForLocation`, and fine and coarse location capped at API 30.
- `check:sim` and `check:replay` run, but remain placeholders until Phase 3.

## Not verified

- The Android SDK tools were not available here. The Gradle build, final merged manifest, phone launch, and BLE behavior remain unverified.

## Decisions and questions

- The BLE candidate is provisional under ADR-005. Its 13.0.3 plugin uses a different tag for location permissions than its library manifest. The local plugin gives the capped permissions the matching tag for Gradle to merge.

## Next steps

1. On a machine with the Android SDK, connect a phone with USB debugging and confirm it appears in `adb devices`.
2. From `app/`, run `bunx --bun expo run:android`. Confirm that the build installs and opens the `BB-8` screen. If it fails, report the failed step and first build error. No robot or session recording is needed for this startup check.
3. Implement and run the Phase 0.3 BLE spike before closing ADR-005.
