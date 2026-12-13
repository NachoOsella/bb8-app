# 13 — Roadmap

Short phases, each with a usable result and verifiable **acceptance criteria**. `SIM` = can be completed without hardware; `PHONE` = requires the phone and robot at some point.

> **Revision 3 (2026-12-09).** Adds the gated Phase 9 under ADR-019 and supersedes the previous roadmap's ML deferral. Revision 2 followed external review: it added a hardware check before everything else, split Phase 1, moved `Patrol` to Phase 2, replaced the web UI with an HTML viewer (ADR-015), deferred heavy native dependencies until needed (ADR-017), added an exit criterion to Phase 5, and reduced the personality scope.

## Current status

**2026-12-13 — Assumed walls and Tour in code.** Inside the Phase 10 opt-in, two touches on one
straight wall now draw it into the map so BB-8 explores elsewhere instead of touching it every
10–20 cm; **Map options → Tour** drives around floor already mapped for 90 s, then goes home
(ADR-050). Simulated only (bumps per mission 50 → 29, coverage 38 % → 64 %); needs an APK rebuild;
the [phone test](manual-tests/assumed-walls-tour.md) is open.

**2026-12-12 — UI redesign, the Quiet cockpit (ADR-049).** Every screen now shares one skeleton
(top bar with status, global notice slot, stage, at most three keys, and STOP plus the dial), safety
banners show on every screen, the Menu replaces Setup, Patrol moved to the Map, and the HUD look
(rails, hexagons, caps labels) is gone ([doc 09](09-map-ui.md)). Checked in a web preview harness kept
outside the repo; nothing on a phone yet: [UI redesign phone test](manual-tests/ui-redesign.md).

