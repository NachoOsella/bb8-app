# 13 — Roadmap

Short phases, each with a usable result and verifiable **acceptance criteria**. `SIM` = can be completed without hardware; `PHONE` = requires the phone and robot at some point.

> **Revision 2 (2026-12-09).** Following external review: added a hardware check before everything else, split Phase 1, moved `Patrol` to Phase 2, replaced the web UI with an HTML viewer (ADR-015), defer heavy native dependencies until needed (ADR-017), added an exit criterion to Phase 5, reduced the personality scope, and moved ML to "ideas for later."

## Estimated effort

Assumption: ~6–10 hours per week (study + work), agents write much of the TypeScript, and the person handles builds, robot tests, and review.

| Phases | Result | Estimate |
|---|---|---|
| 0–2 | Manual control, Patrol, sensors, recording, measurements | 4–6 weeks |
| 3–4 | Simulator, replay, viewer, simple live map | 4–6 weeks |
| 5 | Particle SLAM (or return to baseline) | 4–8 weeks |
| 6 | Autonomy | 4–6 weeks |
| 7–8 | Persistent rooms, sounds, and gestures | 3–5 weeks |

Total through Phase 8: **5 to 8 months**. Something usable and fun (drive + Patrol + simple map) in **2 to 3 months**.

---

## Phase 0 — Hardware, skeleton, and BLE spike (SIM + PHONE)

### 0.1 Hardware check (before programming)

- [ ] Charge the BB-8 overnight; confirm that it powers on and holds its charge. It has been unused for years, so the battery may be degraded.
- [ ] With a generic BLE app (for example, nRF Connect), confirm that it advertises a `BB-…` name and view its services. Record the properties of each characteristic (`WRITE`, `WRITE_NO_RESPONSE`, `NOTIFY`) in doc 04 §2.2.
- [ ] Check the head: magnets are secure and it rotates freely.

### 0.2 Skeleton

- [ ] Expo project (TypeScript) in `app/`, **without** Skia or audio yet (ADR-017).
- [ ] Jest + `tsc --noEmit` + ESLint with layer boundaries (doc 02). Keep `check:sim` and `check:replay` scripts separate from `npm test`.
- [ ] `shared/`: `Result`, seeded RNG, angles (`norm360`, `wrap`).
- [ ] Verify Android toolchain on Linux (doc 12); use EAS Build as a fallback if the PC cannot build.

### 0.3 BLE spike (ADR-005)

Criterion: **the first one that works stays.** Test in this order: `react-native-ble-manager` → `react-native-ble-nitro` → `react-native-ble-plx` → custom Kotlin Expo module fallback.

- [ ] Scan, connect, handshake, red LED.
- [ ] **Measure battery runtime:** let the robot rotate slowly in circles until it shuts off; record the minutes in doc 03.
- [ ] Update ADR-005.

**Acceptance:** `npm test` runs on Linux; the phone turns on the BB-8 LED; actual battery runtime is known.

## Phase 1A — Drive it from the phone (SIM + PHONE)

- [ ] Minimal `protocol/`: packet, checksum, collector (with `dlen` validation), `ping`, `wake`, `set main LED`, `roll`, `stop`.
- [ ] `transport/`: `NativeBleTransport` (no dedicated tests).
- [ ] `controller/`: `CommandQueue` (`stop` priority, `roll` without response, keepalive, timeout), connection and minimal startup.
- [ ] UI: Connect and Drive (joystick heartbeat, color, Stop).

**Acceptance:** drive the BB-8 with the joystick for 5 minutes without disconnections or spontaneous stops; `stop` on release is immediate (manual report).

## Phase 1B — Complete control (SIM + PHONE)

- [ ] Remaining doc 04 §4 commands that will be used; back light; *aim* flow.
- [ ] `FakeTransport` (for controller tests).
- [ ] Diagnostics screen (recent packets in hex, latency).
- [ ] Resolve D2 (`roll` 4 vs 5 bytes) and D5 (LED 3 vs 4 bytes).

