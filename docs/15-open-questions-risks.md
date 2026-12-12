# 15 — Open questions and risks

Living list. When a question is resolved, move it to "Resolved" with evidence (recorded session, test, source) and update the affected doc.

## Open questions

| ID | Question | Affects | How to resolve | Phase |
|---|---|---|---|---|
| Q1 | Which BLE library works without patches with the project's Expo/RN versions? | doc 05, ADR-005 | Spike ("the first one that works") | 0 |
| Q2 | Does `roll` accept 5 bytes (with `reverse`) in BB-8 firmware? (D2) | doc 04 §4.2 | Send and check MRSP | 1 |
| Q3 | Actual order of collision parameters (D1) | doc 04 §8.2 | Asymmetric thresholds | 2 |
| Q4 | Does configure locator work with 7 bytes? (D3) | doc 04 §7.1 | Send and check reset | 2 |
| Q5 | Acceleration sign in frontal collisions | doc 04 §8.3, doc 07 §5.2, simulator | Controlled frontal collision | 2 |
| Q6 | What is the highest stable streaming frequency on the phone? | doc 04 §6, doc 02 | Try N = 40, 20, 10 | 2 |
| Q7 | Actual locator drift on the floors at home | doc 03, simulator, SLAM parameters | 1 m square, 5 repetitions | 2 |
| Q8 | Latency from command to movement and command to response | doc 06, doc 10 | Recording with marks | 2 |
| Q9 | Can the 60 ms interval between packets be reduced? | doc 05 | Measure errors at 40 and 30 ms | 2 |
| Q10 | Is attitude `yaw` more reliable than deriving heading from the locator? | doc 07 §4 | Compare across sessions | 5 |
| Q11 | Does BB-8 support macros (CID `50`–`57`)? (D4) | doc 04, doc 10 | `get macro status` | later |
| Q12 | How often do false collisions occur (rugs, uneven surfaces, head)? | doc 03, doc 18 | Review Patrol sessions, especially since the thresholds were lowered to 50/70 (doc 04 §8.2); include measured false-collision rates in simulator randomization | 2, 9 |
| Q13 | Can we tell when the robot is on its charging base (`get charger state`, D7)? | *home* ritual, doc 04 §4.1 | `BB-533B` returned `0x42` (not `00`/`01`/`02`) on 2026-12-09; re-test on and off charger base | 0, 7 |
| Q14 | Exact path for `adb exec-out run-as` | doc 11 §1 | Phase 2 | 2 |
| Q16 | Does BB-8 have an active motion timeout? What value? (D6) Startup now enables it at 1500 ms (2026-12-10); confirm it acts | doc 04, doc 02 (safety) | `docs/manual-tests/motion-safety.md` | 2 |
| Q17 | Does the phone support Vulkan? | doc 09 (Skia package) | Check specs or test | 4 |
| Q19 | **How long does the battery last?** | overall session design | Slow circular drive test | 0 |
| Q20 | How severe is yaw drift over sessions lasting several minutes? | doc 07 | Patrol sessions + full turn | 2 |
| Q25 | Does speed 0 in GO mode stop BB-8 sooner than STOP mode? With STOP it rolled on 0.2–0.5 m (`BB-533B`, 2026-12-10) | doc 04 §4.2, doc 06 | Same push to the same speed, 5 stops with each; measure the distance | 2 |
| Q21 | Do synthetic map-completion predictions transfer to the developer's home? | doc 18 | Evaluate against manually surveyed rooms not used in training | 9 |
| Q22 | How realistic are randomized room shapes, furniture, floor slip, and collision errors? | docs 11 and 18 | Compare simulator inputs/outputs with real sessions and room surveys | 9 |
| Q23 | Can CPU training and pure-TypeScript inference meet the size, workspace, and latency budgets on the actual PC/phone? | docs 12 and 18 | Measure CPU training, exported artifact bytes, workspace, and phone latency; GPU is optional | 9 |
| Q26 | Do inferred openings, connected zones and estimated arrivals correspond to physical rooms? | docs 23–25 | Compare marked doorway crossings and taped home distances with matched Classic sessions, including 5–15° simulated direction noise. | 10 |
| Q27 | Does the GRU outperform deterministic candidate ranking with the same corrected mapper? | docs 24–25 | Freeze the model and compare paired held-out seeds, tail errors and real sessions. Keep learned inference inactive until verified. | 10 |
| Q28 | Does the Phase 11 planner (`heuristic`) beat `heuristic-legacy` and the pre-Phase-11 planner (`ee3f506`) on true return, useful zones and contacts? | docs 23, 25; ADR-034–039 | Paired validation benchmark on stages 1–18 with funnel and failure taxonomy, then frozen test seeds | 11 |
| Q29 | Are the effective return speeds (0.20 m/s, π/2 rad/s) and the 1.35 ETA multiplier right on real floors? | doc 23 §10.1, ADR-034 | Phase 13A sessions A and C: real return time vs `HomePlan` estimate | 13A |
| Q30 | Do `PassageTracker` crossings and `ZoneGraph` zones match physical doorways and rooms? | doc 23 §10.3, ADR-036 | Phase 13A session D with marked crossing times | 13A |
| Q31 | What real evidence promotes an experimental behavior to default (number of homes, floors, sessions, interventions)? | docs 13, 25 | Write the promotion ADR before the first promotion decision | 13 |
| Q32 | Should loop closure ever correct the pose? A capped translation through the wall-line corrector exists offline (`boundedCorrection`, ADR-037), but no simulated proposal has passed the held-out evidence test, so its effect is unmeasured | doc 23 §10.4, ADR-037 | Independent review of `boundedPoseCorrection` and `CorrectedOdometry.shift`; measure proposals in sim stress and real sessions before any default | 11D |
| Q33 | How long do a Phase 11 decision (pool, A* per target, lookahead) and spatial v2 inference take on the phone with Hermes? | docs 23, 24 | Instrument decision time outside the pure layers on the phone | 13 |
| Q34 | A* cannot leave a start cell squeezed between two obstacle cells (a doorway jamb): `findExit` only steps to strictly clearer cells, so every route fails and Phase 10 returns home with budget left (stage 7 seed 1200: `no-alternative` at 53 s with 187 s remaining; same at `ee3f506`). Should the escape allow level clearance for a few cells? | doc 08, `brain/planning/astar.ts` | A bounded fallback (level clearance within 3 cells, only when the strict escape fails) changed 6 of 18 baseline missions, better and worse (stage 7 seed 1200 reached both zones and home; stage 10 seed 1201 lost the home arrival with 6 stalls). Phase 11 proposal-only retries still lost true returns with either one or three equal-clearance steps (doc 25 §6.6). Keep the strict escape | 11 |
| Q24 | Are there enough paired real Classic/RL sessions to support an activation decision despite battery limits? | doc 18 | Run paired sessions from home with matched charge and report uncertainty | 9 |

## Risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| **Degraded battery** after years unused (minutes of runtime or will not charge) | High | High | Measure in Phase 0 before investing; short sessions with return home; evaluate replacement |
| No RN BLE library works well with the New Architecture | Medium | High | Early spike with 3 candidates; fallback: minimal Kotlin Expo module |
| PC cannot build the app (NDK, C++) | Medium | High | Defer heavy dependencies (ADR-017); Gradle limits; EAS Build |
| Drift is so large that SLAM does not converge | Medium | High | Corrected model, wall segments, home, re-anchoring; **exit criterion** to baseline (doc 07 §12) |
| Robot stops on its own because of motion timeout | Medium | Medium | `roll` keepalive every 500 ms (ADR-016) |
| Head causes false collisions or detaches | Low | Medium | Low speed; review Patrol sessions (Q12) |
| BB-8 stays "busy" after abrupt app shutdown | Medium | Medium | 60 s inactivity timeout (ADR-016) |
| Too few collisions → very incomplete maps | High | Medium | Expect map completion across multiple sessions (Phase 7) |
| Battery drains quickly with streaming | Medium | Medium | Measure; lower frequency; pause streaming in `Idle` |
| Firmware differs between BB-8 units | Low | Medium | Read `get versions` on connection and record it in session header |
| JS is not fast enough for the brain loop on the phone | Low | Medium | Measure; move to worklets (ADR-013); reduce N |
| Project grows and loses focus | Medium | Medium | Phased roadmap with criteria; explicit P3 priorities |
| Synthetic room distribution does not transfer to the real home | High | High | Hold out layouts; evaluate on surveyed real rooms; keep the model disabled if it fails (doc 18) |
| 9A invents walls or creates planner detours | Medium | High | Distinct prediction layer; precision gate; predictions only add soft cost and never block A* |
| Battery limits real ML evaluation | High | Medium | Paired short sessions, same initial charge/procedure, report uncertainty; do not enable on inconclusive evidence |
| Phase 11 tuned only in simulation overfits simulator physics | High | High | Calibrate with Phase 13A sessions before tuning weights; keep Classic default |
| Evidence-point hint path diverges from the legacy path used on the phone (ADR-038) | Medium | Medium | Wire `applyWithEvidence` into runtime and `mission.ts` before retraining map v2 |
| CPU training/inference exceeds practical resources | Medium | Medium | CPU is the required baseline; measure and reduce the model; Intel Arc is optional, not assumed |

## Resolved

| ID | Question | Answer | Evidence |
|---|---|---|---|
| R1 | Does BB-8 use API v1 or v2? | **v1** (`FF FF …`) | `spherov2`: `BB8 → Ollie → Sphero`, `_packet = PacketV1` (ADR-004) |
| R2 | Does BB-8 have a speaker? | No; sounds were played by the phone | Product knowledge; consistent with `spherov2` implementing audio only for R2-D2/R2-Q5 |
| R3 | Map with or without the head? | **With the head** | Developer decision (2026-12-09): it is unlikely to come off |
| R4 | Particle filter or pose graph? | **Corrected particle filter**, with exit criterion to baseline | ADR-007 (revised), ADR-018 |
| R5 | Keep the app runnable on the web? | **No**; separate HTML viewer | ADR-015 (accepted by developer) |
| R6 | Is `@shopify/react-native-skia` still the current package? | No: it stopped at 2.14; current version is `react-native-skia` 3.x (requires Vulkan on Android) | npm, December 2026 (ADR-017) |
| R7 | Which `expo-file-system` API to use in SDK 58? | Object-oriented (`Paths`, `File`, `FileHandle`) | `expo-file-system` 58.0.17 package (doc 11 §1) |
| R8 | GATT write type for each characteristic (was Q18) | `…2bb2…` (TX power) is `write` (with response) only; `…2bbd…`, `…2bbf…`, `…2ba1…` support both `write` and `write-without-response`; `…2ba6…` is `notify` | Linux BLE probe on `BB-533B` (2026-12-09; `.agent/journal/2026-12-09-phase0-ble-probe.md`, doc 04 §2.2) |
| R9 | Which way does IMU yaw turn (was Q15)? | **Counterclockwise**: `YAW_SIGN = +1` | Real `BB-533B` session `20261210-170019-manual.ndjson` (n = 240 moving samples): `yaw + heading` median −3.0° (median absolute value 6.0°); locator course minus heading median 0.3° (median absolute value 8.4°, which also confirms heading 0 = +Y, clockwise) |
