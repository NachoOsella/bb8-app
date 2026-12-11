# 13 — Roadmap

Short phases, each with a usable result and verifiable **acceptance criteria**. `SIM` = can be completed without hardware; `PHONE` = requires the phone and robot at some point.

> **Revision 3 (2026-12-09).** Adds the gated Phase 9 under ADR-019 and supersedes the previous roadmap's ML deferral. Revision 2 followed external review: it added a hardware check before everything else, split Phase 1, moved `Patrol` to Phase 2, replaced the web UI with an HTML viewer (ADR-015), deferred heavy native dependencies until needed (ADR-017), added an exit criterion to Phase 5, and reduced the personality scope.

## Current status

As of v0.3.0 (2026-12-10):

Phases 0.2, 1A, 1B, **Phase 2 code** (`protocol/` streaming & collisions, `transport/` with accepted `react-native-ble-manager` 13.0.3 per ADR-005, `controller/`, `brain/behaviors/patrol.ts`, `recorder/` NDJSON v1, `runtime/`, and the HUD `ui/` (ADR-022) with Drive, Aim, Patrol, Recording, Sessions, and Diagnostics), **Phase 3** (`brain/map/` ChunkedGrid + raster + raw-odometry baseline, `sim/` + `SimTransport`, `tools/sim/` + `tools/replay/` CLIs, and the offline Ceramic `tools/viewer/index.html`), **Phase 4 code** (`runtime/liveMap.ts`, `react-native-skia` 3.14 Vulkan `MapCanvas`, Map sheet with "I'm at home" re-anchor, and gesture-handler multi-touch STOP/joystick), **Phase 5** (`brain/slam/` Rao-Blackwellized particle filter independently reviewed, dual baseline/SLAM replay & `checkSim --exit-check` metrics, runtime opt-in `mapper: 'baseline' | 'slam'` defaulting to baseline per **ADR-021**, Map UI particle cloud/halo/confidence layers, and HTML viewer SLAM comparison), **Phase 8 code** (`expression/` mood, synthesized sounds, light flashes and gestures, Personality sheet, `react-native-audio-api`, ADR-027), **Phase 7 code** (room maps saved and loaded from home, Rooms sheet, `checkSim --rooms`, ADR-026), and **Phase 6 code** (`brain/planning/` chunk-cached two-level inflated `CostMap`, deterministic A* with hard-cell escape & smoothing, single-pass frontiers & blacklist, hysteresis `PathFollower`; `brain/behaviors/` `Explore`, `WallFollow`, `GoTo`, `ReturnHome`, `Relocalize`, `AutonomyController`, soft collision & lift/battery safety; `runtime/` autonomy loop + 500 ms watchdog + `inspectCell`; HUD Map Tap-to-Go, long-press diagnostic, planned route & frontiers layers, and `Explore`/`Return home` controls; viewer route & frontier layers; and `tools/checkSim.ts --autonomy`) are implemented with passing typecheck (app + tools), layer-boundary lint, `check:sim` (30 Patrol + autonomy smoke), `check:replay`, and 30 tests (~85 ms). Phase 1A + Aim verified on Android + `BB-533B`; Phase 2 hardware checklist (`docs/manual-tests/phase-2.md`), Phase 4 phone test (`docs/manual-tests/phase-4-map.md`), HUD, steering, and drive-feel phone test (`docs/manual-tests/hud-steering.md`, ADR-023), Phase 6 autonomy phone test (`docs/manual-tests/phase-6-autonomy.md`), Phase 7 rooms phone test (`docs/manual-tests/phase-7-rooms.md`), Phase 8 personality phone test (`docs/manual-tests/phase-8-personality.md`), battery runtime measurement, simulator noise calibration against real sessions (yaw sign and nominal speed are done), and SLAM re-evaluation after Phase 2 + Phase 6 `WallFollow` remain open.

## Estimated effort

Assumption: ~6–10 hours per week (study + work), agents write much of the TypeScript, and the person handles builds, robot tests, and review.

| Phases | Result | Estimate |
|---|---|---|
| 0–2 | Manual control, Patrol, sensors, recording, measurements | 4–6 weeks |
| 3–4 | Simulator, replay, viewer, simple live map | 4–6 weeks |
| 5 | Particle SLAM (or return to baseline) | 4–8 weeks |
| 6 | Autonomy | 4–6 weeks |
| 7–8 | Persistent rooms, sounds, and gestures | 3–5 weeks |
| 9 | Map completion and RL exploration | Estimate after Phase 5/6 readiness and CPU benchmark |

Total through Phase 8: **5 to 8 months**. Phase 9 is a separate optional effort and is not included in that estimate. Something usable and fun (drive + Patrol + simple map) in **2 to 3 months**.

