# 01 — Decision log (ADR)

Every significant decision is recorded here with its context, alternatives, and consequences. To add one, use [`.agent/templates/adr.md`](../.agent/templates/adr.md) and number it in order. **Never delete an ADR**: if it changes, mark it `Superseded by ADR-XXX`.

Possible statuses: `Proposed` · `Accepted` · `Superseded` · `Pending spike` (decide through an experiment).

---

## ADR-001 — Mobile app with React Native + Expo (development build)

- **Status:** Accepted
- **Context:** The app must be mobile. The developer works on Linux and does not want Python for app code. Rust was considered (rejected: desktop BLE crates such as `btleplug` do not run on mobile), along with Flutter, native Kotlin, NitroUI, and React Native.
- **Decision:** React Native with TypeScript, using Expo with a **development build** (not Expo Go, which does not allow native modules such as BLE).
- **Rejected alternatives:**
  - *Flutter:* solid, but requires learning Dart.
  - *Native Kotlin:* most direct for Android, but UI iteration is slower and there is no web option for developing the UI on Linux.
  - *NitroUI:* a new framework that renders native views from React; its website does not mention Bluetooth and its maturity is unclear. Unnecessary risk.
  - *Rust + UniFFI:* appealing, but a lot of integration work to get started.
- **Consequences:** TypeScript throughout the logic; tests with `bun:test`; real BLE radio is tested only on the phone. (The initial idea of running the UI in a browser was rejected in ADR-015.)

## ADR-002 — Android only

- **Status:** Accepted
- **Context:** The developer's phone is Android and development is on Linux. iOS requires macOS or cloud builds and an Apple Developer account.
- **Decision:** Android is the sole target. No iOS-specific code will be written, but nothing will be done to prevent future iOS support.
- **Consequences:** BLE permissions and behavior are designed for Android 12+ (`BLUETOOTH_SCAN`, `BLUETOOTH_CONNECT`), with backward compatibility if inexpensive.

## ADR-003 — Custom protocol, BLE transport using an existing library

- **Status:** Accepted
- **Context:** The developer wants to implement the control layer themselves, but not Bluetooth communication.
- **Decision:** The BLE library only moves bytes (scan, connect, write, subscribe). Everything related to Sphero (packets, checksum, commands, parsing, streaming) is implemented by hand in `protocol/`. **No Sphero library** (`spherov2`, `sphero.js`, etc.) is used in the app; they are used as **read-only references**.
- **Consequences:** More work and more learning. The `protocol/` layer needs tests with exact bytes verified against sources.

## ADR-004 — The BB-8 uses the Sphero v1 API

- **Status:** Accepted (corrects an initial assumption from the design conversation)
- **Context:** The initial conversation referred to "API v2." Reading the `spherov2` reference library shows that class `BB8` inherits from `Ollie` → `Sphero`, which uses `controls.v1.Packet` ("Packet protocol v1.2"): packets `FF FF DID CID SEQ DLEN <data> CHK`. API v2 (`8D … D8`, with byte escaping) is for newer robots (BOLT, Mini, R2-D2, RVR).
- **Decision:** Implement API v1 over the BLE services `22bb746f-…` documented in [`04-sphero-v1-protocol.md`](04-sphero-v1-protocol.md).
- **Consequences:** The `sdk.sphero.com` documentation (targeted at RVR/v2) does not apply directly. Valid sources are Orbotix PDFs (API 1.x, Locator, Collision detection) and the code for `spherov2`, `sphero.js`, and older drivers.

## ADR-005 — Choose BLE library with a Phase 0 spike

- **Status:** Accepted (2026-12-09) — **`react-native-ble-manager` 13.0.3**
- **Context:** Candidates as of December 2026:
  - `react-native-ble-plx` 3.5.1 (released February 2026). It has its own Expo config plugin. Its compatibility table mentions only up to RN 0.74 / Expo 51; it does not explicitly declare New Architecture support.
  - `react-native-ble-manager` 13.0.3 (released December 2026). It states that from RN 0.76 onward it supports only the New Architecture (uses codegen) and includes `app.plugin.js`.
  - Current RN: 0.88; Expo SDK 58. The New Architecture is the default.
  - `react-native-ble-nitro` 1.17 (December 2026), based on Nitro Modules. Added after the external review.
- **Decision (confirmed on Android phone + `BB-533B`, 2026-12-09):** Adopted **`react-native-ble-manager` 13.0.3** — first candidate tested under "the first one that works stays." Built cleanly on Expo SDK 58 / RN 0.88.2 without native patches, scanned/connected to `BB-533B`, completed the Sphero v1 handshake, read battery state, drove smoothly, and ran Aim. Requires using GATT `write` with response consistently on `...2ba1...` (mixing `writeWithoutResponse` in `Peripheral.java` causes a write-type race on Android) and a tiny manifest plugin (`plugins/withLegacyBleLocation.cjs`) for API ≤ 30 location merge.
- **Consequences:** The `BleTransport` interface isolates the choice; changing libraries later only affects `transport/`. Phase 2 sensor streaming validation at 10 Hz remains tracked in `docs/manual-tests/phase-2.md`.

## ADR-006 — No camera or ARCore

- **Status:** Accepted
- **Context:** Scanning the room with ARCore (Depth API) to create a prior 3D map, and detecting a trained BB-8 model through the camera, were considered. Both ideas are powerful but require a native Kotlin module, a phone compatible with Depth API, and substantial computing resources.
- **Decision:** Do not use the camera. Build the map only from the robot's sensors (collisions + odometry).
- **Consequences:** The map is 2D and is built slowly (the robot must touch objects). In return, the system is lightweight and runs on any Android device. If more computing resources become available later, the architecture supports an additional observation source without changing SLAM.

## ADR-007 — SLAM with a Rao-Blackwellized particle filter

- **Status:** Accepted
- **Context:** There is no prior map and odometry drifts. Building the map requires knowing the robot's position, and localizing it requires a map. Considered: (a) occupancy map over raw odometry; (b) map + separate Monte Carlo localization; (c) SLAM.
- **Decision:** Use **Rao-Blackwellized particle filter SLAM** (FastSLAM / GMapping family): each particle carries a trajectory hypothesis and its own occupancy map. 150 particles (revised; previously 50–100).
- **Rejected alternatives:**
  - *(a)* the map "drifts" with the odometry and cannot recover.
  - *(b)* Monte Carlo localization requires a known map, which does not exist initially.
  - *EKF-SLAM with landmarks:* there are no identifiable landmarks; collisions are indistinguishable.
- **Consequences:** About 2 MB of memory in the worst case (quantized log-odds chunks); inexpensive local updates. The displayed map may "jump" when the best particle changes.
- **Review (2026-12-09):** the approach is retained, with the corrections in ADR-018 and an exit criterion. A **pose graph** over collisions (suggested by the external review) was considered and deferred: with indistinguishable collisions, the system must explicitly decide which collision corresponds to which, and a wrong match distorts the whole map; the particle filter handles that association implicitly (each particle tests its own interpretation).

## ADR-008 — 5 cm cells, raw observations as source of truth

- **Status:** Accepted
- **Context:** The user wanted smaller cells to detect small objects. The actual precision limit is position uncertainty and robot size (~7 cm sphere), not cell size.
- **Decision:** Use **5 cm** cells by default, configurable. Collisions are marked as a **Gaussian blob** proportional to uncertainty. **Raw observations** (recorded session) are the source of truth; the grid is derived and can be regenerated at another resolution.
- **Consequences:** Lowering resolution makes sense only when localization improves; measure, do not assume.

## ADR-009 — Fixed starting point ("home")

- **Status:** Accepted
- **Context:** Localization error grows over time; a known pose is the least expensive way to reduce it.
- **Decision:** Every mapping session starts with the robot at a fixed, marked place in the room (for example, placed in a corner facing a known wall). The initial pose is position `(0, 0)` with **Sphero heading 0°**, which is **θ = π/2** in the brain's internal frame (doc 07 §2). (The first version said `(0, 0, 0°)`, ambiguous between the two frames.)
- **Consequences:** The user must follow the startup ritual. In return, maps from different sessions share a frame and can be merged. Add an "I'm at home" button to re-anchor during long sessions (doc 07 §5.5).

## ADR-010 — Record everything, develop with replay

- **Status:** Accepted
- **Context:** Testing with the robot is slow: it must be charged, the floor cleared, and there is no "ground truth" for comparison.
- **Decision:** The app records every session (commands, streaming, collisions, events) in versioned NDJSON. Linux tools replay sessions, and a simulator generates synthetic sessions with a known ground-truth map.
- **Consequences:** The recording format is a stable interface with a version number ([`11-session-recording-replay.md`](11-session-recording-replay.md)). `brain/` must be deterministic with a fixed seed.

## ADR-011 — No ML at first

- **Status:** Superseded by ADR-019
- **Context:** The user requested lightweight, easy-to-train ML. Mapping does not require training.
- **Historical decision (2026-12-09, superseded by ADR-019):** At that time, ML was not scheduled in the active roadmap. A collision classifier (logistic regression or a small tree over accelerometer features) and a drift model (regression) were deferred as possible improvements. This historical decision is replaced by ADR-019, which adds a gated Phase 9 for synthetic map completion and high-level RL exploration.
- **Historical consequences:** ML was to be added only if a measured problem justified it. The current decision and constraints are in ADR-019.

## ADR-012 — Synthesized sounds, no samples

- **Status:** Accepted
- **Context:** Sounds in the original app belonged to Lucasfilm. The BB-8 has no speaker (sounds were played by the phone).
- **Decision:** Generate droid sounds through synthesis (oscillators, sweeps, FM, envelopes) using `react-native-audio-api` (Web Audio API for RN). The same code can be tested in a browser.
- **Consequences:** No rights issues; variable sounds tied to robot state. The library is not installed until Phase 8 (ADR-017). No web UI (ADR-015); recipes are played in the app's Expression screen.

## ADR-013 — Brain in JS, fixed rate, separate from UI

- **Status:** Accepted
- **Context:** SLAM and planning must not block the UI, and the UI must not block SLAM.
- **Decision:** `brain/` runs in a fixed-time loop (initially 10 Hz), consuming queued events. The UI reads a *snapshot* at 2–4 Hz. If the loop becomes expensive, move it to a worklet thread (`react-native-worklets`) without changing the API.
- **Consequences:** Interfaces are based on messages/snapshots, not mutable shared objects.

## ADR-014 — Critical tests only

