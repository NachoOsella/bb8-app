# Session 2026-12-10: hardware calibration and drive feel

## Task

Fix what the first real `BB-533B` session (`20261210-170019-manual.ndjson`, 70 s manual, not committed) showed to be wrong, and make manual driving intuitive.

## Changes

- `shared/angles.ts`: `YAW_SIGN = +1` (Q15 → R9). Everything that used θ was mirrored left to right, autonomy included.
- `brain/behaviors/safety.ts`: every lift signal must now last (free fall 250 ms, signed `az < 0.5 g` 800 ms, spin 300 ms). Upside down now counts as tipped; `|az|` never could.
- `shared/speed.ts`: one `MPS_PER_SPEED_UNIT = 0.0053` instead of three copies of 0.0045; `slipSpeedMismatchMps` 0.25. Autonomy speeds scaled to keep their m/s.
- `protocol/constants.ts`: collision thresholds 50/70 instead of 90/130.
- Joystick: its center is where the finger lands; no lossy throttle (it could drop the last position until the next heartbeat); curve 24 + exponent 1.7; presets 50/85/140, default 50; `joystick` intents logged at most every 100 ms.
- Live mapping: holding the stick still let the commanded speed expire after 550 ms, which SLAM read as slip. Each heartbeat renews it now.
- ADR-023: steering from **Me** by default, with an **Aim now** cue. The aim dial no longer contradicts itself, nor jumps when the finger crosses its center.

## Verification

- Typecheck, lint, 22 tests, `check:sim` (30/30), `check:replay` (no recordings in the repo), `checkSim --autonomy`.
- Against the real session: lift false alarms 67 of 697 samples in 24 bursts → 0; agreement of travel direction and θ (mean resultant length, 1 = aligned) 0.15 → 0.87; driving samples called a slip 69% → 24%; 0 RX errors.
- Simulated Explore coverage at seed 1 still misses its gate (0/5 rooms, as before) and averages 73% (74% before).

## Not verified

- Anything on the phone or robot: [hud-steering](../../docs/manual-tests/hud-steering.md), [phase-2](../../docs/manual-tests/phase-2.md) step 6, [phase-6](../../docs/manual-tests/phase-6-autonomy.md) step 8. Above all, false bumps at 50/70, and whether speed 24 starts BB-8 rolling.
- Independent review of `d6d552b`, `4ba28b6`, and `23574b2` (`protocol/` and `brain/slam/`): **APPROVED** with minor doc/comment follow-ups applied (`constants.ts` wording, `docs/07-slam.md` §9 slip-threshold limit at `vMapping = 47` and updated §12 exit-check numbers: 1.119 m best-particle / 0.427 m posterior mean vs 0.324 m baseline, −245.6%). Note from reviewer: if phase-2 step 6 still sees 0 hardware bumps at 50/70, inspect raw RX for async `07` and test D1 byte order before lowering further.

## Decisions and questions

- New Q25: does speed 0 in GO mode stop sooner than STOP? BB-8 rolls 0.2–0.5 m after STOP. Left at STOP.
- The default Max speed of 50 also caps autonomy.
- Suspicion, not fixed: `resetMap` restarts θ at π/2 even when BB-8 has turned since connecting, so headings planned afterwards would be off by that turn.
