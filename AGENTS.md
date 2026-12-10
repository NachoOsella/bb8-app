# AGENTS.md — BB-8 App

Entry point for any agent (Claude Code, Codex, Cursor, etc.) working in this repository. Read it in full before changing code. It is intentionally short: details live in `docs/` and the skills in `.agent/skills/`.

## About this project

An **Android** app built with **React Native + Expo (development build)** to control a **Sphero BB-8**, whose official app is no longer available to install. In addition to manual control, the robot **maps a room from its collisions** (SLAM with a particle filter), **explores autonomously**, **avoids obstacles**, and has a **personality**: synthesized sounds, colors, and gestures.

- Vision and scope: [`docs/00-vision.md`](docs/00-vision.md)
- Decisions and their rationale: [`docs/01-decisions.md`](docs/01-decisions.md)
- Architecture: [`docs/02-architecture.md`](docs/02-architecture.md)
- Phased roadmap: [`docs/13-roadmap.md`](docs/13-roadmap.md)
- How agents work here: [`docs/14-agent-workflow.md`](docs/14-agent-workflow.md)
- Phase 9 ML design: [`docs/18-ml-map-exploration.md`](docs/18-ml-map-exploration.md)

## Current status

Phases 0.2, 1A, 1B, **Phase 2 code** (`protocol/` streaming & collisions, `transport/` with accepted `react-native-ble-manager` 13.0.3 per ADR-005, `controller/`, `brain/behaviors/patrol.ts`, `recorder/` NDJSON v1, `runtime/`, and the HUD `ui/` (ADR-022) with Drive, Aim, Patrol, Recording, Sessions, and Diagnostics), **Phase 3** (`brain/map/` ChunkedGrid + raster + raw-odometry baseline, `sim/` + `SimTransport`, `tools/sim/` + `tools/replay/` CLIs, and the offline Ceramic `tools/viewer/index.html`), **Phase 4 code** (`runtime/liveMap.ts`, `react-native-skia` 3.14 Vulkan `MapCanvas`, Map sheet with "I'm at home" re-anchor, and gesture-handler multi-touch STOP/joystick), **Phase 5** (`brain/slam/` Rao-Blackwellized particle filter independently reviewed, dual baseline/SLAM replay & `checkSim --exit-check` metrics, runtime opt-in `mapper: 'baseline' | 'slam'` defaulting to baseline per **ADR-021**, Map UI particle cloud/halo/confidence layers, and HTML viewer SLAM comparison), and **Phase 6 code** (`brain/planning/` chunk-cached two-level inflated `CostMap`, deterministic A* with hard-cell escape & smoothing, single-pass frontiers & blacklist, hysteresis `PathFollower`; `brain/behaviors/` `Explore`, `WallFollow`, `GoTo`, `ReturnHome`, `Relocalize`, `AutonomyController`, soft collision & lift/battery safety; `runtime/` autonomy loop + 500 ms watchdog + `inspectCell`; HUD Map Tap-to-Go, long-press diagnostic, planned route & frontiers layers, and `Explore`/`Return home` controls; viewer route & frontier layers; and `tools/checkSim.ts --autonomy`) are implemented with passing typecheck (app + tools), layer-boundary lint, `check:sim` (30 Patrol + autonomy smoke), `check:replay`, and 22 critical tests (~60 ms). Phase 1A + Aim verified on Android + `BB-533B`; Phase 2 hardware checklist (`docs/manual-tests/phase-2.md`), Phase 4 phone test (`docs/manual-tests/phase-4-map.md`), HUD, steering, and drive-feel phone test (`docs/manual-tests/hud-steering.md`, ADR-023), Phase 6 autonomy phone test (`docs/manual-tests/phase-6-autonomy.md`), battery runtime measurement, simulator noise calibration against real sessions (yaw sign and nominal speed are done), and SLAM re-evaluation after Phase 2 + Phase 6 `WallFollow` remain open.

## At the start of each session

1. Read this file.
2. Read the 2–3 latest entries in [`.agent/journal/`](.agent/journal/): this is the memory between sessions.
3. Read the docs and skills relevant to the task.

## Golden rules

