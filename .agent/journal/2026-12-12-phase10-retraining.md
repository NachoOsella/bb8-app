# Phase 10 offline retraining recipe

Implemented ADR-033. Added exact simulator passage labels, rare-class losses, mixed PPO with
guided prefixes, choice-only actor statistics, reward v3 and outcome-based validation.
The Linux recipe separates train, resume and frozen test. No app or weight files changed.

Generated eight training and eight validation layouts in temporary storage (158 and 122 crops).
Verified guided-prefix masking, deterministic sampling after resume, rewards, labels, paired
summaries and finite gradients with optimizer steps disabled. Typecheck, lint, 44 tests,
simulation, bridge replay and bundle checks passed. No regression recordings were present.
Full fitting, model export, held-out quality and hardware behavior remain unverified.
The robot planner still controls return reserve and action availability.