---

## Phase 0 — Hardware, skeleton, and BLE spike (SIM + PHONE)

### 0.1 Hardware check (before programming)

- [ ] Charge the BB-8 overnight; confirm that it powers on and holds its charge. It has been unused for years, so the battery may be degraded.
- [ ] With a generic BLE app (for example, nRF Connect), confirm that it advertises a `BB-…` name and view its services. Record the properties of each characteristic (`WRITE`, `WRITE_NO_RESPONSE`, `NOTIFY`) in doc 04 §2.2.
- [ ] Check the head: magnets are secure and it rotates freely.

### 0.2 Skeleton

- [x] Expo project (TypeScript) in `app/`, **without** Skia or audio yet (ADR-017).
- [x] `bun:test` + `bun run typecheck` + ESLint with layer boundaries (doc 02). Keep `check:sim` and `check:replay` scripts separate from `bun test`.
- [x] `shared/`: `Result`, seeded RNG, angle normalization and frame conversion.
- [ ] Verify Android toolchain on Linux (doc 12); use EAS Build as a fallback if the PC cannot build.

### 0.3 BLE spike (ADR-005)

Criterion: **the first one that works stays.** Test in this order: `react-native-ble-manager` → `react-native-ble-nitro` → `react-native-ble-plx` → custom Kotlin Expo module fallback.

- [ ] Scan, connect, handshake, red LED.
- [ ] **Measure battery runtime:** let the robot rotate slowly in circles until it shuts off; record the minutes in doc 03.
- [ ] Update ADR-005.

**Acceptance:** `bun test` runs on Linux; the phone turns on the BB-8 LED; actual battery runtime is known.

## Phase 1A — Drive it from the phone (SIM + PHONE)

- [x] Minimal `protocol/`: packet, checksum, collector (with `dlen` validation), `ping`, `wake`, `set main LED`, `roll`, `stop`. *(Independently reviewed.)*
- [x] `transport/`: `NativeBleTransport` (no dedicated tests; pending Android phone verification).
- [x] `controller/`: `CommandQueue` (`stop` priority, `roll` without a robot reply, keepalive, timeout), connection, and minimal startup at the default MTU.
- [x] `FakeTransport` for critical controller tests.
- [x] UI: Connect and Drive (joystick heartbeat, color, Stop). *(Pending Android phone verification.)*

**Acceptance:** drive the BB-8 with the joystick for 5 minutes without disconnections or spontaneous stops; `stop` on release is immediate ([manual test](manual-tests/phase-1a.md)).

## Phase 1B — Complete control (SIM + PHONE)

- [x] Remaining doc 04 §4 commands that will be used; back light; *aim* flow. *(Verified on phone + `BB-533B`.)*
- [x] Diagnostics screen (recent packets in hex, latency). *(Pending Phase 2 phone test.)*
- [x] Resolve D2 (`roll` 4 vs 5 bytes — 5 bytes confirmed on `BB-533B`) and D5 (LED 3 vs 4 bytes — 3 bytes confirmed on `BB-533B`).

**Acceptance:** *aim* works; Diagnostics shows `MRSP 00` responses.

## Phase 2 — Sensors, recording, Patrol, and measurements (SIM + PHONE)

- [x] Streaming (doc 04 §6.5), collisions, and battery notifications using the default ATT MTU. *(Independently reviewed; pending phone test.)*
- [x] `recorder/` using the new `expo-file-system` API (doc 11) and Sessions screen with sharing. *(Pending phone test.)*
- [x] `Patrol` behavior (doc 08) as a session collector. *(Pending phone test.)*
- [ ] Resolve D1, D3, Q5 (collision sign), Q16 (motion timeout).
- [ ] Measurements from doc 03.

**Acceptance:** at least 5 sessions exported to the PC (1 m square, front and side collisions, one 90° turn, 2 Patrol sessions); doc 03 has real measurements. See the [manual test](manual-tests/phase-2.md).

## Phase 3 — Simulator, replay, viewer, and simple map (SIM)

- [x] Simulator (doc 11 §3) — implemented with provisional defaults; recalibrate once Phase 2 real measurements are recorded.
- [x] Replay CLI (doc 11 §2).
- [x] HTML viewer in `tools/viewer/` (doc 11 §4, ADR-015).
- [x] `brain/map/` + **baseline**: occupancy map over raw odometry with doc 07 §5 models and re-anchoring (doc 07 §12).

**Acceptance:** simulated sessions produce `truth.json` and render with ground-truth overlay and baseline map in `tools/viewer/index.html`; real-session viewer check awaits Phase 2 recordings.

## Phase 4 — Live map on the phone (SIM + PHONE)