- **Status:** Accepted
- **Context:** The developer explicitly requested not to end up with hundreds of tests that slow down development. With agents writing code, the natural tendency is to test everything.
- **Decision:** Test only what meets the criteria in [`12-development-testing.md`](12-development-testing.md#test-policy-critical-tests-only): silent protocol errors, physical safety, central algorithm invariants, and real bugs. `bun test` < 10 s. Simulator and replay checks are **opt-in** (`check:sim`, `check:replay`), not part of the default suite.
- **Rejected alternatives:**
  - *High coverage in every layer:* slow to run and maintain; many detail tests break with every refactor.
  - *No tests:* byte and safety errors would be found with the robot, which is slow and expensive.
- **Consequences:** UI, audio, mood, and gestures are validated manually. Agents must justify every new test against the policy.
- **Review (2026-12-09):** add 3 critical tests for silent errors identified by the external review: `Collector` recovery after corrupt `dlen`, angle conversion with negative values, and no SLAM bias in empty space. Approximately 18 tests total.

## ADR-015 — No web UI: separate HTML viewer for Linux debugging

- **Status:** Accepted (2026-12-09)
- **Context:** The initial plan ran the full app in a browser (Expo web) with the simulator. The external review noted that making Skia work (through CanvasKit/WASM), along with gestures, audio, and the file system on web, would take hours of configuration and would add nothing to the real app, which targets Android only. The developer accepted the change.
- **Decision:** Do not maintain a web app. For Linux debugging, use a **standalone HTML viewer** in `tools/viewer/` (2D canvas, no heavy dependencies) to open NDJSON sessions, replay results, and simulations with their ground-truth map (doc 11 §4). Real screens are tested only on the phone.
- **Rejected alternative:** *Expo web with `SimTransport`*: high configuration and maintenance cost.
- **Consequences:** Remove `ReplayTransport` and the "web only" panel. App UI cannot be tested without a phone; the map and algorithm can be tested with the viewer.
- **Affected docs:** 02, 05, 09, 10, 11, 12, 13, AGENTS.md, skills.

## ADR-016 — `roll` without response, keepalive, and 60 s inactivity timeout

- **Status:** Accepted (2026-12-09)
- **Context:** The plan requested a response for every command, but `roll` is sent frequently and the queue would block waiting for ACKs (a lost ACK delayed `stop`). Also, sending `roll` "only when it changes" can make the robot stop if the firmware has a motion timeout (`spherov2` resends speed every 0.8 s). And a 600 s inactivity timeout leaves the BB-8 "busy" for 10 minutes if the app dies without disconnecting.
- **Decision:** Send `roll`/`stop`/rotate with `SOP2 = FE` (no response, resets inactivity); all other commands use `FF`. Keepalive `roll` every 500 ms when `speed > 0`. Joystick heartbeat every 150–200 ms. Set inactivity timeout to **60 s** (the minimum) and send periodic `ping` while the app is open.
- **Consequences:** Each `roll` is not acknowledged (observe its effect in streaming). The robot releases itself one minute after an abrupt shutdown.
- **Affected docs:** 02, 04, 05, 06.

## ADR-017 — Defer heavy native dependencies until they are needed

- **Status:** Accepted (2026-12-09)
- **Context:** Skia, audio, and other libraries compile C++ with the NDK; on a low-resource PC, the first build may take a long time or fail due to memory. Also, `@shopify/react-native-skia` stopped at 2.14 and the current version is published as `react-native-skia` 3.x, whose backend requires **Vulkan** on Android.
- **Decision:** Phases 0–3 use the minimum native dependencies (BLE only). Add Skia in Phase 4, after checking whether the phone supports Vulkan (`react-native-skia` 3.x if supported; `@shopify/react-native-skia` 2.x otherwise). Add `react-native-audio-api` in Phase 8. Use EAS Build as a fallback if the PC cannot build.
- **Consequences:** Faster initial builds and fewer failure points at the most critical stage.
- **Affected docs:** 09, 12, 13.

## ADR-018 — SLAM corrections after external review

- **Status:** Accepted (2026-12-09)
- **Context:** An external review found numerical simulation errors in the design of doc 07: free-space likelihood penalized unknown cells (the filter "sucked" the particle cloud toward explored areas even with perfect odometry), the motion model used displacement magnitude (particles moved forward when reversing) and inflated distances through quantization, scale was modeled as independent noise, and isolated collisions provided very little information.
- **Decision:** Free-space likelihood uses only occupied cells and only new cells; vector motion model with variances proportional to distance and scale in the state; collision likelihood based on distance to a known obstacle; **wall segments** derived from wall following; N = 150; home re-anchoring; copy-on-write by owner; **baseline and exit criterion** (doc 07 §12).
- **Consequences:** See doc 07 (revision 2) and doc 08 (revision 2).

## ADR-019 — Phase 9: ML for map completion and exploration (offline PyTorch training, pure TypeScript inference)

- **Status:** Accepted
- **Context:** The project has a sparse collision-based map and a classical frontier planner. Phase 9 may improve map completion and exploration, but the developer's PC and phone have constrained resources, the simulator may not transfer to a real home, and the robot provides few real sessions because of battery runtime. App runtime must remain lightweight and testable without native ML dependencies. ADR-011 is now superseded.
- **Decision:** Add Phase 9 after Phase 8, conditional on working Phases 5 and 6; if Phase 5 exits to its raw-odometry baseline, re-plan before starting. Train a supervised map completer (9A) and a high-level PPO exploration policy (9B) only in `tools/ml/` using Python/PyTorch on CPU-capable Linux. Export Float32 weights plus a versioned JSON manifest and hash, and run inference in deterministic, allocation-free pure TypeScript under `app/src/brain/ml/`, importing only `shared/`. 9B requires a 9A model that passed its own activation gate. A model is enabled only after it beats its named classical alternative on held-out simulator and real-session metrics. Predictions remain separate from confirmed SLAM data and may only add soft A* cost; RL selects existing high-level behaviors and never controls motors.
- **Rejected alternatives:**
  - *TFLite or ONNX Runtime in the app:* adds a native runtime and platform/build surface, contrary to the lightweight Android and TypeScript-only inference constraints.
  - *RL for motor control:* exposes the robot directly to learned low-level commands, is harder to validate, and bypasses the existing classical safety/behavior layer.
  - *RL without map completion:* omits the predicted-occupancy feature required by the 9B observation and does not test the intended Active SLAM design; 9B therefore follows only after 9A is validated.
- **Consequences:** Add `brain/ml/` and the separate predicted-map layer to the brain design, plus `tools/ml/` outside the app. Keep classic `Explore` as default and fallback. CPU-only training is required; an Intel Arc GPU is optional through native PyTorch `torch.xpu` wheels, not `intel_extension_for_pytorch`. Model size, operations, training time, and phone latency are estimates to measure. The one critical ML test is a PyTorch reference-vector comparison with determinism; the default test suite remains under 10 seconds. No earlier phase is blocked by Phase 9.
- **Affected docs:** 00, 01, 02, 08, 09, 11, 12, 13, 15, 16, 17, 18, AGENTS.md, README.md, and `.agent/skills/ml-map-exploration/`.

## ADR-020 — Use Bun instead of Node/npm/Jest for tooling, scripts, and tests

- **Status:** Accepted (2026-12-09)
- **Context:** The developer prefers Bun (`bun 1.4.x`) over Node/npm for local development, package installation, running TypeScript CLI tools, and running the critical test suite. Using `bun test` also eliminates Jest, `ts-jest`, and Babel test-transform overhead, keeping installs smaller and test runs well under 1 second.
- **Decision:** Use **Bun** (`bun install`, `bun test`, `bun run`, `bunx`) as the package manager, script runner, and unit test runner for `app/` and `tools/`. Keep `bun.lock` instead of `package-lock.json`. Android builds still use standard Expo/React Native (`bunx expo prebuild`, `bunx expo run:android`).
- **Rejected alternatives:**
  - *Node + npm + Jest:* slower installs and extra Jest/TypeScript transform dependencies for a tiny critical-test suite.
- **Consequences:** Faster installs and sub-second `bun test` runs. Tests use `bun:test` (`describe`, `test`, `expect`, and injected clocks/schedulers where timing is tested). Offline TypeScript scripts in `tools/` run directly with `bun`.
- **Affected docs:** 01, 02, 05, 06, 07, 08, 11, 12, 13, 14, 18, AGENTS.md, README.md, `.agent/skills/` (exploration-planning, occupancy-slam, ble-transport, android-device-testing, session-replay-sim, ml-map-exploration), and `.agent/templates/manual-test.md`.

## ADR-021 — Keep baseline as the default live mapper until Phase 5 passes its exit criterion

- **Status:** Accepted (2026-12-10)
- **Context:** Phase 5 implemented the Rao-Blackwellized particle filter (`app/src/brain/slam/`), independent review fixes, dual baseline/SLAM replay and metrics (`tools/replay/`, `tools/checkSim.ts --exit-check`), runtime SLAM plumbing, Ceramic Skia particle/halo/confidence layers, and HTML viewer SLAM support. Across the 60-run simulator exit check (`box-center`, `l-shape`, `cluttered`, 20 seeds each, 60 s Patrol), the filter with doc 07 §9 defaults produced **0.972 m** best-particle ATE (**0.353 m** posterior-mean ATE) versus **0.278 m** for `BaselineMapper` (`−248.9%`, versus the required ≥ 25% reduction to `≤ 0.209 m`), with lower occupancy precision and recall (`0.272/0.373` before the footprint fix vs `0.566/0.620`). Diagnostic probes showed that: (a) doc 07 §9 angular and positional process noise defaults are much larger than the provisional simulator noise (causing ~51° terminal yaw spread and `Lost` in ~7.4 s before the first collision), (b) 60 s random `Patrol` produces sparse isolated hits without `WallFollow` segments or home returns, and (c) real Phase 2 BB-8 odometry measurements and the 3 required real-session viewer reviews have not been recorded yet.
- **Decision:** Keep **`BaselineMapper` with home re-anchoring as the default live mapper** in `Runtime` (`mapper: 'baseline'` default in `RuntimeOptions` and `LiveMap`), honoring doc 07 §12 ("adopt the filter only if…"). Retain `ParticleFilter` as an opt-in live mapper (`mapper: 'slam'`), as the default mapper in `tools/replay` (always comparing against `baseline` in `metrics.json`), and in `tools/checkSim.ts --exit-check`. Re-evaluate adopting `ParticleFilter` for live mapping after Phase 2 real odometry calibration and Phase 6 `WallFollow` / `ReturnHome` sessions are available (and before Phase 9 per ADR-019).
- **Rejected alternatives:**
  - *Enable `ParticleFilter` by default in live mapping now:* causes false `Lost` alerts within seconds on the phone and 3.5× worse ATE than the baseline, violating doc 07 §12.
  - *Retune `SLAM_PARAMS` tightly to the uncalibrated provisional simulator:* risks overfitting to synthetic noise before Phase 2 real measurements exist (`occupancy-slam` skill), and sensitivity probes still did not reach the ≥ 25% ATE reduction on 60 s `Patrol`.
  - *Delete `brain/slam/` immediately:* premature before Phase 2 real drift measurements and Phase 6 `WallFollow` segments (doc 07 §5.3) are available to test the filter under its intended observability conditions.
- **Consequences:** Live phone mapping remains on the reliable raw-odometry baseline with home re-anchoring; the Map UI automatically hides the `Cloud` chip and confidence prefix in baseline mode while staying ready for SLAM mode. Phase 6 (`Explore`, `WallFollow`, `GoTo`, `ReturnHome`, `Relocalize`) can proceed unblocked on the baseline map, and `ParticleFilter` remains runnable in replay and opt-in runtime for calibrated re-evaluation. Before starting Phase 9, revisit this ADR and either pass the doc 07 §12 gate or re-plan Phase 9 inputs per ADR-019.
- **Affected docs:** 01, 07, 09, 11, 13, `AGENTS.md`.

## ADR-022 — Steer from BB-8's own front, and a Star Wars HUD look

- **Status:** Accepted (2026-12-10); default steering superseded by ADR-023; the HUD look superseded by ADR-049 (Quiet cockpit). The steering frame, heading 0 at connect and the back light stay.
- **Context:** The user reported that driving is hard because they never know which way is BB-8's front: pushing the stick up always meant heading 0, an arbitrary direction until aimed, and nothing on screen or on the robot showed the front. They asked for a control that rotates with the robot and for a full redesign with a Star Wars look, from a reference image (dark sci-fi console: thin pinned lines, hexagons, coral data, cream numbers).
- **Decision:**
  - The joystick is read from a **frame**. By default (`steering: 'robot'`) pushing up drives BB-8 the way it already faces, and the dial turns with it. The frame is taken once per touch and held until the finger lifts. `steering: 'room'` ("Me" on screen) keeps up pointing away from the driver; it requires aiming.
  - Connecting sends `Set heading 0` before the locator reset, so BB-8's current facing is always heading 0. Aiming **no longer** sends `Set heading`; it only sets the `'room'` frame, so it cannot turn the live map (doc 04 §7.2).
  - BB-8's blue back LED stays on while connected (switchable), and the dial draws it in the same place.
  - The **Ceramic** look is replaced by the **HUD** in doc 09. Skia now also draws the dial, the scope, and the speed trace (ADR-017 already brought it in). Add `expo-font` as a direct dependency (Expo already installs it) and bundle **Exo 2** (SIL Open Font License) in `app/assets/fonts/`.
- **Rejected alternatives:**
  - *Re-read the robot's heading during a drag:* holding the stick sideways would spin BB-8 forever, through BLE latency.
  - *Drive the dial from IMU yaw:* its turn direction was unverified (Q15, since resolved as R9). The heading the stabilizer was last told to hold is always in the same frame as `roll`.
  - *Aurebesh or film logos:* Lucasfilm property (`AGENTS.md` rule 8).
- **Consequences:** Drive needs no aiming. If someone turns BB-8 by hand faster than it can stabilize, or its gyro drifts, the dial is off by that much; reconnecting or aiming fixes it. Needs a [phone test](manual-tests/hud-steering.md).
- **Affected docs:** 03, 04, 06, 09, `AGENTS.md`.

## ADR-023 — Steer from the driver by default, with a joystick centered where the finger lands

- **Status:** Accepted (2026-12-10). Amends ADR-022. The **Aim now** cue became a notice-slot hint and an outlined Aim key in ADR-049.
- **Context:** After driving the ADR-022 build, the user reported that control is "horrible" and unintuitive. Under its default, every touch redefined which way up goes, following a ball whose head floats freely. In the recorded session (`20261210-170019-manual.ndjson`, `BB-533B`) the thumb also landed 32–48% off-center several times, with the eyes on BB-8, which drove it off in an unintended direction at once.
- **Decision:**
  - `steering: 'room'` ("Me") is the default on every connection, with `roomFrame = 0`: up is always the same way across the room. Until BB-8 is aimed, that is the way it faced on connecting, and Drive shows a cue with **Aim now** that does not block driving. `'robot'` stays as an option.
  - Wherever the finger lands on the dial is the joystick's center. Landing drives nothing.
  - On the dial, the white square stays at the top, where pushing up goes. While aiming, BB-8 is drawn as it should end up and only the ring turns.
- **Rejected alternatives:**
  - *Keep steering from BB-8 as the default:* its meaning of up changes with every touch, the reported problem.
  - *Force Aim after connecting:* blocks driving, when many sessions start with BB-8 already facing away.
  - *Aim by marking on the dial where the blue light is, without turning BB-8:* faster, but less precise and unlike the Sphero apps. Reconsider if aiming is still awkward.
- **Consequences:** Driving is predictable from the first touch, and relative to the driver after one aim. If the driver walks around BB-8, they must aim again. Gyro drift turns the frame over long sessions (Q20); aiming again fixes it. Needs a [phone test](manual-tests/hud-steering.md).
- **Affected docs:** 06, 09, `docs/manual-tests/hud-steering.md`.

## ADR-024 — Reconnect on its own after an unexpected drop, and keep the map

- **Status:** Proposed (2026-12-10). Amends the "Unexpected disconnection" row of doc 05 §Lifecycle.
- **Context:** Any disconnect reset the live map, and the user had to reconnect by hand. A BLE link that drops for a moment (range, interference, the firmware sleeping) threw away a whole mapping session.
- **Decision:**
  - After a drop the app did not ask for (`remote`, `timeout` or `error` from `ready`), the runtime retries the same robot after 1, 3 and 8 s, then stops and shows Connect as before. The user's Disconnect, a manual connect or scan, Bluetooth turning off, or the app going to the background cancel the retries.
  - The map, path and collisions survive the drop. Reconnecting to the same robot shows them again, but startup resets BB-8's heading and locator, so the pose is unknown: the map is paused and autonomy is blocked (as after a lift) until the user taps **I'm at home** with BB-8 at home. Connecting to another robot, or disconnecting on purpose, starts a fresh map.
  - A reconnect never resumes motion or autonomy.
- **Rejected alternatives:**
  - *Keep the pose across the drop:* the locator is reset at startup and BB-8 may have rolled on after the link dropped.
  - *Retry forever:* a robot that went to sleep keeps the app busy and the battery drained; three tries cover brief drops.
  - *Reconnect when the app returns to the foreground:* doc 05 keeps that manual, to avoid surprise connections.
- **Consequences:** A brief drop costs the user one tap on **I'm at home**, not the map. If BB-8 is not put back at home before that tap, the kept map and the new odometry disagree; **Reset map** recovers. Needs a [phone test](manual-tests/reconnect.md).
- **Affected docs:** 05, `docs/manual-tests/reconnect.md`.

## ADR-025 — Optional mode: after Aim, Steer from Me follows the phone's compass

- **Status:** Proposed (2026-12-10). Amends ADR-023.
- **Context:** Under ADR-023, up means away from the driver only while the driver keeps facing the way they faced at Aim. The user asked for driving that is "much more intuitive with respect to the phone": turning around, or walking to the other side of BB-8, flipped the controls until they aimed again.
- **Decision:**
  - Add `expo-sensors` and read `DeviceMotion` rotation in the UI layer (`usePhoneHeading`), only while Drive is mounted, steering is `'room'` and **Follow my phone** is on. The runtime gets plain degrees through `setPhoneHeading()` and stays free of native modules.
  - Confirming Aim stores the phone's heading. While following, the `'room'` frame is the aimed frame plus the phone's turn since then. Only that change counts.
  - **Follow my phone** is **off by default** and sits under Steer from in Setup. The default stays Sphero's own: in Sphero Play, Sphero Edu and the original BB-8 app you aim once (blue light pointing at you), and up then means away from where you stood, fixed in the room, until you aim again. No Sphero app was found to follow the phone. Turning following on anchors it to where the phone faces at that moment; turning it off, or the sensor stopping, keeps the frame where it points then.
  - A drag keeps the frame it started with, as before.
- **Rejected alternatives:**
  - *Make following the default:* the user asked for Sphero's behaviour as the default and the phone mode as a second option.
  - *Use the phone's absolute compass heading and BB-8's own:* BB-8 has no compass, so the two cannot be compared without Aim anyway.
  - *Use the gyroscope alone:* no magnetometer noise near BB-8's motors, but it drifts faster than the fused rotation vector.
  - *Let the frame turn during a drag:* every turn of the wrist would swerve BB-8 mid-drive.
- **Consequences:** A new native module, so the APK has to be rebuilt. Its manifest asks for `ACTIVITY_RECOGNITION` (for a pedometer this app does not use), so `app.json` blocks that permission. The compass near motors or metal can wander; Re-aim resets it, and the option can be turned off. When the phone is held close to upright, Android's azimuth gets unsteady. Needs a [phone test](manual-tests/drive-feel.md).
- **Affected docs:** 06, 09, `docs/manual-tests/drive-feel.md`.

## ADR-026 — Rooms: save the live map per room and load it only from home

- **Status:** Proposed (2026-12-10). Implements doc 07 §10 for Phase 7.
- **Context:** Every session started with an empty map. Phase 7 asks for maps saved per room and continued on another day. The pose is only known at home (doc 07 §5.5), and global relocalization without home is out of scope. Live mapping uses `BaselineMapper` by default (ADR-021).
- **Decision:**
  - A room map is the live mapper's grid (the best particle's when SLAM is on), saved as `Paths.document/maps/<roomId>/meta.json` plus `grid.bin`: the dense bounding box of the mapped chunks as raw `Int8` log-odds, row by row. The metadata holds format `bb8-room-map` version 1, room id and name, resolution, log-odds scale, origin cell, size, an FNV-1a checksum of the bytes, and the created and saved dates. Unknown format, resolution or scale, a wrong size or a checksum mismatch refuse the file instead of loading part of it (`brain/map/roomMap.ts`).
  - Loading replaces the live map and puts the pose at home, `(0, 0, π/2)`. The Rooms sheet asks the user to put BB-8 on that room's home spot, facing the way it faced, before it loads. Loading stops any autonomy, clears the lifted flag and counts as a re-anchor.
  - Forgetting: on load, every cell's log-odds is multiplied by `γ = 0.98^days` since the map was saved, so a month-old map comes back at about half its confidence and new observations override it sooner.
  - **Save** overwrites the loaded or last saved room; **Save as new** asks for a name. Ids are generated (`room-<time>`), names are free text up to 40 characters. Reset map and a fresh connection leave the room unsaved. **Rename** (`Runtime.renameRoom`) rewrites only the saved name, through the same storage (load, then save with the new name): the map, its home and its saved date stay.
  - A recording's header names the room when one is loaded, with `startedAtHome` true when recording starts at home and not lifted. The preloaded map itself is not in the recording, so replay rebuilds only what the session added.
