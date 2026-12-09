# Session 2026-12-09 — Phase 9 ML design

## Task

Add Phase 9 — ML for map completion and exploration — as the final optional roadmap phase, and document its design and constraints in English.

## Changes

- `docs/18-ml-map-exploration.md` (created): defines 9A supervised map completion, 9B PPO Active SLAM, runtime/training boundaries, Float32 artifact contract, Node/Python rollout protocol, domain randomization, safety rules, quantitative evaluation gates, CPU/XPU guidance, and risks.
- `.agent/skills/ml-map-exploration/SKILL.md` (created): adds the Phase 9 workflow and non-negotiable implementation boundaries.
- `docs/01-decisions.md`: marks ADR-011 superseded and adds ADR-019.
- `docs/02-architecture.md`: adds `brain/ml/`, separate predicted map, and offline `tools/ml/` boundaries.
- `docs/08-exploration-navigation.md`: documents the predicted-map cost rule and gated `RlExplore` behavior.
- `docs/09-map-ui.md`: adds the predicted layer and gated Classic/RL switch.
- `docs/11-session-recording-replay.md`: adds model metadata and synthetic-data/evaluation guidance.
- `docs/12-development-testing.md`: adds exactly one critical reference-vector/determinism test for ML.
- `docs/13-roadmap.md`: adds gated Phase 9A/9B after Phase 8 and moves only the motion controller and tactile detector to later ideas.
- `docs/00-vision.md`, `docs/03-bb8-hardware.md`, `docs/07-slam.md`, `docs/15-open-questions-risks.md`, `docs/16-references.md`, and `docs/17-glossary.md`: align scope, terminology, risks, and sources.
- `AGENTS.md` and `README.md`: update project status, Phase 9 links, ML constraints, and skill listing.

## Verification

- Verification level reached (docs/14-agent-workflow.md §2.5): N/A; documentation-only change, no build level applies.
- Tests: no tests added or run. The single critical Phase 9 ML test is specified in docs 12 and 18; there is no app project yet.
- Simulator / replay: not run; implementation and simulator do not exist yet.
- `git diff --check`: passed.
- Repository-relative Markdown links and anchors: checked in all 42 Markdown files; no broken targets or anchors found.

## Not verified

- No model training, export, inference, simulator metrics, real-room evaluation, CPU timing, or phone latency was run; these remain Phase 9 work.
- Intel XPU/IPEX guidance reflects the linked published documentation checked on 2026-12-09; re-check vendor status before setting up an optional GPU path.

## Decisions and questions

- ADR-019 accepts offline Python/PyTorch training and deterministic, allocation-free pure-TypeScript inference. Models remain disabled unless they beat the classical baseline in both simulator and real-session evaluation.
- Added open questions Q21–Q24 for synthetic-to-real transfer, simulator realism, CPU/model performance, and the availability of paired real sessions.
- Phase 9 requires Phases 5 and 6; re-plan first if Phase 5 exits to the raw-odometry baseline. Phase 9B also requires 9A to pass its activation gate.

## Next steps

1. Continue with Phase 0 hardware and battery checks; no Phase 9 work should start ahead of Phases 5 and 6.
2. Revisit the Phase 9 gates and compute requirements after Phase 5/6 readiness is established.
