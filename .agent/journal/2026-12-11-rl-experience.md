# Session 2026-12-11 — A several-times better experience, and autonomy standing still on the robot

## Task

The owner asked for machine learning that changes the experience several times over, tested with short simulator
experiments first and trained once, plus a fix for v0.5.0: Explore, Tap-to-Go and Return home stood still on the
robot with no message. Full record: [docs/22-rl-experience.md](../../docs/22-rl-experience.md).

## Done

- Three research tracks (A localization, B exploration, C driving) in git-ignored scratch; records copied to docs
  20a, 21a and 22a.
- Implemented and gated: localization and return home (doc 21, ADR-030, passed, behind a Setup switch) and assisted
  driving (doc 20, ADR-029, trained once, failed, hidden).
- Bug: in the simulator the modes move (`tools/ml/runs/bugrepro/repro.ts`). The owner saw no notice, which rules
  out a lift, a reconnect, a refused start and a planning failure, all of which show one. What remained is the
  watchdog, which ended autonomy silently after any 500 ms freeze of the JS thread. With the JIT off
  (`BUN_JSC_useJIT=0`), one Explore step reaches 230 ms on the PC (`tools/ml/runs/bugrepro/timing.ts`). Fixed in
  `runtime/brainLoop.ts` (ADR-031) with notices for every stop; `brainLoop.test.ts`.
- `tools/tsconfig.json` excludes `ml/runs` (git-ignored scratch).

## Open

- Nothing ran on the robot. The next phone session should record each mode; `diag brain-late` lines confirm or
  rule out the freeze.