- **Rejected alternatives:**
  - *Save chunks as JSON:* about four times larger and slower to parse for a 10 × 10 m room.
  - *Relocalize anywhere in a loaded map:* needs global localization, which doc 07 leaves out of scope.
  - *Merge two saved maps offline:* the live map already merges day 2 into day 1 when day 2 starts from the same home.
- **Consequences:** `BaselineMapper`, `ParticleFilter` and `LiveMap.reset` take an optional starting grid. Day 2 is only as good as the home placement: in `bun tools/checkSim.ts --rooms` an exact home keeps day 1's coverage and precision in all three rooms, while 2 cm and 2° off drops the cluttered room's precision from 0.72 to 0.44. Needs a [phone test](manual-tests/phase-7-rooms.md).
- **Affected docs:** 02, 07, 09, 11, 13, `docs/manual-tests/phase-7-rooms.md`.

## ADR-027 — Personality: event sounds, light flashes and short gestures

- **Status:** Proposed (2026-12-10). Implements doc 10 for Phase 8; installs `react-native-audio-api` per ADR-017.
- **Context:** Phase 8 asks for mood, synthesized sounds, colors and four basic gestures, tied to events the robot really produces. Live mapping is `BaselineMapper` by default (ADR-021), so SLAM's `Lost` and `Relocalized` happen only with the opt-in mapper. BB-8 has no speaker. BLE latency for fast gestures is not measured yet (Q8).
- **Decision:**
  - `expression/` is pure: mood, seven recipes that compose a `Score` from mood and a seeded RNG, a Web Audio player that takes any `AudioContext`-like object, gesture timelines and an `Expression` class that turns events into a sound, a light flash and, for two events, a gesture. `runtime/personality.ts` owns timers and calls the robot; the audio context is injected through `RuntimeOptions.audio`, so tests and the simulator play no sound.
  - Events and reactions: connect → `boot` + green; collision → `ouch` + red, lower for a harder hit; new obstacle → `curious` + amber; re-anchor at home → `relief` + blue; GoTo arrival → `chirpHappy` + green + **nod**; exploration complete → `chirpHappy`; autonomy gives up → `confused` + violet + **shake no**; low battery → `sleepy`; disconnect → `sleepy`; with SLAM on, `Lost` → `confused` and `Relocalized` → `relief`. At most one event sound per 400 ms unless the new one ranks higher (`ouch` < `curious` < `confused`/`relief` < `chirpHappy`).
  - Gestures (`lookAround`, `nod`, `shakeNo`, `shiver`) are timelines whose headings are relative to where BB-8 faced when the gesture began, and they end facing there, stopped. A gesture moves only when nothing else is driving (no finger, Patrol, autonomy or aim), BB-8 is not lifted and the map has no obstacle within its reach (`maxDisplacementCm`); otherwise it plays its sound and lights in place. Event gestures wait 300 ms for autonomy's STOP and are skipped if the user is driving again. Any joystick touch, STOP, Patrol, autonomy, Aim, room load or disconnect cancels a gesture, and a canceled gesture that moved ends with STOP.
  - Collisions during a gesture are passed to the map as `duringAnimation` and ignored there, and they play no `ouch`.
  - A light flash restores the color chosen in Setup, or turns the main light off when none was chosen. The tail light is left alone.
  - Settings live in the runtime for the session: sounds (on), volume (80%), light flashes (on), gestures after autonomy (on). The **Personality** sheet, from Setup, changes them and plays every sound and gesture on request.