- [x] Check if the phone supports Vulkan → POCO X8 Pro supports Vulkan; installed `react-native-skia` 3.14.0 + `react-native-gesture-handler` 3.3.0 + `react-native-reanimated` 4.7.1 + `react-native-worklets` 0.13.0 (doc 09, doc 03).
- [x] `MapCanvas` (doc 09): images by chunk with revisions, layers, zoom, follow robot. *(Implemented; pending Android native rebuild & phone test.)*
- [x] "I'm at home" button (re-anchor). *(Implemented; pending phone test.)*

**Acceptance:** the baseline map is drawn live while driving or patrolling, without blocking the joystick ([manual test](manual-tests/phase-4-map.md)).

## Phase 5 — Particle SLAM (SIM)

- [x] `brain/slam/` (doc 07): vector model, corrected likelihoods, wall segments, resampling, events, hysteresis. *(Independently reviewed; 3 critical tests + footprint-overlap regression test added.)*
- [x] Doc 07 §13 metrics in the CLI, always compared against the baseline (`tools/replay/`, `tools/checkSim.ts --exit-check`, Ceramic Map UI particle/halo/confidence layers, and HTML viewer comparison).
- [x] **Exit criterion** (doc 07 §12): simulator exit suite (`0.972 m` best-particle / `0.353 m` mean-pose ATE vs `0.278 m` baseline across 60 Patrol runs) did not meet ≥ 25% ATE reduction and real sessions are not yet recorded; recorded **ADR-021** keeping `BaselineMapper` with home re-anchoring as the default live mapper while retaining `ParticleFilter` in replay and opt-in `RuntimeOptions.mapper = 'slam'` to re-evaluate after Phase 2 calibration and Phase 6 `WallFollow`/`ReturnHome`.

**Acceptance:** doc 07 §12 exit ADR (**ADR-021**) recorded; ready to continue to Phase 6 on the baseline and revisit SLAM adoption once real drift and wall-following data exist.

## Phase 6 — Autonomy (SIM + PHONE)

- [x] `Explore`, `WallFollow`, `GoTo`, `ReturnHome`, `Relocalize`, and `AutonomyController` + safety detectors (`app/src/brain/behaviors/`, `app/src/runtime/` with 500 ms watchdog critical test). *(Code complete; pending phone test.)*
- [x] A* with two-level inflation, hard-cell escape, and smoothing; chunk-cached `CostMap`; single-pass frontiers with median & blacklist; hysteresis path following; stuck detection; soft collision (`app/src/brain/planning/` + 2 critical A* tests).
- [x] "Tap to go", long-press cell inspection, planned route & frontiers Skia layers, and `Explore`/`Return home` keys in the HUD Map UI (`app/src/ui/`) and offline viewer (`tools/viewer/index.html`). *(Pending phone test.)*

**Acceptance:** simulator benchmarks (`bun tools/checkSim.ts --autonomy`): `GoTo` 100/100 (< 15 cm, 0 collisions), chair-leg `WallFollow` exit passed, explicit `ReturnHome` 5/5 within 7.6 cm, `Explore` contacted 93–100% of true walls (66.8–82.9% mapped within 1 cell due to baseline odometry drift per ADR-021). Phone + BB-8 room exploration and return-home test pending ([manual test](manual-tests/phase-6-autonomy.md)).

## Phase 7 — Persistent rooms (SIM + PHONE)

Only after single-session mapping works well.

- [x] Save/load maps per room; always start from home (doc 07 §10, ADR-026). Code, simulator check (`bun tools/checkSim.ts --rooms`) and critical test done; [phone test](manual-tests/phase-7-rooms.md) open.

**Acceptance:** two sessions on different days produce a coherent combined map.

## Phase 8 — Personality (reduced scope) (SIM + PHONE)

