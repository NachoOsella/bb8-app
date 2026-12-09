# Session 2026-12-09 — Initial design and documentation

## Task

Document the design agreed in the initial conversation, without creating the project.

## Changes

- Created all documentation (`AGENTS.md`, `README.md`, `docs/00`–`17`) and the `.agent/` folder with skills, templates, and this journal entry.

## Design conversation overview

1. The official BB-8 app cannot be installed; the robot can be controlled over BLE with custom code.
2. The control layer should be implemented manually, reusing only the BLE communication layer.
3. Language: Python was ruled out; Rust (`btleplug`) was considered, but the app must be **mobile** → **React Native** was chosen (Flutter, Kotlin, and NitroUI were evaluated).
4. A more ambitious project with ML was requested. ARCore and the camera were ruled out due to **limited compute** (ADR-006).
5. The design settled on **collision-based SLAM** with a particle filter, 5 cm cells, a *home* point, recording, and replay (ADR-007 to ADR-010).
6. Synthesized sounds were added (the BB-8 has no speaker), along with head gestures driven by movement of the internal carriage (ADR-012, doc 10).

## Research findings

- **Important correction:** the BB-8 uses the Sphero **v1 API** (`FF FF …`), not v2. The conversation had said "v2". Confirmed by reading `spherov2` 0.12.1 (ADR-004).
- UUIDs, handshake (anti-DOS `011i3`, TX power `07`, wake `01`), 20-byte fragmentation, and 60 ms between commands come from `spherov2` (doc 04).
- Source discrepancies (collision parameter order, `roll` bytes, configure locator DLEN) are documented as D1–D3.
- `react-native-ble-plx` does not declare New Architecture support; `react-native-ble-manager` does → spike in Phase 0 (ADR-005).

## Developer testing preference

- **Critical tests only.** The developer does not want hundreds of tests that slow down development. Recorded as ADR-014 and as the policy in doc 12; `npm test` < 10 s, simulator and replay opt-in.

## Not verified

- Nothing in the protocol was tested against the real robot. The byte examples were compared against the `spherov2` code, not the BB-8.

## Next steps

1. Phase 0: create the Expo project, configure Jest/layer lint, and run the BLE spike (turn on the LED).
2. Phase 1: `protocol/` with tests using examples from doc 04 §3.5.