**2026-12-12 — Gamepad driving in code.** A Bluetooth gamepad (PS4 DualShock 4) drives BB-8 from
the Drive screen through the local `bb8-gamepad` Expo module (ADR-048, [doc 09](09-map-ui.md#gamepad)).
Needs an APK rebuild; the [phone test](manual-tests/gamepad.md) is open.

**2026-12-12 — Phase 11 planner benchmark and offline retraining.** The Phase 11 planner
modules (ADR-034–ADR-039) run inside the Phase 10 opt-in, still off by default. The 18-stage
paired validation found better coverage and connected-zone completion than frozen pre-Phase-11,
but about 41 additional contacts per mission and no clear true-return gain. Phase 12 spatial v2
and DAgger were run offline alongside the new map and GRU. See simulator results and gate verdicts
in [doc 27](27-phase11-rig-training.md). Spatial v2 is the default for Explore in development builds only (ADR-047). Production
is unchanged; the [phone test](manual-tests/spatial-v2-preview.md) is open. Typecheck, lint,
69 critical tests, simulator, baseline determinism, model bundle, Phase 12C and full Python checks
passed. Phase 13B phone checks and the Phase 13A physical calibration remain open.

**2026-12-12 — Phase 10 offline training.** [Training record](26-phase10-training-record.md),
[autonomy](23-autonomy.md), [evaluation](25-mission-evaluation.md), and
[phone checklist](manual-tests/phase-10.md). Both research models were trained, verified for
TypeScript parity, and retained offline. The map met the wall-only precision gate but the
corner, doorway and obstacle heads remain unvalidated. Recurrent PPO plateaued at stage 2.
Neither model is activated; Classic remains the default. Phone checks are still open.

As of 2026-12-11:

Phases 0.2, 1A, 1B, **Phase 2 code** (`protocol/` streaming & collisions, `transport/` with accepted `react-native-ble-manager` 13.0.3 per ADR-005, `controller/`, `brain/behaviors/patrol.ts`, `recorder/` NDJSON v1, `runtime/`, and the HUD `ui/` (ADR-022) with Drive, Aim, Patrol, Recording, Sessions, and Diagnostics), **Phase 3** (`brain/map/` ChunkedGrid + raster + raw-odometry baseline, `sim/` + `SimTransport`, `tools/sim/` + `tools/replay/` CLIs, and the offline Ceramic `tools/viewer/index.html`), **Phase 4 code** (`runtime/liveMap.ts`, `react-native-skia` 3.14 Vulkan `MapCanvas`, Map sheet with "I'm at home" re-anchor, and gesture-handler multi-touch STOP/joystick), **Phase 5** (`brain/slam/` Rao-Blackwellized particle filter independently reviewed, dual baseline/SLAM replay & `checkSim --exit-check` metrics, runtime opt-in `mapper: 'baseline' | 'slam'` defaulting to baseline per **ADR-021**, Map UI particle cloud/halo/confidence layers, and HTML viewer SLAM comparison), **Phase 8 code** (`expression/` mood, synthesized sounds, light flashes and gestures, Personality sheet, `react-native-audio-api`, ADR-027), **Phase 7 code** (room maps saved and loaded from home, Rooms sheet, `checkSim --rooms`, ADR-026), **Phase 9 code** (ADR-028: pure TypeScript inference in `brain/ml/`, map-completion features and the display-only predicted layer, `RlExplore`, the Setup **Predicted walls** overlay and Map **Classic / RL** switch, models bundled by `tools/ml/bundle.ts`, and the offline pipeline in `tools/ml/`; trained models bundled: the map completer passed its simulator gate and the overlay is available, the exploration policy failed its gate so the RL switch stays hidden; [doc 19](19-ml-training-record.md)), and **Phase 6 code** (`brain/planning/` chunk-cached two-level inflated `CostMap`, deterministic A* with hard-cell escape & smoothing, single-pass frontiers & blacklist, hysteresis `PathFollower`; `brain/behaviors/` `Explore`, `WallFollow`, `GoTo`, `ReturnHome`, `Relocalize`, `AutonomyController`, soft collision & lift/battery safety; `runtime/` autonomy loop + 500 ms watchdog + `inspectCell`; HUD Map Tap-to-Go, long-press diagnostic, planned route & frontiers layers, and `Explore`/`Return home` controls; viewer route & frontier layers; and `tools/checkSim.ts --autonomy`) are implemented with passing typecheck (app + tools), layer-boundary lint, `check:sim` (30 Patrol + autonomy smoke), `check:replay`, `check:ml-bundle`, and 32 tests (~350 ms; Phase 9 adds the one `brain/ml` reference test, two cases). Phase 1A + Aim verified on Android + `BB-533B`; Phase 2 hardware checklist (`docs/manual-tests/phase-2.md`), Phase 4 phone test (`docs/manual-tests/phase-4-map.md`), HUD, steering, and drive-feel phone test (`docs/manual-tests/hud-steering.md`, ADR-023), Phase 6 autonomy phone test (`docs/manual-tests/phase-6-autonomy.md`), Phase 7 rooms phone test (`docs/manual-tests/phase-7-rooms.md`), Phase 8 personality phone test (`docs/manual-tests/phase-8-personality.md`), Phase 9 phone test (`docs/manual-tests/phase-9-ml.md`) and real-robot gates (none run on the robot yet), battery runtime measurement, simulator noise calibration against real sessions (yaw sign and nominal speed are done), and SLAM re-evaluation after Phase 2 + Phase 6 `WallFollow` remain open.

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

Phase 9 is after Phase 8 and does **not** block any earlier phase. Phase 5 exited to the raw-odometry baseline (ADR-021), so Phase 9 was re-planned in **ADR-028**: both models read the live map of whichever mapper runs, `BaselineMapper` by default, and all data, rollouts and evaluations use it. Both models ship bundled but inactive. Full design and commands: doc 18 and [`tools/ml/README.md`](../tools/ml/README.md).

### Phase 9A — Supervised map completion

- [x] Freeze and version the Float32 model/feature manifest (`weights.bin` + `manifest.json`, tensor shapes, model version, SHA-256, gates and threshold in `metadata`); pure TypeScript inference in `app/src/brain/ml/` with a workspace allocated once; one critical test against PyTorch reference vectors (`forward.test.ts`).
- [x] Dataset generator: randomized rooms in 6 categories with randomized simulator noise, classic Explore on `BaselineMapper`, 64 × 64 crops with targets and scored-cell masks; train/validation/test split by layout seed (`tools/ml/map-completion/generate.ts`).
- [x] Small U-Net with depthwise-separable convolutions (31,615 parameters, about 19.3 M multiply-accumulates, about 22 ms per forward in Bun) and CPU training in PyTorch (`train.py`).
- [x] Separate predicted layer (`brain/map/predicted/`), hatched display-only overlay with a toggle in the Menu (Experimental); soft A* cost (`λ = 4`) only for unobserved cells and only when `gates.sim` and `gates.real` both pass (off in this release).
- [x] Evaluation tool against no prediction and the line extrapolator with one-cell tolerance; threshold and extrapolator frozen on validation (`evaluate.ts`).
- [x] Train on the full dataset, freeze the threshold, run the held-out test, record the sim gate and bundle the trained artifact: precision 90.8%, recall 45.9%, FPR 0.27%, **sim gate passed** ([doc 19](19-ml-training-record.md)).
- [ ] Phone test of the overlay ([manual test](manual-tests/phase-9-ml.md)) and inference latency on the phone.
- [ ] Evaluate, but do not train, on at least 3 manually surveyed real rooms with at least 2 sessions per room. **Not done: nothing has run on the real robot.**

**9A activation criteria:** with one-cell tolerance (ADR-028), on at least 100 held-out simulator layouts covering all 6 categories, precision ≥ 0.90, false-positive rate ≤ 0.05 and recall at least 0.10 above the frozen extrapolator; in surveyed real rooms, precision ≥ 0.90, FPR ≤ 0.05 and recall above the classical alternative. Report confidence intervals. Until both gates pass, predictions stay a display-only overlay and add no route cost.

### Phase 9B — Exploration policy (Active SLAM)

- [x] Freeze/version the 15 × 15 × 3 observation crop, 10 scalar features, seven-action schema, reward v1 (`reward-v1.json`) and `bb8-rl-rollout` v1.
- [x] Bun workers in `tools/ml/rl/` that run complete episodes on `BaselineMapper` and return one buffer per episode; behavior-cloning warm start and PPO in Python/PyTorch on CPU (`ppo.py`), with fixed validation and test suites.
- [x] `RlExplore` as a high-level action selector only, dispatching through `GoTo`, `WallFollow`, low-speed touches and `ReturnHome`, with every existing safety check and a classic fallback.
- [x] Evaluation tool against classic `Explore` on held-out episodes (`rl/evaluate.ts`, `--write-gate`).
- [x] Classic / RL switch on the Map, shown only when both models validate; Classic is the default and the fallback; not persisted.
- [x] Train the policy, run the held-out evaluation and record the sim gate: coverage per minute 1.54× classic, but return home 43% and coverage per contact 1.01×, so **sim gate failed** and RL stays hidden ([doc 19](19-ml-training-record.md)).
- [ ] Improve return home and coverage per contact, retrain, and evaluate again.
- [ ] Phone test of RL Explore ([manual test](manual-tests/phase-9-ml.md)).
- [ ] Run alternating Classic/RL paired sessions from home under the same fully charged start condition, room, speed limits, and procedure; aim for at least 3 pairs if battery runtime permits. **Not done: nothing has run on the real robot.**

**9B activation criteria:** in at least 100 held-out simulator episodes across at least 5 categories, true-wall coverage per minute ≥ 15% above Classic, coverage per collision ≥ 10% above, ATE no more than 5% worse, final wall coverage at least 95% of Classic, and return-home success ≥ 95%. In real paired sessions, the primary coverage metric must beat Classic, the secondary coverage metric and return-home/localization error must not worsen, and there must be no safety failure. Until then RL stays an opt-in experiment and Classic the default.

All numeric criteria are design gates, not verified results. Parameter counts, operation counts and artifact sizes are computed from the architectures; Bun latency was measured on the training PC; phone latency is to measure. `bun test` adds only the single `brain/ml` PyTorch-reference/determinism test from doc 12; model quality is evaluated with the opt-in tools in `tools/ml/` and manual real-session comparison.

**Phase 9 acceptance:** each model made active passes its simulator and real-session gate. A model that does not pass stays inactive; close/re-plan the ML branch with an ADR rather than weakening the safety or evidence criteria.

### After Phase 9 — a several-times better experience ([doc 22](22-rl-experience.md))

- [x] Three short-experiment tracks in the simulator: localization and return home ([21a](21a-research-a-localization-experiments.md)), exploration ([22a](22a-research-b-exploration-experiments.md)), driving ([20a](20a-research-c-driving-experiments.md)).
- [x] **Better localization & return home** (ADR-030): simulator gate passed, return home 63.3% → 96.7%; one switch (Menu → Experimental → Better return home), off by default ([doc 21](21-localization-return-home.md)).
- [x] Assisted driving (ADR-029): trained once, simulator gate failed, shipped inactive and hidden ([doc 20](20-assisted-driving.md)).
- [x] The brain loop survives a frozen phone and every stop shows a reason (ADR-031; since ADR-049 as a global banner on every screen); the v0.5.0 report of modes standing still on the robot.
- [ ] Phone tests: [localization and return home](manual-tests/localization-return-home.md), the autonomy stops step of the [Phase 6 test](manual-tests/phase-6-autonomy.md). **Nothing has run on the robot.**

## Phase 10 — Experimental autonomy (SIM + PC + PHONE)

Session memory, structure hypotheses, candidate ranking and HUD behind **Menu → Experimental → Smarter exploring**,
off by default (ADR-032, ADR-033; docs [23](23-autonomy.md)–[26](26-phase10-training-record.md)).
Research GRU and map v2 trained offline and kept inactive. Phone checklist: [phase-10](manual-tests/phase-10.md), not run.

## Phases 11–13 — Explore, understand and return

Status legend: **code** = implemented with critical tests; **sim** = exercised by `check:phase10` /
`check_phase12c.ts` only; **bench** = paired simulator benchmark; **robot** = real BB-8 session.
Everything in Phase 11 runs only inside the Phase 10 opt-in.

| Milestone | Scope | code | sim | bench | robot |
|---|---|:-:|:-:|:-:|:-:|
| M0 | `DecisionTrace`, doorway funnel, failure taxonomy ([doc 25 §6](25-mission-evaluation.md#6-phase-1112c-evaluation-additions-adr-041)) | ✓ | ✓ | — | — |
| 11A | Unified `HomeRoutePlan` and per-action budget (ADR-034) | ✓ | ✓ | — | — |
| 11B | 32-proposal pool, swept-disk info gain, hysteresis, Lookahead-2 (ADR-035) | ✓ | ✓ | — | — |
| 11C | `PassageTracker` + `ZoneGraph` (ADR-036) | ✓ | ✓ | — | — |
| 11D | Loop closure, diagnostic by default; capped `boundedCorrection` (0.15 m, translation only) through the wall-line localization path; arrival honesty (ADR-037) | ✓ (correction needs independent review) | ✓ (no closure applied in 24 missions) | — | — |
| 11E | Robust wall fits, evidence points applied by `Phase10Explore` on phone and simulator (ADR-038) | ✓ | ✓ | — | — |
| 11F | `RecoveryLadder` with real telemetry age (ADR-039) | ✓ | ✓ | — | — |
| 12A | Spatial policy v2 contract, TS inference, PyTorch mirror, export (ADR-040) | ✓ (v2 builder, trainer, DAgger warm start and evaluator variant; smoke runs only) | — | — | — |
| 12B | DAgger, selective tutor, PPO diagnostics (ADR-040) | ✓ | diagnostics only | — | — |
| 12C | `TruthLayout`, separated seeds, 8 families (ADR-041) | ✓ | ✓ | — | — |
| 13A | Physical calibration sessions A–D ([protocol](manual-tests/phase-13a-calibration.md)) | protocol only | — | — | — |
| 13B | Visible intelligence: intent line, cue line, hypothesis layer, decision diagnostics, viewer decision markers, cue gate (ADR-042; [doc 09](09-map-ui.md), [doc 10](10-expression-sounds-gestures.md#phase-13b-expression-synchronized-to-autonomy-decisions)) | ✓ | — | — | phone check pending ([manual test](manual-tests/phase-13b-visible-autonomy.md)); perception study not started |
| Eval | Frozen pre-Phase-11 baseline `heuristic-p10` and single-feature ablations (ADR-043, [doc 25 §6.2](25-mission-evaluation.md#62-variants)) | ✓ | ✓ (matches `ee3f506` on 18/18 missions) | coverage recovered, contact and return gates open (doc 25 §6.6) | — |

**Next:** explain the coverage loss against `heuristic-p10` with the funnel and taxonomy before any
other Phase 11 change; the full paired benchmark Classic vs `heuristic-p10` vs `heuristic` (with the ablations) on
validation seeds of stages 1–18; independent review of the brain-adjacent changes (`LoopClosure`
and its bounded correction through `CorrectedOdometry`, `HomeRoutePlan`, `SessionMemory`); the A*
start-escape saddle (Q34); the rooms-v3 retrain with evidence-point hints ([doc 24](24-training.md));
the 13B phone check; Phase 13A sessions A and B on the robot.

**Phase 11–12 acceptance:** a Phase 11 change becomes eligible for the Phase 10 default path only after a
paired benchmark shows no regression in true return, false arrivals and contacts on validation and then
test seeds. No learned model is activated without its simulator and real gates. Promotion from real
evidence (the guide's planned "promotion protocol" ADR) is not decided yet (Q31).

## UI redesign — Quiet cockpit (SIM + PHONE)

Asked by the owner because the UI felt saturated, cramped and full of buttons (ADR-049, [doc 09](09-map-ui.md)).

- [x] Foundation: tokens, `Button` / `Segmented` / `ToggleRow` / `ListRow` / `Notice` / `TopBar`, the `Faceplate` skeleton, STOP as an octagon, the dial with two sizes and no remount, global notices (`ui/notices.ts`) and the two new runtime notices (critical-battery stop, Patrol time limit), `PARENT` navigation.
- [x] Drive and Connect; Map, Map options and Rooms (with Rename); Menu (with the offline Menu), Personality, Stats and Diagnostics.
- [x] Independent review of the screens against the design and the density budget; screenshots from the web preview harness (outside the repo).
- [ ] [Phone test](manual-tests/ui-redesign.md): STOP on every screen, multi-finger use, sheets never stopping BB-8, Back order, global banners, TalkBack, font scale 1.3, a 360 × 700 phone. **Not run.**
- [ ] Decide after a week of use whether Patrol should come back to Drive (ADR-049).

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