- [x] Install `react-native-audio-api` (only now, ADR-017).
- [x] Mood, sound recipes tied to SLAM events, colors (ADR-027: tied to the events the default baseline and autonomy emit; SLAM's `Lost`/`Relocalized` when SLAM is on).
- [x] Basic gestures (look around, nod, shake no, tremble).
- [x] Suppress collisions during gestures. Code and both critical tests done; [phone test](manual-tests/phase-8-personality.md) open.

**Acceptance:** sounds and colors reflect SLAM events during exploration; gestures do not pollute the map.

---

## Phase 9 — ML applied to mapping and exploration (SIM + PC + PHONE)

Phase 9 is after Phase 8 and does **not** block any earlier phase. It requires working Phases 5 and 6. Before starting, confirm that Phase 5 adopted the particle filter. If Phase 5 exited to the raw-odometry baseline under doc 07 §12, stop and re-plan Phase 9 in an ADR before implementation; do not silently assume the designed ML inputs still apply. Phase 9A comes first; 9B additionally requires a 9A model that passed its own activation gate. Full design: doc 18.

### Phase 9A — Supervised map completion

- [ ] Freeze and version the Float32 model/feature manifest (`weights.bin` + `manifest.json`, tensor shapes, model version, SHA-256); confirm the pure TypeScript inference contract in `app/src/brain/ml/` and the no-allocation forward workspace.
- [ ] Generate synthetic sparse-map/ground-truth pairs from at least thousands of randomized room layouts with the TypeScript simulator and project SLAM. Split train/validation/test by base room layout, not episode or seed.
- [ ] Train a small U-Net with depthwise-separable convolutions in `tools/ml/map-completion/` using CPU-capable Python/PyTorch. Intel Arc is optional; use native PyTorch XPU wheels if available, not IPEX. Record actual training time, exported bytes, workspace, operations, and phone latency as measurements.
- [ ] Implement the separate predicted-map layer and render predictions distinctly. Verify that predicted occupancy only adds soft A* cost and never blocks a route or mutates confirmed SLAM occupancy.
- [ ] Compare with no prediction and classical wall-segment extrapolation on at least 100 held-out simulator room layouts. Freeze the probability threshold on validation data.
- [ ] Evaluate, but do not train, on at least 3 manually surveyed real rooms with at least 2 sessions per room.

**9A activation criteria:** on held-out simulation and surveyed real rooms, predicted occupied cells achieve precision ≥ 0.90 and false-positive rate ≤ 0.05 on true-free unknown cells. Simulation recall at that precision is at least 10 percentage points above classical wall extrapolation; real-room recall is higher than the classical alternative. Report the false-positive invented-wall rate and confidence intervals. If either evaluation gate fails or is inconclusive, keep the model disabled and record the evidence; the rest of the app remains on the confirmed map.

### Phase 9B — PPO exploration policy (Active SLAM)

- [ ] Only after 9A passes: freeze/version the 15 × 15 × 3 observation crop, 10 scalar features, seven-action schema, reward configuration, and `bb8-rl-rollout` version.
- [ ] Build Bun workers in `tools/ml/rl/` that run complete simulator episodes with training SLAM N ≈ 30–40; transfer one versioned observation/action/reward/log-probability buffer per completed episode to Python, not per step.
- [ ] Train PPO in Python/PyTorch, with CPU as the required path. Apply documented domain randomization each episode and retain fixed held-out validation/test suites.
- [ ] Implement `RlExplore` as a high-level action selector only. Dispatch through existing `GoTo`, `WallFollow`, `Relocalize`, and `ReturnHome`; keep speed limits, Stop, battery handling, and existing safety fallback.
- [ ] Evaluate the exported policy with full SLAM N = 150 using `bun run check:sim` against classic `Explore` on at least 100 held-out episodes across at least 5 layout categories.
- [ ] Add the Classic / RL switch to the Map screen, with Classic as default and RL unavailable unless the model passes validation and its manifest/hash is valid.
- [ ] Run alternating Classic/RL paired sessions from home under the same fully charged start condition, room, speed limits, and procedure; aim for at least 3 pairs if battery runtime permits.

**9B activation criteria:** in held-out simulation, improve true-wall coverage per minute by ≥ 15% and coverage per collision by ≥ 10%; ATE is no more than 5% worse than Classic; return-home success is ≥ 95%. In real paired sessions, the predeclared primary coverage metric must beat Classic, the secondary coverage metric and return-home/localization error must not worsen, and there must be no safety failure. If real results are too few or inconclusive, leave RL disabled and collect more evidence.

All numeric criteria are proposed design gates, not verified results. The estimated parameter counts, model sizes (about 500 KB maximum design budget per artifact), operation counts, training hours, and few-millisecond phone inference objective are all **to measure**, not runtime guarantees. `bun test` adds only the single `brain/ml` PyTorch-reference/determinism test from doc 12; broader evaluation uses opt-in simulator/replay and manual real-session comparison.

**Phase 9 acceptance:** each enabled model passes its simulator and real-session gate. A model that does not pass remains disabled; close/re-plan the ML branch with an ADR rather than weakening the safety or evidence criteria.

---

## Ideas for later (no phase)

- **Learned motion controller:** local navigation policy at 10 Hz, trained on a dynamics model learned from real recordings.
- **Tactile detector:** 1D-CNN or GRU over IMU data to classify real collisions, false collisions, scrapes, and robot-lifted events.
- **Choreographed dances**, choreography editor, and firmware macros (D4).
- Isometric "3D" map view.
- PC BLE CLI (`@abandonware/noble` is nearly unmaintained; the phone already covers this use).
- Global relocalization without home.
- iOS.
- Camera as an observation source (ADR-006).