- **Rejected alternatives:**
  - *Samples or recordings:* ADR-012; every sound is synthesized here.
  - *Gestures during autonomy or while driving:* they would fight the planner or the finger and shake the map.
  - *`lookAround` at the start of Explore:* delays exploration and moves BB-8 while it maps; it stays a button.
  - *Persist the settings:* not needed to try the feature; can be added with the other settings later.
- **Consequences:** A new native module (`react-native-audio-api` 1.0.2), so the APK has to be rebuilt. Its Expo config plugin is not listed in `app.json`: its defaults add a media foreground service and permissions that short sounds in the foreground do not need. If audio fails at runtime, sounds turn off for the session and driving continues. Gestures rely on BLE latency that is not measured; the [phone test](manual-tests/phase-8-personality.md) records how they look.
- **Affected docs:** 09, 10, 11, 13, `docs/manual-tests/phase-8-personality.md`.

## ADR-028 — Phase 9 on the baseline map, scored with one-cell tolerance, shipped inactive

- **Status:** Proposed (2026-12-11). Amends ADR-019 (Phase 9 inputs, 9B prerequisite, Classic / RL switch) per ADR-021.
- **Context:** ADR-019 designed Phase 9 on the particle filter's map and asked for a re-plan if Phase 5 exited to the raw-odometry baseline. It did: ADR-021 keeps `BaselineMapper` as the live mapper and SLAM opt-in. The baseline marks a contact about one cell off the true surface (odometry drift and the contact-point estimate), so scoring a predicted wall only on its exact cell counts a prediction one cell beside a true wall as both a false positive and a miss. Nothing in Phase 9 has been tried on the real robot, so no model can pass the real-room gates of doc 18.
- **Decision:**
  - **Inputs from the live map.** Both models read the `ChunkedGrid` of whichever mapper is running, `BaselineMapper` by default. Dataset generation, PPO rollouts and every evaluation run `BaselineMapper` with `AutonomyController` in simulated rooms (`tools/ml/common/rooms.ts`: 6 categories, layout-seed splits, randomized simulator noise). The 9B simulator gate runs on the same mapper, not on SLAM with N = 150.
  - **One-cell scoring for 9A.** Over scored cells (unobserved, inside the truth grid, truth free or a truth wall surface), with the same one-cell (Chebyshev) tolerance as the wall-coverage gate of `checkSim --autonomy`: a predicted cell is a true positive when a truth solid lies within one cell, otherwise a false positive; recall is the share of truth-solid scored cells with a predicted scored cell within one cell; the false-positive rate is false positives over scored cells with no truth solid within one cell. Sim gate: at least 100 held-out test layouts covering all 6 categories, precision ≥ 0.90, FPR ≤ 0.05, recall at that precision at least 0.10 above the line extrapolator's recall at that precision (doc 18 §3 wording). The model's threshold and the extrapolator's parameters are frozen on the validation split: the extrapolator takes the configuration with the highest recall at precision ≥ 0.90. When no configuration reaches 0.90 on validation, the extrapolator has no operating point at that precision and its gate recall is 0; the frozen best-F1 configuration is still evaluated and its raw recall difference is reported next to the gate, so a reader sees both comparisons.
  - **Shipped inactive.** Both artifacts are bundled, but an artifact whose manifest says `metadata.untrained: true` is refused at load. The 9A prediction is a display-only research overlay, off until switched on in Setup. Its A* soft cost (`λ = 4` per unit of probability, unobserved cells only) applies only when the manifest says `gates.sim === 'passed'` **and** `gates.real === 'passed'`; `gates.real` is set only after the real-room evaluation, which has not happened, so the soft cost is off in this release.
  - **RL is an opt-in experiment.** The Map shows a Classic / RL switch only when both models load and validate (trained, matching hash, shapes and versions). Classic stays the default and the fallback on any model failure; the choice is not persisted. The policy is offered only when its manifest records `gates.sim: "passed"` (it beat classic Explore on held-out simulated rooms); a failed or pending sim gate keeps the switch hidden. The gate must have been measured with the trained map completer that ships beside it (its weights' SHA-256 is recorded in `simEvaluation.mapCompleterSha256` and compared at load), because RL reads its predictions. The policy's battery input comes from the reported battery state in training and in the app alike. Making RL the default still needs the 9B real-session gate.
  - **Bundled as generated TypeScript.** `bun tools/ml/bundle.ts` copies `tools/ml/artifacts/<modelId>/{manifest.json,weights.bin}` into `app/src/runtime/mlModels.generated.ts` (manifest as JSON, weights as base64); CI runs `bun tools/ml/bundle.ts --check`. The app checks the manifest and the SHA-256 again on first use.
- **Rejected alternatives:**
  - *Wait for SLAM to pass doc 07 §12 before Phase 9:* blocks Phase 9 on real-drift data that does not exist yet; the live map the user sees is the baseline's.
  - *Exact-cell scoring:* measures the mapper's one-cell offset instead of the model, and disagrees with the coverage metric used everywhere else.
  - *Enable the soft cost on the sim gate alone:* doc 18 requires real-room evidence before a prediction may change a route.
  - *Load weights from files or assets at run time:* needs a native file or asset path and a second copy to keep in sync; a generated module ships with the JS bundle and is checked in CI.
- **Consequences:** No native code changes: a JS update carries the models, about 340 KB of generated TypeScript. The trained map completer v1.0.0 passed its simulator gate and is available as an overlay; the policy v1.0.0 failed its simulator gate, so the RL switch stays hidden (results in [doc 19](19-ml-training-record.md)). Metrics are not comparable with a model scored exactly on cells. The 9A real-room gate and the 9B paired real sessions remain open ([manual test](manual-tests/phase-9-ml.md)).
- **Affected docs:** 01, 02, 08, 09, 11, 12, 13, 18, `AGENTS.md`, `tools/ml/README.md`, `docs/manual-tests/phase-9-ml.md`, `.agent/skills/ml-map-exploration/`.

## ADR-029 — Assisted driving: a predictive joystick assist with a learned dynamics estimator, shipped inactive

- **Status:** Proposed (2026-12-11). Details, gate and results in [doc 20](20-assisted-driving.md); the short experiments behind it in [doc 20a](20a-research-c-driving-experiments.md).
- **Context:** The owner asked for machine learning that changes the experience several times over, tested first in short simulator experiments, then trained once. A short Python study (research C) cut bumps per minute 13× with a predictive assist and a learned dynamics estimator, but with a perfect map and true pose. The shipped simulator cannot rank a driving aid: it has no command latency and brakes about 5× harder than the robot.
- **Decision:**
  - Add an opt-in realistic drive model to the simulator (`shared/dynamics.ts`, the Simulator's fourth argument). With it omitted the simulator is unchanged, so `check:sim`, `--autonomy` and `--rooms` give the same results.
  - Add a predictive, map-aware joystick assist (`brain/assist/`) that may only slow the stick or bend it by up to 75°, and only for cells the mapper marked occupied. An MLP (210 → 128 → 128 → 11, 44,939 parameters, 175.5 KB) estimates the robot's dynamics from the last 3 s of commands and samples; the assist predicts with it.
  - Offer the assist behind one Setup switch, off by default, only when the manifest records `gates.sim === 'passed'` for the learned assist; the nominal assist has its own gate (`gates.nominalSim`). With both failed, nothing is offered.
- **Rejected alternatives:**
  - *Judge the assist on the ideal simulator:* it has no momentum to manage, so every assist looks equal.
  - *A reinforcement-learning Tap-to-Go driver:* only 1.5× in the short experiments, below the several-times target.
  - *Ship the assist on the Python result:* that result used the true map and pose, which the app does not have.
- **Consequences:** Trained once (1.17M windows, 60 epochs, 614 s on 4 CPU cores). With the app's own maps and pose the gain does not hold (0.87× raw bumps on the saved-room run), so both gates failed, the switch is hidden and the model ships inactive. The estimator costs 0.04 ms per call in Bun. Further work needs better map knowledge and pose first. The simulator dynamics are available to every tool; most of their ranges are guesses until measured on the robot.
- **Affected docs:** 13, 20, 20a, `tools/ml/README.md`.

## ADR-030 — Heading-drift correction from wall hits and a return home that does not give up, behind one switch

- **Status:** Proposed (2026-12-11). Details, gate and results in [doc 21](21-localization-return-home.md); the short experiments in [doc 21a](21a-research-a-localization-experiments.md).
- **Context:** The Phase 9 RL policy failed its gate mostly on return home, and every failure was ReturnHome giving up (no route home, a failed approach or a dock timeout), not a dead battery. Research A found that heading drift, not wheel slip, causes most map error, and that a learned estimator has no headroom in the simulator: the open question is how the real robot drifts, which needs real data.
- **Decision:**
  - Estimate the gyro's turn bias online from the firmware's collision directions, assuming square walls (a robust fit modulo 90°, gated by inliers, falling back to raw odometry). Re-integrate the pose history with the fitted bias and re-anchor to wall lines (`brain/localization/`).
  - Make ReturnHome keep trying (approach around obstacles with back-off and sidestep, relaxed replanning) until critical battery, STOP, a lift or 5 minutes.
  - Both behind one Setup switch, **Better localization & return home**, off by default.
- **Rejected alternatives:**
  - *A learned drift estimator:* no headroom in the simulator; it needs real drift data first.
  - *SLAM by default:* ADR-021 keeps it opt-in.
- **Consequences:** On 120 held-out simulated episodes: return home 63.3% → 96.7%, actually at home 35.0% → 88.3%, pose error (ATE RMS) 0.465 → 0.191 m, wall coverage ×1.14, contacts ×0.87. The map's pose can jump when the history is re-integrated, without painting. Recordings gain `loc` lines. The feature depends on the firmware impact direction, whose axis convention and accuracy are unmeasured on the BB-8, and at 15° of impact-direction noise the corrector mostly stays off. Rooms without square walls get raw odometry. A persistent return home can spend the battery down to critical instead of stopping early.
- **Affected docs:** 07, 08, 13, 21, 21a, `docs/manual-tests/localization-return-home.md`.

## ADR-031 — The brain loop survives a frozen phone and never stops autonomy silently

- **Status:** Proposed (2026-12-11). Amends the loop watchdog of doc 02.
- **Context:** On v0.5.0 the owner saw Explore, Tap-to-Go and Return home stay still on the robot with no message on the Map, while the same modes move in the simulator. The 500 ms watchdog measured only wall time since the last sample and the last output. When the whole JS thread is busy for 500 ms (a render, garbage collection, a model load on a mid-range phone), the next tick or the watchdog runs before the samples queued behind it, so the loop ended as `sensor-timeout` or `brain-timeout`, sent STOP and returned to manual without a word. With the JIT off on the PC (closer to Hermes), one brain step reaches 230 ms; a phone is slower.
- **Decision:**
  - When the loop itself could not run for 500 ms (no tick, watchdog or sample), treat it as a stall of the phone, not of the brain or the robot: restart both deadlines from now, give queued samples 500 ms to arrive, and step on the next tick.
  - When one brain step alone runs past 500 ms, drop its output and send STOP; the next step drives again.
  - Three late events in a row, with no accepted output between them, still end the loop as `brain-timeout`. Silent sensors still stop it at 500 ms.
  - After a late event the next command is always sent, even when it equals the last one.
  - Every end of the loop shows a Map notice (`Stopped: BB-8 stopped sending sensor data`, `Stopped: the phone fell behind`, `Stopped: autonomy hit an error`) and every late event is logged (`diag brain-late`).
- **Rejected alternatives:**
  - *A longer timeout:* it would also let a silent robot roll longer.
  - *Keep the silent stop:* the user cannot tell a stop from a hang.
- **Consequences:** The firmware motion timeout (1.5 s) stays the safety net during a freeze, as before. The root cause on the robot is not confirmed: the next recording on the phone shows `brain-late` and the stop reason. A lifted false alarm was ruled out for this report, because it shows a notice and the owner saw none.
- **Affected docs:** 02, 13.

## ADR-032 — Session memory, masked candidate selection and geometry hints

- **Status:** Proposed
- **Date:** 2026-12-12
- **Context:** The 9B policy used a small subset of its seven options and failed its simulator gate.
  Corrected localization improved physical returns in nominal simulation, with significant sensitivity
  to impact direction. The perimeter experiments in doc 22a suggest a different movement pattern can
  help. Neither result establishes a hardware benefit.
- **Decision:** Introduce an experimental deterministic planner with bounded spatial memory, a separate
  layer of geometric hypotheses and explicit return budgeting. Rank reachable concrete destinations.
  An optional recurrent model may select a valid slot. An optional seven-channel map model may adjust
  information and uncertainty features. Keep both learned models absent until trained, and require
  both simulator and real gates for model use on the phone. Keep Classic as the default.
- **Rejected alternatives:**
  - *Run more iterations of the existing policy.* Its observation omits progress history and its
    fixed action set cannot compare specific openings or return routes.
  - *Give the learned policy direct motor control.* It would duplicate guardrails and make recovery,
    deterministic replay and control handoff harder to verify.
- **Consequences:** Offline simulations use one Python/Bun exchange per high-level decision, preserving
  continuous 100 ms ticks inside Bun. The critic and teacher may use truth. Phone inference uses only
  measured and estimated state. Training, held-out evaluation and phone acceptance remain separate work.
  Geometric guesses never write the occupancy grid or invalidate an A* route.
- **Affected docs:** 08, 09, 13, 15, 18, 23–25, and the Phase 10 manual test.

**2026-12-12 training decision:** Keep Map v2 and the GRU as offline research artifacts.
The wall-only Map v2 result passes its test, but the other geometry heads remain unqualified.
The coupled GRU plateaued at curriculum stage 2. On 120 paired missions it made more contacts
and completed fewer connected layouts than the deterministic Phase 10 ranker, without an
established final coverage or true-return gain. Preserve Classic as default and leave the runtime
gates unchanged. See [doc 26](26-phase10-training-record.md) for the full offline evidence.

## ADR-033 — Train connected-room missions throughout the offline curriculum

- **Status** Accepted for offline experiments
- **Date** 2026-12-12
- **Context** [The first run](26-phase10-training-record.md) plateaued at stage two. Full
  connected missions were rare and the raster proxy included gaps between furniture.
- **Decision** Mix connected missions and short guided prefixes into PPO from the start.
  Use simulator passage labels for the new dataset and select checkpoints on unguided outcomes.
- **Rejected alternatives**
  - Lowering advancement gates would obscure regressions in simple rooms.
  - Starting in a distant room with an empty map discards the actual path home.
- **Consequences** Regenerate training shards and start new checkpoints. Extra simulation
  increases CPU time. Earlier weights remain offline comparators. Application behavior is unchanged.
- **Affected docs** [Training](24-training.md) and [missions](25-mission-evaluation.md).

## ADR-034 — One home-route plan for budgeting and execution, with a per-action budget gate

- **Status:** Proposed
- **Date:** 2026-12-12
- **Context:** The Phase 10 planner estimated the return with a straight-line or single-A* formula
  (`routeDist / 0.20 m/s + 5 s`, × 1.35 + 20 s) and then executed a different route. An inflated
  estimate forced early returns (`BUDGET_FORCED`) and hid any later planner gain; an optimistic one
  ran the reserve dry. There was also no per-decision record explaining why an action won or was dropped.
- **Decision:**
  - `brain/autonomy/HomeRoutePlan.ts` builds one immutable, versioned `HomePlan` from four route
    families: `known` (A* through known free cells to a home approach point), `graph` (passage chain
    from the zone graph, ADR-036), `trail` (pruned trusted breadcrumbs that keep origin, portals and
    turns over 40°) and `relaxed` (unknown cells allowed, flagged `uncertain-eta`). The ETA is
    geometric: length / 0.20 m/s + turns / (π/2 rad/s) + 5 s approach, times 1.35 (1.65 relaxed,
    ≥ 1.55 when confidence < 0.48), plus a 20 s reserve. A plan carries the frame epoch and is
    rejected as `stale-frame` after a re-anchor.
  - `ReturnHome` tasks execute the legs of that same plan, rebuilding at most twice.
    Phase 11 requests a 4 cm final odometric radius, matching the approach tolerance. This
    reduced mean final error on validation (doc 25 §6.6). The 3 cm trial lost a true return.
    The docking timeout, wall evidence and default 6 cm radius for other callers stay intact.
  - `CandidatePlanner` drops a non-home candidate when its travel time plus the return upper bound
    *from its target* exceeds the remaining budget (`budget` drop reason), instead of only checking
    the return from the current pose.
  - Every decision emits a `DecisionTrace` (candidates, drop reasons, ETA, reserve, return reason)
    to an optional `onDecision` observer. The phone does not record it; the offline evaluator does.
- **Default:** on inside `Phase10Explore` (`useUnifiedHomePlan ?? true`), which itself only runs with
  **Setup → Phase 10 autonomy (Exp)**, off by default. `heuristic-legacy` in the evaluator turns it off.
- **Rejected alternatives:**
  - *Tune the old multipliers:* the estimate would still describe a route the robot does not drive.
  - *Plan the return only when it is triggered:* the budget gate needs the same estimate on every decision.
- **Consequences:** More A* work per decision (bounded by 12,000 / 6,000 search nodes per leg and per
  target). No real-robot ETA residuals exist yet; the 0.20 m/s and π/2 rad/s effective speeds are
  simulator values to calibrate in Phase 13A. Critical tests cover no shortcut through a wall, no
  trust in wrapped (> 256) or gapped breadcrumbs, and manual/low-battery overrides.
- **Affected docs:** 02, 13, 15, 23, 25.

## ADR-035 — Information-gain candidate pool with hysteresis and a depth-2 lookahead

- **Status:** Proposed
- **Date:** 2026-12-12
- **Context:** The planner generated at most 12 candidates and ranked them directly, so a doorway
  could be lost before scoring (`PRUNED`) and the robot could switch A→B→A between targets. Area
  estimates counted cells several times for a robot that only learns by contact.
- **Decision:** `planPhase10Candidates` now runs four stages:
  1. Generate up to 32 raw proposals across all action families.
  2. Drop unsafe, unreachable, cooled-down, must-return and over-budget proposals before scoring (ADR-034).
  3. Score with versioned weights (`PHASE11_SCORING_WEIGHTS` v2): swept-disk information gain
     (robot radius + 3 cm, ≤ 2.5 m, each cell once, capped per 0.5 m block), new-zone value,
     uncertainty reduction, continuity, novelty and task closure, minus time, contact risk,
     repetition, extra home cost and turns, plus a 0.08 hysteresis bonus for the active target while it progresses.
  4. Optionally re-score the top 3–4 finalists with `Lookahead.evaluateTwoStepLookahead` (two
     steps, read-only projection, no map writes), then keep 12 slots: one reserved for `ReturnHome`,
     the best of each active family, then the rest by score.
  In v2 an immediate tangent trace on an open perimeter earns one additional information
  weight times target novelty. The short projected path misses the continuation enabled by
  the measured normal. Discounted lookahead uses the remaining score range to avoid ties at
  one. The 304-float feature contract and the 10-action set are unchanged.
- **Default:** on inside `Phase10Explore` (`useLookahead ?? true`); same Setup opt-in as ADR-034.
- **Rejected alternatives:**
  - *Larger slot count:* changes the trained feature contract and every model.
  - *Always-on deeper search:* CPU cost on Hermes is unmeasured.
- **Consequences:** The guide asked for Lookahead-2 only if `NOT_SELECTED` losses remained after the
  pool; it was implemented and enabled before that measurement. Doc 25 §6.6 reports a paired validation
  subset. The full benchmark remains open. Phone CPU time per decision is unmeasured.
- **Affected docs:** 13, 15, 23.

## ADR-036 — Topological zone graph with several passages per zone pair

- **Status:** Proposed
- **Date:** 2026-12-12
- **Context:** Session memory stored up to 16 zones by merge radius (1.4 m) and one undirected
  link per pair. Two doors between the same rooms collapsed into one, the ends of a U-shaped
  corridor could merge, and a crossing was only recorded when the active action was `InvestigateOpening`.
- **Decision:** `PassageTracker.ts` keeps up to 64 passages, each with a canonical normal, span,
  approach points, traversal counts and a state (`candidate`, `traversed`, `verified`,
  `temporarilyBlocked`, `rejected`). It detects a crossing geometrically from the pose crossing
  the passage plane (≥ 12 cm penetration, 6 cm hysteresis, two samples), whatever the action, and
  marks it ambiguous on epoch change, time gaps, pose jumps or a crossing outside the span.
  `ZoneGraph.ts` keeps up to 16 zones with anchors, explicit states (`tentative`, `active`,
  `pending`, `exhausted`, `uncertain`), geodesic connectivity over the read-only `CostMap`, and
  Dijkstra routing over passages weighted by length, uncertainty, failures, narrowness and turns.
  `SessionMemory` delegates zones to it; the home route uses its passage chains (ADR-034).
- **Default:** always used by `Phase10Explore`; same Setup opt-in.
- **Rejected alternatives:**
  - *Keep merge-radius zones:* reproduces the false merges this replaces.
  - *Persist the graph across sessions:* no frame persistence across sessions exists yet.
- **Consequences:** Critical tests cover two doors = two edges, the U corridor, oscillating
  crossings and epoch invalidation. Whether the graph matches real rooms is unverified (Q26).
- **Affected docs:** 02, 23.

## ADR-037 — Evidence-gated loop closure, diagnostic by default, and strict arrival honesty

- **Status:** Proposed
- **Date:** 2026-12-12
- **Context:** Long sessions drift. A wrong loop closure in a symmetric room is worse than none, and
  the HUD could report `estimated` arrival from odometry alone.
- **Decision:** `LoopClosure.ts` adds a pure `LoopClosureEngine` with at most 96 keyframes and
  24 landmarks per keyframe (confirmed corners and wall segments). It associates landmarks only on
  independent evidence (separation, maneuver or travel; bounce guard), uses ratio tests and a
  condition-number check, and rejects any rigid fit beyond 0.80 m and 35°. In `diagnostic` mode
  it never changes state outside itself. In `boundedCorrection` mode `boundedPoseCorrection` turns an
  accepted proposal into a translation of at most 0.15 m, and refuses it when the held-out residual
  does not drop by 2 cm, when the fit's heading residual exceeds 6°, or when the current call or any of the
  eight preceding calls saw an ambiguous target. `Phase10Explore` emits it as a
  `PoseCorrection` brain event; the runtime and simulator apply it through the wall-line localization
  path (`CorrectedOdometry.shift`, then the baseline mapper's `setPose`, as wall re-anchors do), and
  only next-tick acknowledgement records it. The pose epoch invalidates active routes and cached plans while
  preserving the zone graph. Subtract prior shifts from each fit and cap cumulative path length
  since re-anchor at the smaller of the fit magnitude and 0.80 m. Wall touches share the offset. Heading is never applied: the wall-line corrector owns it. It also scores
  active-localization candidates. `classifyArrivalHonesty` never promotes `none`: outside the 0.18 m
  home zone, lost, or with invalid odometry, arrival is `none`; `evidence` needs wall docking,
  independent physical evidence or strong SLAM evidence.
- **Default:** `diagnostic` (`loopClosureMode ?? 'diagnostic'`). The app has no switch for
  `boundedCorrection`; only offline code (`mission.ts` `loopClosureMode`) can construct it. The
  correction applies only with **Better localization & return home** on (the corrector exists);
  with raw odometry or the particle filter it is ignored and logged.
- **Rejected alternatives:**
  - *Apply closures to SLAM:* touching `brain/slam/` needs independent review and real drift data first.
  - *Apply the full rigid fit (0.80 m, 35°):* one false closure would move the robot further than the
    drift it corrects.
  - *Apply heading too:* two heading estimators (this and the wall-line bias) would fight.
  - *Accept the best match without a ratio test:* symmetric rooms produce confident false closures.
- **Consequences:** The map is not rebuilt in the corrected frame; only later observations land in it,
  as with a wall re-anchor. In the simulator no closure has been applied yet: on 24 validation
  missions (stages 1, 4, 7–10) every proposal was rejected for lack of held-out evidence, so the
  correction's effect is unmeasured. Critical tests cover rejection in symmetric rooms, the 0.15 m
  cap, refusal after an ambiguity or in diagnostic mode, unknown reference IDs and the `none`
  arrival rule. The change touches `brain/localization/CorrectedOdometry.ts`, which needs the
  independent review this ADR already required before any closure moves the pose.
- **Affected docs:** 13, 15, 23.

## ADR-038 — Robust structure fits and separate evidence points for geometry hints

- **Status:** Proposed
- **Date:** 2026-12-12
- **Context:** Wall segments were fitted from contact clusters without outlier handling, so one
  bad bump bent a wall and two segments across a doorway could merge. The map-v2 hint adapter
  reconstructed the query point from the A* route cost, so on a detour it sampled the wrong cell.
- **Decision:**
  - `StructureHypotheses` fits walls with weighted orthogonal PCA and robust IRLS (Huber/Tukey on
    MAD residuals), stores `residualRmsM`, and does not merge collinear segments when observed free
    or traversed space crosses the gap between them. Hypotheses still never write `ChunkedGrid`,
    never change `CostMap` and never block A*.
  - `CandidatePlanner` emits per-slot `EvidencePointMeta` that separates the executable
    `navigationTarget` from the geometric `evidencePoint` (doorway centre, corner, obstacle surface).
    `GeometryHints.applyWithEvidence` samples the map-v2 crop at that point (`max` or
    `distanceWeighted` 5×5 pooling) and reports a per-slot query diagnostic.
- **Default:** robust fits always on. `useEvidencePoints ?? true`. `Phase10Explore` is the only place
  hints are applied: the runtime (`runtime/phase10Models.ts`) and `mission.ts` both pass the geometry
  model to it instead of applying hints inside the decide callback.
- **Rejected alternatives:**
  - *Retrain a larger map model first:* a wrong query point would hide any model gain.
- **Consequences:** If geometry inference fails (or takes over 200 ms on the phone), the policy is
  skipped for the rest of the session so it never sees unhinted features; `mission.ts` throws. The
  offline Phase 10 policy was trained with the route-cost reconstruction, so its features now differ
  at evaluation; retraining is pending. No geometry model is bundled.
- **Affected docs:** 13, 15, 23.

## ADR-039 — A recovery ladder that classifies the problem before acting

- **Status:** Proposed
- **Date:** 2026-12-12
- **Context:** The Phase 10 planner recovered only from a loop-rate trigger and task timeouts, and
  a recovery could cancel a return home.
- **Decision:** `RecoveryLadder.ts` classifies each tick as `none`, `slip` (commanded ≥ 0.08 m/s and
  < 12 cm in 5 s), `oscillation` (A→B→A within 20 s), `orbiting`, `boxedIn`,
  `uncertainLocalization`, `transientObstacle` or `staleTelemetry`, ignoring intentional turns,
  braking, pauses and inspections. It escalates every 3 s without 15 cm of progress: level 1
  `replanLocal`, level 2 `retreatAndShiftApproach`, level 3 `cooldownAndSwitch` (30 s cooldown keyed
  by target *and* approach side), level 4 `seekReference`, `returnHome` or `haltSafe` (after 6
  recoveries without a defensible route). It returns directives only, never motor commands, and keeps
  any active return order. Levels 2 and 3 apply once on entry, including any home-leg rebuild.
  Replaying a directive each tick cancelled the replacement before it could move. Classify orbiting
  with revisit density and new visit-cell area in the same 15 s window. A winding trace can be
  productive even when it ends near its starting point (doc 25 §6.6).
- **Default:** always used by `Phase10Explore`; same Setup opt-in. Independent safety (STOP, lift,
  battery, watchdog, motion timeout) stays upstream and unchanged.
- **Rejected alternatives:**
  - *Faster or longer escape maneuvers:* they trade a stall for contacts and are not safer.
- **Consequences:** The caller measures telemetry age on the brain clock (`BehaviorContext.telemetryAgeMs`:
  the runtime from the last sample time, the simulators from the last sample event), so `staleTelemetry`
  can fire; the 500 ms brain-loop watchdog (ADR-031) usually stops first. `useRecoveryLadder: false`
  (evaluation ablation, ADR-043) ignores the ladder but keeps the stale-telemetry halt. The ≥ 90%
  recovery target is unmeasured.
- **Affected docs:** 15, 23.

## ADR-040 — Spatial policy v2 contract and sequence-preserving DAgger, offline only

- **Status:** Accepted for offline experiments
- **Date:** 2026-12-12
- **Context:** The v1 GRU sees one 304-float vector and no map; it plateaued at stage 2 (doc 26).
  The guide proposed a spatial observation and better imitation before more PPO.
- **Decision:**
  - `shared/phase10.ts` defines a separately versioned v2 contract: a 32×32×8 local patch
    (0.10 m cells; occupied, free, unknown, visit recency, trusted trail, opening support, repeat
    failures, references), 16 globals, 12 candidates × 32 floats (log-compressed ETA with saturation
    and uncertainty bits, route length vs radial distance, side failures, evidence support), and
    4 zone-graph neighbours × 8 + 4 summary floats. The weight budget is 500 KB.
  - `brain/ml/phase10SpatialPolicy.ts` implements deterministic, allocation-free inference and patch
    extraction, mirrored by `SpatialPolicyNetV2` and the training-only `PrivilegedCriticV2` in
    `tools/ml/phase10/models.py`, with `LinearPolicyNet` / `MlpPolicyNet` ablations.
    `export.py export-spatial-policy-v2` writes a versioned artifact.
  - `tools/ml/phase10/dagger.py` runs sequence-preserving DAgger on the v1 GRU: expert execution
    probability 0.5 → 0.25 → 0.1 → 0, student and expert recorded separately, targets masked before
    normalising, warm-up prefixes instead of zero-memory slices, autonomous-only validation each
    round, and buffers tagged so they can never enter PPO as on-policy data.
    `check_training.py --diagnostics-only` checks PPO entropy, reward components and these invariants without PyTorch.
  - `mission.ts` gains a selective privileged tutor that chooses only legal slots and branches
    (25 s prefix replay on the top 2–3 candidates) only on ambiguity, first room entry, low
    confidence or a tight reserve.
- **Default:** inactive. No v2 artifact is bundled, no app code builds v2 observations, and nothing
  loads the v2 model at runtime. Rule 9 holds: inference is pure TypeScript and training stays in `tools/ml/`.
- **Rejected alternatives:**
  - *Extend the v1 vector in place:* would silently invalidate existing artifacts.
  - *More PPO iterations on v1:* the previous run plateaued without improving mission outcomes.
- **Consequences:** v2 has no trained weights; DAgger has not been run at scale.
- **Update (2026-12-12, tooling complete):** `brain/autonomy/spatialObservationV2.ts` is the single
  v2 observation builder (patch frame `robot` by default), used by the bridge (`obs: "v2"`) and the
  `spatial-v2` evaluator variant. `train_policy.py --policy-version 2` trains v2 with BC → DAgger →
  PPO; DAgger is warm-started from BC, collects on all workers and handles v1 and v2.
  `check_artifacts.ts` checks v2 parity; `retrain_v2.sh` is the recipe and reuses a finished v1
  geometry model. `Phase10Explore` only gained a read-only `lastDecisionContext`; behavior is
  unchanged and nothing loads v2 at runtime. Only smoke runs exist (doc 24 §8.4).
- **Affected docs:** 02, 13, 24, 26.

## ADR-041 — Polygon truth layouts, separated seeds and causal mission diagnostics

- **Status:** Accepted for offline experiments
- **Date:** 2026-12-12
- **Context:** Simulator zones were judged by crossing an x-axis divider, so connected layouts were
  always aligned with x, and "visited room 5" could count rooms 2–4 without entering them. Mission
  reports said *that* a run failed, not *why*.
- **Decision:**
  - Every scenario carries a `TruthLayout`: room polygons, oriented portals (optionally with open
    intervals), a home zone, a family id and a canonical signature. Zone visits are evaluated by
    point-in-polygon on the true trajectory.
  - One base seed derives separate geometry, dynamics, fault and policy seeds, so one geometry can
    be re-run under other noise.
  - Stages 11–18 select eight new families (`t-house-central`, `two-doors`, `symmetric-rooms`,
    `hallway-niche`, `table-chairs`, `displaced-obstacle`, `closing-door`, `oblique-wall`) with a
    random 0/90/180/270° rotation and reflection. Stages 1–10 stay bit-identical.
  - Each mission reports a doorway funnel per portal (evidence → hypothesis → candidate → top 12 →
    selected → crossed → recorded), one primary causal failure code with secondary flags, useful
    zones and home, raw home-ETA statistics and tutor statistics. `summarize.py` aggregates them.
  - `bun tools/ml/phase10/check_phase12c.ts` verifies family connectivity, transforms, separated seeds
    and the diagnostics schema.
- **Default:** evaluation only. The policy curriculum (`curriculum.py`) still stops at stage 10.
- **Rejected alternatives:**
  - *Keep the x divider and add rotations:* the divider is the bias.
- **Consequences:** Reports gain fields; older reports still summarise. `truth_layout.test.ts` lives
  under `tools/` and is not part of `bun run test`.
- **Affected docs:** 13, 25.

## ADR-042 — One gate for autonomy expression, with honest arrival and rate limits

- **Status:** Proposed
- **Date:** 2026-12-12
- **Context:** Phase 13B makes BB-8 react to what its autonomy really does. A discovery sound has to
  match a real observation, and emotion stops being credible when BB-8 repeats it at every doorway,
  celebrates an arrival it only estimated, or gestures while moving fast or recovering (guide §14.1).
- **Decision:**
  - The brain emits a `Phase10Cue` only at a real transition. The kinds live in
    `shared/phase10.ts` (`PHASE10_CUE_KINDS`) so the pure expression layer can read them without
    importing the brain. Phase 13B added `openingSelected`, `obstacleProbed`, `recoveryResolved` and
    `goalsExhausted` to the nine Phase 10 cues.
  - `expression/autonomyCues.ts` `AutonomyCueGate` is the only path from an autonomy cue to sound,
    light, gesture or HUD cue line. The runtime routes every `Phase10Cue` through it and logs whether
    it was shown.
  - Rules: a cue older than 1.5 s is dropped, never replayed. Nothing shows while the user drives or
    while a recovery maneuver runs. Channels: priority (return, arrival, degraded localization) needs
    1.2 s since the last priority reaction; discovery and ambience need 3 s since any reaction and at
    most 5 in any 60 s. Above 0.35 m/s, or with the low-battery guard on, only priority cues show.
    Each cue also has its own cooldown; return, goals exhausted and arrival play once per mission.
  - Celebration (`arrivedHomeEvidence` sound and the `nod` gesture) needs the brain's
    `arrivalConfidence === 'evidence'`; otherwise the gate downgrades it to "I think I'm home". The
    gesture also needs the robot stopped (≤ 0.02 m/s) and no battery guard.
  - On the Map, the `guess` colour token `#B8A4F0` (dashed) is reserved for structure hypotheses, so
    an inferred wall never looks like a confirmed one.
- **Default:** active whenever Phase 10 autonomy runs (Setup opt-in, off by default).
- **Rejected alternatives:**
  - *Let each behavior call `Expression` directly:* no single place to enforce rate limits or honesty.
  - *Queue late cues:* a sound 3 s after the event no longer explains it.
- **Consequences:** Some real events stay silent by design; the `phase10-cue` diag line shows which.
  One critical test covers the gate's invariant (`expression/autonomyCues.test.ts`). Whether people
  read the cues as intended is unmeasured: the phone check
  ([manual test](manual-tests/phase-13b-visible-autonomy.md)) and the perception study are open.
- **Affected docs:** 09, 10, 13, 23.

## ADR-043 — Frozen pre-Phase-11 planner as the evaluation baseline

- **Status:** Accepted for offline experiments
- **Date:** 2026-12-12
- **Context:** Phase 11 claims need a paired comparison against the planner before it. The only
  variant was `heuristic-legacy`, which turns off the unified home plan alone. The 11B rewrite
  (32-proposal pool, swept-disk information gain, new scoring) and the 11E changes to
  `StructureHypotheses` cannot be switched off inside the current planner: with every switch off,
  missions still differ from `ee3f506` from the first decision.
- **Decision:**
  - `tools/ml/phase10/p10/` holds `brain/autonomy/` from commit `ee3f506` (the last commit before
    Phase 11) with only import paths rewritten. `mission.ts` runs it with `planner: 'p10'` and
    `evaluate.ts` exposes it as `heuristic-p10`. It is tools-only and never shipped.
  - Single-feature ablations of the current planner: `heuristic-legacy` (unified home plan off),
    `heuristic-lookahead`, `heuristic-zonegraph` (`useZoneGraphRouting`), `heuristic-recovery`
    (`useRecoveryLadder`; the stale-telemetry halt stays), and `heuristic-p11-off` (all four off).
  - The baseline is valid only while everything it imports from `app/src/` (planning, behaviors,
    map, simulator) behaves as at `ee3f506`; any change there means re-checking it against an
    `ee3f506` worktree.
- **Default:** evaluation only; ablations run only when named in `--variants`.
- **Rejected alternatives:**
  - *A switch-only baseline:* not the same planner (see Context).
  - *Check out `ee3f506` for every benchmark:* a different `mission.ts` would also change metrics
    and diagnostics, so the comparison would not be paired.
- **Consequences:** On stages 1, 4, 7, 8, 9 and 10 × seeds 1200–1202, `heuristic-p10` matched an
  `ee3f506` worktree in all 18 missions (every decision's features and mask, and every metric).
  `heuristic-p10` has no `DecisionTrace`, so its doorway funnel and zone diagnostics are empty. Six
  frozen files need care when `app/src/` planning code changes.
- **Affected docs:** 13, 25.

## ADR-044 — Optional binary spatial observations and ordered parallel evaluation

- **Status:** Accepted
- **Date:** 2026-12-12
- **Context:** In the spatial smoke profile 19.1 s of 22.7 s was spent waiting for bridge reads, including simulation. Each v2 patch used 46,104 base64 bytes and a new reader thread.
- **Decision:** Keep control messages as JSON lines. Let Python opt into a fixed-length float32 payload and drain each pipe continuously. Parallelize independent evaluation missions and reduce results in original order.
- **Rejected alternative:** Asynchronous PPO updates would let the actor change during a rollout and invalidate the on-policy comparison.
- **Consequences:** The default replay protocol stays compatible. A binary reader must validate the byte count and handle short reads. Evaluation workers each allocate a model.
- **Affected docs:** [Training §8.5](24-training.md#85-transport-and-evaluation-throughput).

## ADR-045 — Train-only rare-head weighting and comparable calibration

- **Status:** Accepted
- **Date:** 2026-12-12
- **Context:** The previous run missed rare features (doc 26 §4). The earlier ECE comparison mixed a spatial stride sample with full validation.
- **Decision:** Offer bounded square-root class weighting on training support and report calibration on identical scored cells. Persist weights and a new loss version.
- **Rejected alternative:** Full inverse-frequency weighting lets a handful of labels dominate a batch.
- **Consequences:** New augmentation seeds and loss contracts require fresh map runs. Rare-head quality still requires validation.
- **Affected docs:** [Training §8.6](24-training.md#86-map-fitting).

## ADR-046 — Validation-first selection and bounded imitation in trainer v5

- **Status:** Accepted
- **Date:** 2026-12-12
- **Context:** Stage 2 plateaued at 9/12 successes and entropy declined (doc 26 §4). A successful crossing alone says little about useful mapping in another room. Mixed rollouts ignored the lookahead flag.
- **Decision:** Prefer checkpoints passing the validation return filter, then rank useful exploration and mission outcomes. Keep advancement thresholds, broaden promotion validation and bias stalled replay toward current failures. Bound DAgger feature storage and counterfactual labels. Decay learning rates while preserving entropy pressure.
- **Rejected alternatives:** Relaxing promotion to match the previous result would hide failures. Reweighting reward without measured component dominance would confound comparison.
- **Consequences:** Trainer v5 requires fresh runs. Selection can differ from the previous composite. No weights or release gates change.
- **Affected docs:** [Training §8.7](24-training.md#87-trainer-v5-audit), [evaluation §3](25-mission-evaluation.md#3-teacher-and-credit-assignment).

## ADR-047 — Spatial v2 as the development Explore preview, not a release default

- **Status:** Accepted for development builds only. No release or physical validation gate changes.
- **Context:** The Phase 11 rig run selected a spatial v2 research policy, with no convincing final
  coverage or contact improvement. The project owner chose spatial v2 for the next hands-on trial.
- **Decision:** In the native development build, Explore selects the spatial v2 preview by default.
  A connection never initiates motion. The same observation adapter and feature builder serve the
  simulator and phone. The preview loads the exact matched map/policy exports from the Phase 11 run
  (see PR #13); checks their schema and hashes, uses corrected baseline localization, and returns
  only a legal high-level slot. All STOP, lift, battery, telemetry and action guards still apply.
  The previews' manifests keep both activation gates pending. Invalid weights, inference failure,
  latency over budget, or loss of corrected localization fall back to the deterministic Phase 11
  planner for that session. Setup can turn the preview off and return to Classic.
- **Release boundary:** Production does not receive preview bundles from its composition root or
  relax either gate. Classic remains the release default. Reconnect never resumes motion.
- **Trade-off:** Inference and BLE behavior have not been tested on a physical BB-8. Use the
  [development smoke checklist](manual-tests/spatial-v2-preview.md) before collecting sessions.

## ADR-048 — Bluetooth gamepad driving through a local Expo module

- **Status:** Accepted
- **Date:** 2026-12-12
- **Context:** The developer wants to drive BB-8 with a PS4 DualShock 4 paired to the phone over Bluetooth. Android delivers gamepad sticks as `MotionEvent`s (`SOURCE_JOYSTICK`) and buttons as `KeyEvent`s to the activity's window; React Native exposes neither. Android only reports a stick when it moves, so a held stick is silent, and Android's own Back action fires on the pad's circle button (`BUTTON_B`).
- **Decision:** A local Expo module, `app/modules/bb8-gamepad` (Kotlin, autolinked from `modules/`), wraps the activity's `Window.Callback` while JS listens. It turns the left stick into `onStick`, standard buttons and the D-pad hat into `onButton` with PlayStation names, and connected pads into `onControllers`, and consumes those events so circle is not Back. A pure `runtime/gamepad.ts` (`GamepadDriver`) maps them onto the same runtime intents as the touch controls: left stick drives (deadzone 0.15, resent every 175 ms); circle = STOP (or cancel Aim); cross = Aim (then Set forward), with the left stick turning BB-8 at up to 120°/s while aiming; triangle = Return home; square = Patrol on/off; D-pad up/down = next/previous Speed stop. After circle, cross, triangle or starting Patrol the stick must return to center before it drives again, so a pushed, jittering stick cannot undo a STOP or cancel autonomy the moment it starts. Centering the stick, the pad disconnecting, the app leaving the foreground or the Drive screen closing stops BB-8. A deflected stick that reports nothing for 5 s also stops it (any movement resumes), in case the pad died before Android noticed. The module is loaded with `requireOptionalNativeModule`, so a build without it simply has no gamepad.
- **Rejected alternatives:**
  - *A third-party gamepad library:* the few React Native ones are unmaintained or keys-only (no analog axes), and each adds a dependency to vet; the needed native code is under 200 lines.
  - *Overriding `dispatchGenericMotionEvent` in `MainActivity` with a config plugin:* edits generated code by text matching, which breaks more easily on Expo upgrades than wrapping the window callback at runtime.
  - *Right stick or triggers for throttle:* the Speed stops and stick tilt already set speed; one stick keeps the Sphero Aim driving model.
- **Consequences:** Native code changes, so the APK must be rebuilt. Button positions follow Android's standard layout, which a DualShock 4 matches on Android 10 and later; older Android versions may swap buttons. The 5 s silence stop can interrupt a long, perfectly still full-tilt push. Untested on a phone and a real pad ([manual test](manual-tests/gamepad.md)).
- **Affected docs:** [doc 09 §Gamepad](09-map-ui.md#gamepad), [manual test](manual-tests/gamepad.md), [roadmap](13-roadmap.md#current-status).

## ADR-049 — Quiet cockpit: a driving-first UI with one screen skeleton, global safety notices and a calmer look

- **Status:** Accepted (2026-12-12). Supersedes the look part of ADR-022 (the HUD); ADR-022's steering stays as amended by ADR-023. Replaces ADR-023's **Aim now** cue with a notice and an outlined Aim key.
- **Date:** 2026-12-12
- **Context:** The owner asked for a full UI/UX redo because the app felt saturated, cramped and full of buttons. Counted in the code on a 360 × 780 dp phone: Drive showed 12 targets at rest and 16 while recording; the Map sheet 17–19 (8 chips, a mode badge, a 3-line Phase 10 strip, two key rows) over a map of about 360 × 213 dp. Every element had the same treatment (outlined key with two white pins, caps label, pinned rail), so nothing led. Safety information lived in the wrong place: why autonomy stopped, a lift and a lost position showed only inside the Map, for 4 s; critical battery stopped Patrol with no message; every sheet hid the battery. Disconnect sat beside Stats and Setup with no confirmation, though it forgets an unsaved map. Half the driving controls (Drive keys, speed switch, Aim cue) did not work with a thumb on the stick. The redo was designed by parallel agents (inventory, critique, information architecture, visual system) and checked against Anthropic's public `frontend-design` skill and two anti-slop checklists (rand/cc-polymath `anti-slop`, UIZZE `anti-ui-slop`): spend boldness in one place, structure must carry information, no caps eyebrow labels, no `A · B · C` meta strings, no cards in cards, no invented controls, motion only in answer to a person.
- **Decision:**
  - **One skeleton for every screen** (`components/Faceplate.tsx`): top bar (title, status cluster, one trailing button) → notice slot → stage → action row (at most three `Button`s, at most one primary) → deck. The status cluster is information only: recording dot and clock, battery dot and word (Charging, OK, Low, Critical; the voltage moved to Diagnostics and the Menu), and, on Drive, a **Gamepad** chip while a pad is connected (ADR-048).
  - **The deck.** STOP is a 96 dp red octagon (88 below 760 dp), the only octagon and the only red fill, at the same bottom-left place on every connected screen and sheet; it fires on touch-down, answers TalkBack's activate and buzzes 20 ms. The dial stays mounted at the same tree position while connected and has two sizes, full on Drive and compact (168 dp) under any sheet; Joystick and AimDial take the size as a prop and re-measure without remounting, because unmounting stops BB-8 and ends Patrol.
  - **Density budget**, a rule: Drive at rest at most 5 targets outside the dial and STOP (6 while BB-8 drives itself), the Map Follow / Fit / More plus at most three keys and the map itself, a sheet one primary plus its rows. What breaks it moves to a sheet.
  - **Global notices** (`ui/notices.ts`, a pure function of the snapshot): one sticky banner at a time by priority on Drive, the Map and every sheet (reconnecting; lifted with **I'm at home**; why autonomy stopped; `lastError`; recording problem; lost position; estimated arrival; critical battery; low battery once per connection). Two new runtime notices so no stop is silent (ADR-031): a critical-battery stop and the Patrol time limit (`AUTONOMY_NOTICE`). Map-only toasts stay on the canvas.
  - **Drive**: readings (speed, this drive) with sentence-case labels under them, or a task card while BB-8 drives itself (mode, intent line, cue, one stop key, "Touch the dial to take over."); recording marks in a fixed slot; **Top speed: Slow / Medium / Fast** as a segmented control (the 50 / 85 / 140 caps moved to Diagnostics); action row **Map · Aim · Record**. Aim is outlined while unaimed, with the Aim hint in the notice slot. "Manual" is never shown.
  - **Map**: the canvas is the stage; Follow / Fit / More on it; a HUD card top left (mode, intent, cue, unfolds Phase 10 details); action row **Explore · Patrol · Go home** (Patrol moved here from Drive). More opens **Map options** over the canvas only: Rooms, I'm at home, layers, Classic / RL, Clear map. Questions (Go anyway, Clear map, Load, Delete, Disconnect) borrow the action row or sit under the list, never a dialog over STOP.
  - **Menu replaces Setup** (sheet key stays `setup`): driving, lights, Personality / Stats / Diagnostics rows, the research switches folded under **Experimental**, Disconnect at the bottom, confirmed in place only when a recording or an unsaved map would be lost. Connect opens an **offline Menu** with Stats and Diagnostics.
  - **Navigation** stays without a library: `AppShell` holds the open sheet and a static `PARENT` table, so Back and Android's Back go up one level (Rooms → Map; Personality, Stats, Diagnostics → Menu); a sheet body may own one inner level (an opened recording). Robot-only sheets fall back to their nearest surviving ancestor on disconnect.
  - **Look ("Quiet cockpit")**: dark, Exo 2 only, sentence case (caps only for STOP), labels under values, grouping by space (8 / 24 / 32 dp) instead of boxes. Color meanings: cream = measured, selected, on and the primary action; cyan = good status and map walls; coral = live signal, drawing only; red = STOP and the recording dot only; blue = BB-8's back light only; orange = BB-8 itself; lavender = map guesses, always dashed. Radius encodes kind: surfaces square, pressable things 4 dp, round things circles, STOP an octagon. No rails, pins, hexagons or caps labels. Rooms gains **Rename** (`Runtime.renameRoom`; only the saved name changes, ADR-026).
- **Rejected alternatives:**
  - *A vertical speed gear next to STOP* (the first IA proposal): a thumb that misses STOP could land on it, and STOP fires on contact; a segmented control above the action row keeps 24 dp of nothing around STOP.
  - *A navigation library* (React Navigation or Expo Router): two screens and six sheets at most two levels deep; a parent table is a dozen lines and cannot unmount the dial behind a route transition.
  - *Keep the dial full size under sheets* ("the deck never moves"): it left the Map about 213 dp of height. Keeping STOP fixed and only shrinking the dial gives the stage the room without moving the thing muscle memory needs.
  - *Show safety notices only on the Map* (as before): a stop then looks like a hang on every other screen, against ADR-031.
  - *Keep the HUD devices* (rails, pins, hexagons, caps labels) as identity: they repeated on every element and said nothing; Exo 2 and the dial carry the identity alone.
  - *Patrol on Drive*: it is an autonomy mode like Explore and belongs with the map that shows it; it costs one more tap. Revisit if the owner uses Patrol without the map often.
- **Consequences:** Drive shows 5 targets at rest; the Map canvas is about 360 × 380 dp at 360 × 780. Every safety notice reaches the driver wherever they are. `Key`, `TapKey`, `Rail`, `HeaderLink`, `Hex`, `HexButton`, `SpeedSwitch`, `DriveKeys`, `AimCue`, `RecordingPanel`, `ModeBadge` and the Phase 10 strip are gone or unused. UI copy changed (Setup → Menu, Return home → Go home, Stop rec → Stop recording, Phase 10 autonomy (Exp) → Smarter exploring, Better localization & return home → Better return home), so older manual tests were reworded. The web preview used for screenshots lives outside the repo; the app still does not run in a browser (ADR-015). Nothing has been checked on a phone. **On the phone, check:** STOP's touch-down, vibration and octagon hit area on every screen; multi-finger use of the action row, Top speed, marks and map buttons; that opening or closing a sheet never stops BB-8 or Patrol; Back order; the global banners; TalkBack; font scale 1.3; a 360 × 700 phone ([manual test](manual-tests/ui-redesign.md)).
- **Affected docs:** 01, 09, 10, 13, 20, 21, 22, 23, `AGENTS.md`, `docs/manual-tests/ui-redesign.md` and the older manual tests that named the old controls.

## ADR-050 — Assumed walls in Phase 10 tracing, and a Tour over explored floor

- **Status:** Accepted (2026-12-13). Applies inside the Phase 10 opt-in only (assumed walls); the Tour works with any map.
- **Date:** 2026-12-13
- **Context:** In a simulated 3 × 3 m room with a table and chairs, Phase 10 explore felt like "a bumping machine": `SawtoothTrace` touched a long straight wall every 10–20 cm (`awayM` 0.085 m, the gait of doc 23 §4), and the planner sent BB-8 back to walls it had already touched, because a few contacts leave thin occupied marks that do not stop a frontier or a trace target from looking new. The owner asked that BB-8 assume an obvious wall continues after two touches and go explore something else, and for a way to drive around what it has already mapped.
- **Decision:**
  - **Assumed walls** (`brain/autonomy/assumedWalls.ts`, `ASSUMED_WALL_PARAMS`). After two touches that look like one straight wall (0.08–1.6 m apart, impact directions within 25°, the chord along the wall, not into it), `SawtoothTrace` draws a straight line through them, writes it into occupancy two cells thick at log-odds 0.75 (above `tauOcc`, so A* avoids it, and one pass of the robot over free floor clears it), extends it up to 1.2 m past each touch until a cell the robot drove over (the wall cannot be there) or another wall (a corner), and ends the trace as succeeded. The first stride on a new wall is 0.4 m at 7° off the wall (was 0.085 m at 19°), so the second touch lands farther along and the line is better.
  - **Planner** (`CandidatePlanner.ts`): a target that sits on an assumed wall or behind one is dropped as `unreachable`; an immediate `TracePerimeter` checks how much of the wall ahead is already on the map (`mappedAheadFraction`, threshold 0.3) and traces the other way or not at all; `needsLocalization` is skipped while assumed walls are on, since the assumed wall replaces the re-touch it asked for; every route starts from `routeStart`, the nearest passable cell when the pose cell has become a wall.
  - **Tour** (`brain/behaviors/Tour.ts`, `AutonomyController.startTour`, `Runtime.startTour`, mode `tour`). For 90 s BB-8 picks spots on known free floor with 16 cm clearance, fewest visits first, a little farther preferred, seeded noise so tours differ; it plans a safe route (known floor only, a penalty within 14 cm of a wall), or allows up to 0.35 m over unknown floor when known floor is a set of thin trails; it straightens the route where the line stays clear and drives it with `GoTo`. After three empty picks, the time limit or **Go home**, it returns home with `ReturnHome`. The Map starts it from **Map options → Drive → Tour** while BB-8 is not driving itself (the action row already holds three keys, ADR-049); while it runs, the HUD and Drive's task card say *Touring* and the stop key reads **Stop tour**. It refuses to start with nothing mapped ("Map some floor first, then tour").
- **Rejected alternatives:**
  - *Assume a wall from a single touch* (a short stub through one contact): in 12 simulated missions it lowered returns home from 12/12 to 7/12, because a stub at a chair leg closes real passages.
  - *Keep assumed walls as display-only hypotheses*, like the lavender guesses (doc 23 keeps those out of occupancy): frontiers, trace targets and A* read occupancy, so a wall kept outside it would not stop BB-8 going back to it. Assumed walls are not those guesses: they are written only after two real touches and one pass over free floor clears them.
  - *A wider wall margin for the Tour* (0.26 m): no fewer bumps, fewer reachable spots.
  - *A fourth key "Tour" in the Map's action row*: breaks the three-key budget (ADR-049).
- **Consequences:** Simulated, 12 seeds of the table-and-chairs room, Phase 10 explore before → after: bumps 50.4 → 28.5 per mission (21 → 10 per minute), gap between consecutive touches 0.30 → 0.70 m, touches that repeat a known spot 19 → 4.6, covered floor 38 % → 64 %, home 12/12 → 11/12. Tour, same room, 90 s each: about 19 m driven, 3.0 bumps per tour (all on chair or table legs), 39 % of the known floor visited, home within 15 cm in 9/12. Risk: a Tour seldom touches walls, so odometry drifts with nothing to correct it (one run got stuck under the table and its estimate drifted 0.5 m). Nothing checked on the robot. Needs an APK rebuild. **On the phone, check:** that two touches on a real wall draw the right line (impact direction convention), that a chair leg does not become a wall across a passage, that a Tour keeps off chair legs and that Go home and STOP end it ([manual test](manual-tests/assumed-walls-tour.md)).
- **Affected docs:** 01, 08, 09, 13, 23, `AGENTS.md`, `docs/manual-tests/assumed-walls-tour.md`.