**Acceptance:** *aim* works; Diagnostics shows `MRSP 00` responses.

## Phase 2 — Sensors, recording, Patrol, and measurements (SIM + PHONE)

- [ ] Streaming (doc 04 §6.5), collisions, battery, sleep warning; `requestMTU` (doc 05).
- [ ] `recorder/` using the new `expo-file-system` API (doc 11) and Sessions screen with sharing.
- [ ] `Patrol` behavior (doc 08) as a session collector.
- [ ] Resolve D1, D3, Q5 (collision sign), Q15 (yaw sign), Q16 (motion timeout).
- [ ] Measurements from doc 03.

**Acceptance:** at least 5 sessions exported to the PC (1 m square, front and side collisions, one 90° turn, 2 Patrol sessions); doc 03 has real measurements.

## Phase 3 — Simulator, replay, viewer, and simple map (SIM)

- [ ] Simulator (doc 11 §3) calibrated with Phase 2 measurements.
- [ ] Replay CLI (doc 11 §2).
- [ ] HTML viewer in `tools/viewer/` (doc 11 §4, ADR-015).
- [ ] `brain/map/` + **baseline**: occupancy map over raw odometry with doc 07 §5 models and re-anchoring (doc 07 §12).

**Acceptance:** a real session is visible in the viewer with its baseline map; the simulator produces sessions with `truth.json`; the viewer overlays the ground-truth map.

## Phase 4 — Live map on the phone (SIM + PHONE)

- [ ] Check if the phone supports Vulkan → choose `react-native-skia` 3.x or `@shopify/react-native-skia` 2.x (doc 09).
- [ ] `MapCanvas` (doc 09): images by chunk with revisions, layers, zoom, follow robot.
- [ ] "I'm at home" button (re-anchor).

**Acceptance:** the baseline map is drawn live while driving or patrolling, without blocking the joystick.

## Phase 5 — Particle SLAM (SIM)

- [ ] `brain/slam/` (doc 07): vector model, corrected likelihoods, wall segments, resampling, events, hysteresis.
- [ ] Doc 07 §13 metrics in the CLI, always compared against the baseline.
- [ ] **Exit criterion** (doc 07 §12): if the filter does not outperform the baseline after ~4 weeks, record an ADR and continue with the baseline.

**Acceptance:** doc 07 §12 criterion met, or an exit ADR is recorded.

## Phase 6 — Autonomy (SIM + PHONE)

- [ ] `Explore`, `WallFollow`, `GoTo`, `ReturnHome`, `Relocalize` (doc 08).
- [ ] A* with two-level inflation and smoothing; hysteresis path following; stuck detection; soft collision; frontier blacklist.
- [ ] "Tap to go" in the UI.

**Acceptance:** doc 08 §7 simulator criteria are met; at home, explore a room of about 3 × 3 m (in sessions sized to battery runtime) and return home.

## Phase 7 — Persistent rooms (SIM + PHONE)

Only after single-session mapping works well.

- [ ] Save/load maps per room; always start from home (doc 07 §10).

**Acceptance:** two sessions on different days produce a coherent combined map.

## Phase 8 — Personality (reduced scope) (SIM + PHONE)

- [ ] Install `react-native-audio-api` (only now, ADR-017).
- [ ] Mood, sound recipes tied to SLAM events, colors.
- [ ] Basic gestures (look around, nod, shake no, tremble).
- [ ] Suppress collisions during gestures.

**Acceptance:** sounds and colors reflect SLAM events during exploration; gestures do not pollute the map.

---

## Ideas for later (no phase)

- **Lightweight ML** (formerly Phase 9): collision classifier and drift model, only if a measured metric justifies them and enough collisions have been labeled.
- **Choreographed dances**, choreography editor, and firmware macros (D4).
- Isometric "3D" map view.
- PC BLE CLI (`@abandonware/noble` is nearly unmaintained; the phone already covers this use).
- Global relocalization without home.
- iOS.
- Camera as an observation source (ADR-006).
