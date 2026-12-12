# BB-8 App

An Android app that gives a Sphero BB-8 a second life after its official app became unavailable: manual control, autonomous room mapping through collisions, and its own personality with sounds, colors, and gestures.

> **Status:** Phase 0.2 has an Android Expo skeleton and shared utilities. The Android build and BLE spike are not yet verified.

**Spatial v2 development preview:** [how to try it with BB-8](docs/manual-tests/spatial-v2-preview.md). The production default and gates are unchanged.

## Where to start

- **For a person:** read [`docs/00-vision.md`](docs/00-vision.md), then [`docs/02-architecture.md`](docs/02-architecture.md) and [`docs/13-roadmap.md`](docs/13-roadmap.md).
- **For an agent:** start with [`AGENTS.md`](AGENTS.md).

## Documentation index

| # | Document | Contents |
|---|---|---|
| 00 | [Vision](docs/00-vision.md) | Goal, scope, and what we will not do |
| 01 | [Decisions (ADR)](docs/01-decisions.md) | Each important decision and rejected alternatives |
| 02 | [Architecture](docs/02-architecture.md) | Layers, folders, data flow, control loop |
| 03 | [BB-8 hardware](docs/03-bb8-hardware.md) | What the robot has, what it senses, and what it cannot sense |
| 04 | [Sphero v1 protocol](docs/04-sphero-v1-protocol.md) | BLE, packets, checksum, commands, streaming, collisions |
| 05 | [BLE transport](docs/05-ble-transport.md) | Interface, library, Android permissions, write queue |
| 06 | [Controller](docs/06-controller.md) | High-level API, connection states, joystick |
| 07 | [SLAM](docs/07-slam.md) | Occupancy map + Rao-Blackwellized particle filter |
| 08 | [Exploration and navigation](docs/08-exploration-navigation.md) | Frontiers, wall following, A*, behaviors |
| 09 | [UI and live map](docs/09-map-ui.md) | Screens, Skia, layers, interaction |
| 10 | [Expression](docs/10-expression-sounds-gestures.md) | Synthesized sounds, gestures, dances, mood |
| 11 | [Recording, replay, and simulator](docs/11-session-recording-replay.md) | Session format and offline tools |
| 12 | [Development and testing](docs/12-development-testing.md) | Linux, Android phone, critical-test policy |
| 13 | [Roadmap](docs/13-roadmap.md) | Phases and acceptance criteria |
| 14 | [Agent workflow](docs/14-agent-workflow.md) | How agents work in this repository |
| 15 | [Open questions and risks](docs/15-open-questions-risks.md) | What still needs verification |
| 16 | [References](docs/16-references.md) | Sources and further reading |
| 17 | [Glossary](docs/17-glossary.md) | Terms used in the documentation |
| 18 | [ML for map completion and exploration](docs/18-ml-map-exploration.md) | Offline supervised map completion, Active SLAM policy, model format, and evaluation gates |
| 19 | [ML training record](docs/19-ml-training-record.md) | How the Phase 9 models were trained: data, commands, hyperparameters, seeds, hardware, times, results, open items |
| 20 | [Assisted driving](docs/20-assisted-driving.md) | Realistic simulator dynamics, the predictive joystick assist and its learned estimator; gate failed, shipped inactive ([20a](docs/20a-research-c-driving-experiments.md): short experiments) |
| 21 | [Localization and return home](docs/21-localization-return-home.md) | Heading-drift correction from wall hits and a persistent return home behind one Setup switch; gate passed ([21a](docs/21a-research-a-localization-experiments.md): short experiments) |
| 22 | [Several-times better experience](docs/22-rl-experience.md) | The whole process: three research tracks, the pick, one training run, results against classic, the autonomy stop fix ([22a](docs/22a-research-b-exploration-experiments.md): exploration experiments) |

## Stack (summary)

React Native + Expo (development build) · TypeScript · native BLE library (to be chosen in Phase 0) · Skia for the map (from Phase 4; package depends on Vulkan) · `react-native-audio-api` for sound synthesis (Phase 8) · Bun for tooling and a small number of critical tests (`bun:test`) · HTML viewer for debugging on Linux · optional Phase 9 ML: offline Python/PyTorch training in `tools/ml/`, pure-TypeScript inference in the app. Android only.

> **Revision 3 (2026-12-09):** adds gated Phase 9 under ADR-019. Revision 2 followed the external review of SLAM, protocol, and roadmap. See the current session report in [`.agent/journal/2026-12-09-phase9-ml-design.md`](.agent/journal/2026-12-09-phase9-ml-design.md).
