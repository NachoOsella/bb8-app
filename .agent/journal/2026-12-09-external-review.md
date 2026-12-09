# Session 2026-12-09 — Corrections after external review

## Task

Apply the conclusions of a critical review of the plan by another model, along with the developer's decisions, to the documentation.

## Developer decisions

- **Battery:** its runtime is unknown (unused for years) → measure it in Phase 0.1 before programming.
- **Head:** map with the head attached.
- **SLAM:** corrected particle filter, with a baseline and exit criterion (recommendation accepted).
- **No web UI:** the separate HTML viewer is accepted.

## Changes

- **Doc 07 (rewritten):** free-space likelihood only over occupied cells and new cells (P1); vector motion model with scale in the state (P2); collision likelihood by distance, wall segments, N = 150, home re-anchoring, baseline, and exit criterion (P3); initial pose θ = π/2 and `YAW_SIGN` (P6); collision marked behind the tangent plane and copy-on-write by owner (P16); test for "no bias in empty space."
- **Doc 08 (rewritten):** two-level inflation, exit from inflated cells, `ReturnHome` with an approach point, corrected wall-following geometry with exits and corners (P5); frontier segments with median and blacklist, critical battery, `norm360` and hysteresis (P15); lifted robot (P19); `Patrol` in Phase 2.
- **Doc 04:** wait after wake, GATT write types to verify, `roll` without response, 60 s inactivity, keepalive, D5 (LED) and D6 (motion timeout), validated `dlen`, 22-byte packets and MTU, yaw range (P4, P8, P9, P13).
- **Docs 05/06:** BLE candidates (+ `react-native-ble-nitro`, Kotlin fallback, "first one that works"), MTU, `CommandQueue` with two command classes and keepalive, joystick heartbeat, inverted Y axis (P4, P9, P11, P20).
- **Doc 02:** `transport/testing/`, `sim/`, `runtime/adapters.ts` (P14); limit of a watchdog on single-threaded JS (P17); new `expo-file-system` API (P10).
- **Doc 09:** snapshots with chunks by revision and `fullRefresh` (P12); Skia package depending on Vulkan; "I'm at home" button; no web.
- **Doc 11:** `FileHandle` for recording, `adb exec-out run-as`, new header fields, HTML viewer (§4) (P10).
- **Doc 12:** NDK/CMake, low-resource PC, EAS; 3 new critical tests (~18 total); no PC BLE CLI.
- **Doc 13 (rewritten):** Phase 0.1 hardware check, Phase 1 split, Patrol in Phase 2, deferred dependencies, Phase 5 exit criterion, Phase 8 reduced, ML and dances moved to "ideas for later," effort estimate.
- **Doc 01:** ADR-015 (no web), ADR-016 (`roll` without response, keepalive, 60 s), ADR-017 (deferred dependencies, Skia), ADR-018 (SLAM corrections); ADR-005, 007, 009, 011, 012, 014 reviewed.
- **AGENTS.md, skills, doc 03, 10, 14, 15, 16:** aligned.

## Not adopted, and why

- **Record the LED with 4 bytes:** `spherov2` uses 3 and it works; left as D5.
- **Assume a 2 s motion timeout:** there is no evidence that it is enabled by default; left as D6, but keepalive was adopted anyway.
- **Pose graph:** deferred due to the data-association problem of indistinguishable collisions (ADR-007).
- **`react-native-ble-manager` "WIP plugin":** could not be confirmed in the package reviewed.

## Not verified

- Nothing was tested with the robot. New values (wait after wake, MTU, keepalive) are design decisions to validate in Phases 0–2.

## Next steps

1. Phase 0.1: charge the BB-8, check whether it powers on and holds a charge; inspect GATT properties with a BLE app.
2. Phase 0.2–0.3: lightweight Expo skeleton and BLE spike with battery measurement.
