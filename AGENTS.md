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
- Phase 9 training record (how the shipped models were produced, how to retrain): [`docs/19-ml-training-record.md`](docs/19-ml-training-record.md)
- After Phase 9, the search for a several-times better experience (process, short experiments, one training run): [`docs/22-rl-experience.md`](docs/22-rl-experience.md), with assisted driving in [`docs/20-assisted-driving.md`](docs/20-assisted-driving.md) and localization and return home in [`docs/21-localization-return-home.md`](docs/21-localization-return-home.md)

## Current status

Phases 0–8 are implemented in code and pass typecheck, lint, `check:sim`, `check:replay` and the critical tests (CI runs them on every push: `.github/workflows/checks.yml`). Phase 9 code and offline tools are in place (ADR-028: on the baseline map, models bundled but inactive); both models are trained on the PC: the map completer passed its simulator gate (overlay available), the exploration policy failed its own (RL hidden); every real-robot check is open ([`docs/19-ml-training-record.md`](docs/19-ml-training-record.md)). After it: **Better localization & return home** passed its simulator gate and is a switch in Menu → Experimental, off by default (ADR-030); assisted driving failed its gate and ships hidden (ADR-029); the brain loop survives a frozen phone and never stops autonomy silently (ADR-031) ([`docs/22-rl-experience.md`](docs/22-rl-experience.md)). Phase 1A and Aim are verified on the phone and `BB-533B`; the other phone tests are open. The full status, with what is verified and what is pending, is in [`docs/13-roadmap.md`](docs/13-roadmap.md#current-status).

A Bluetooth gamepad (PS4 DualShock 4) drives BB-8 from the Drive screen through the local
`app/modules/bb8-gamepad` Expo module (ADR-048); its phone test is open.

Phase 10 experimental autonomy is off by default. The trained research weights are kept offline and
are not activated. See [training results](docs/26-phase10-training-record.md),
[robot behavior](docs/23-autonomy.md), and [simulator missions](docs/25-mission-evaluation.md).
Run `bun run check:phase10` for bridge determinism.
Inside that opt-in, two touches on one straight wall draw an assumed wall into the map, and
**Map options → Tour** drives around floor already mapped (ADR-050); simulated only, phone test open.

Phases 11–12 are in code: the Phase 11 planner modules (ADR-034–ADR-039) run only inside
the Phase 10 opt-in. The Phase 12 spatial policy v2, DAgger and 12C polygon-truth scenarios are
offline tooling (ADR-040, ADR-041; `bun tools/ml/phase10/check_phase12c.ts`). The full paired
planner benchmark and offline map, GRU and spatial v2 runs are in the
[Phase 11 training record](docs/27-phase11-rig-training.md). Compared with frozen `heuristic-p10`,
Phase 11 improved wall coverage but incurred about 41 extra contacts per simulated mission.
Spatial v2 is the development Explore default (ADR-047); the production build excludes
the preview weights. Phase 13B is in code with its phone check
pending; Phase 13A calibration is described in
[the manual protocol](docs/manual-tests/phase-13a-calibration.md).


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
8. **No copyrighted Star Wars/Lucasfilm assets.** Sounds must be synthesized in code, without samples or media extracted from official apps. For UI work, follow the **Quiet cockpit** in [`docs/09-map-ui.md`](docs/09-map-ui.md#visual-direction-quiet-cockpit) (ADR-049): the shared skeleton, STOP and the dial never move, one meaning per color, sentence case, the density budget; built purely in code.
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
  src/brain/ml/        ← deterministic pure-TypeScript model inference (Phase 9)
tools/               ← replay CLI, simulator CLI, HTML viewer, offline ML training under ml/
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
| Bundled ML models are current | `bun run check:ml-bundle` (regenerate: `bun tools/ml/bundle.ts` from the repo root) |
| Types | `bun run typecheck` |
| Lint (layer boundaries) | `bun run lint` |
| Build and run on Android | `bunx --bun expo run:android` (in `app/`) |
| Replay a session | `bun run replay -- recordings/<file>.ndjson` |
| View maps and trajectories on PC | open `tools/viewer/index.html` (doc 11 §4) |

The app **does not** run in a browser (ADR-015).