1. **Do not invent bytes.** Every protocol value (UUID, DID, CID, offsets, masks) must come from [`docs/04-sphero-v1-protocol.md`](docs/04-sphero-v1-protocol.md), which cites its sources. If a value is not there, add it with its source or mark it `UNVERIFIED` and open a question in [`docs/15-open-questions-risks.md`](docs/15-open-questions-risks.md).
2. **The BB-8 uses the Sphero v1 API** (packets start with `FF FF`), not v2 (`8D … D8`) used by newer robots. Do not mix in BOLT, RVR, or Mini documentation.
3. **Respect the layers** (see architecture). `protocol/`, `brain/`, and `expression/` are **pure**: no React, Bluetooth, real timers, or direct `Date.now()`. They receive time and data as parameters.
4. **Critical tests only.** The developer does not want hundreds of tests: test only what meets the policy in [`docs/12-development-testing.md`](docs/12-development-testing.md#test-policy-critical-tests-only) (silent protocol errors, physical safety, algorithm invariants, real bugs). `bun test` must take less than 10 seconds. If in doubt, **do not** add the test.
5. **You cannot test hardware.** If a task requires the BB-8 or phone, finish your part and leave manual test instructions for the person (template at [`.agent/templates/manual-test.md`](.agent/templates/manual-test.md)). Never claim something "works on the robot" without a recording or a human report confirming it.
6. **New decisions = ADR.** If you change a decision in `docs/01-decisions.md` or make a significant new decision (library, data format, algorithm), write an ADR with the template and update affected docs in the same change.
7. **Documentation is part of the deliverable.** If code contradicts a doc, one of them is wrong: fix it in the same change.
8. **No copyrighted Star Wars/Lucasfilm assets.** Sounds must be synthesized in code, without samples or media extracted from official apps. For UI work, follow the dark **HUD** design in [`docs/09-map-ui.md`](docs/09-map-ui.md#visual-direction-hud), built purely in code.
9. **Respect the ML boundary.** Training is offline in `tools/ml/` on CPU-capable Linux. The app uses deterministic pure-TypeScript inference in `brain/ml/` only; no Python, PyTorch, TFLite, ONNX Runtime, or native ML dependencies in `app/`. Predictions never change confirmed SLAM occupancy or block A*, and RL never issues motor commands (doc 18).
10. **Atomic commits.** Commit work in small, logical, self-contained atomic commits (one cohesive change per commit — e.g., a layer, feature, fix, or doc update — with passing checks) so history stays clean and easy to review or revert across sessions. Do not bundle unrelated changes into one commit.

## Available skills (`.agent/skills/`)

Load a skill when a task concerns its topic. Each has standard Agent Skills frontmatter ([agentskills.io](https://agentskills.io/specification)).

| Skill | Use it when… |
|---|---|
| [`sphero-protocol`](.agent/skills/sphero-protocol/SKILL.md) | building or parsing packets, adding a command, debugging bytes |
| [`ble-transport`](.agent/skills/ble-transport/SKILL.md) | working on scanning, connection, BLE writes, Android permissions |
| [`occupancy-slam`](.agent/skills/occupancy-slam/SKILL.md) | working on the map, particle filter, or localization |
| [`exploration-planning`](.agent/skills/exploration-planning/SKILL.md) | working on exploration, A*, path following, behaviors |
| [`map-rendering`](.agent/skills/map-rendering/SKILL.md) | drawing the map or layers with Skia |
| [`session-replay-sim`](.agent/skills/session-replay-sim/SKILL.md) | recording sessions, replaying them, or using the simulator |
| [`droid-expression`](.agent/skills/droid-expression/SKILL.md) | creating sounds, gestures, dances, or robot mood |
| [`android-device-testing`](.agent/skills/android-device-testing/SKILL.md) | preparing a phone test or writing manual test instructions |
| [`docs-and-adr`](.agent/skills/docs-and-adr/SKILL.md) | writing or updating documentation or an ADR |
| [`ml-map-exploration`](.agent/skills/ml-map-exploration/SKILL.md) | designing, training, evaluating, or integrating Phase 9 map-completion / exploration ML |

If your tool looks for skills in another folder (`.claude/skills/`, `.agents/skills/`), create a symlink; see [`.agent/README.md`](.agent/README.md).

## Repository map (planned)

```
AGENTS.md            ← you are here
docs/                ← detailed design (source of truth)
.agent/skills/       ← procedures for agents
.agent/templates/    ← templates (ADR, task, manual test, report)
app/                 ← Expo project
  src/transport/ protocol/ controller/ brain/ sim/ expression/ recorder/ runtime/ ui/ shared/
  src/brain/ml/        ← (future) deterministic pure-TypeScript model inference
tools/               ← (future) replay CLI, simulator CLI, HTML viewer, offline training under ml/
recordings/          ← (future) recorded sessions (.ndjson)
```

## Definition of done for a task

- [ ] Code is in the correct layer and does not violate dependencies between layers.
- [ ] Tests **only** if the change touches something critical under the policy (bytes, safety, invariants, real bug). One good test per behavior, not variations.
- [ ] `bun run typecheck`, `bun run lint`, and `bun test` pass, and the suite stays under 10 seconds.
- [ ] Docs are updated (and an ADR if a decision was made).
- [ ] If `protocol/` or `brain/slam/` is touched: **independent review** by another session or subagent that did not see the implementation (checklist in the relevant skill; doc 14 §1).
- [ ] If hardware is involved: manual test instructions are written.
- [ ] A new entry is added to `.agent/journal/`.
- [ ] Work is committed in small, atomic commits (one logical change per commit).
- [ ] Final summary: what changed, what could not be verified, next steps.

## Commands (Bun — ADR-020)

| Action | Command |
|---|---|
| Install | `bun install` (in `app/`) |
| Critical tests (< 10 s) | `bun run test` |
| Simulator scenarios (opt-in) | `bun run check:sim` |
| Session regression (opt-in) | `bun run check:replay` |
| Types | `bun run typecheck` |
| Lint (layer boundaries) | `bun run lint` |
| Build and run on Android | `bunx --bun expo run:android` (in `app/`) |
| Replay a session | `bun run replay -- recordings/<file>.ndjson` |
| View maps and trajectories on PC | open `tools/viewer/index.html` (doc 11 §4) |

The app **does not** run in a browser (ADR-015).
