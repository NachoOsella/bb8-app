# Manual test: Better localization & return home (doc 21)

- **Task / phase:** [doc 21](../21-localization-return-home.md)
- **App commit / version:**
- **Phone / Android / BB-8:** (BB-533B)
- **Estimated preparation:** 15 minutes; test about 45 minutes

Pure TypeScript: **no native code changed**, so the JS bundle (Metro / `bunx --bun expo start --dev-client`) is enough.
The feature is **off by default**. Nothing here has run on the real BB-8 yet: step 1–4 are the first hardware
measurement (the simulator assumes exact impact directions with the axis convention `atan2(ax, −ay)`).

## Before starting

- [ ] BB-8 charged (at least 15 minutes on the base) and off the base; official app closed.
- [ ] A room with **straight, perpendicular walls** (at least two walls meeting at a corner), about 2 × 3 m, floor
      cleared. Mark home with tape and draw a line on the floor along one wall direction.
- [ ] Session recording enabled (Sessions → Record) before step 1.
- [ ] Mapper is the baseline mapper (the default; the corrector does nothing with SLAM).

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | **Impact direction (hardware measurement).** Connect, aim so BB-8's front faces the wall ahead. Drive straight into that wall 5 times at medium speed (back off between hits). Then turn BB-8 90° (its left side to the wall) and push it sideways into the wall 5 times; then its back, then its right side. Mark (**Mark** button) before each group. | Each bump appears in Diagnostics → Sensors → Last bump. Write down ax, ay for each group. In the simulator's convention, `atan2(ax, −ay)` is 0° for a hit straight ahead, +90° for a hit on the left, ±180° behind, −90° on the right. Record the actual angles: the mean per group (convention) and their spread (accuracy). | [ ] |
| 2 | **Turn bias (hardware measurement).** BB-8 at home, aligned with the floor line. In Drive, spin BB-8 in place 10 full turns one way with the joystick, stop, and note Diagnostics → Yaw; then drive it back to align with the floor line by eye and note Yaw again. Repeat the other way. | The yaw difference between "aligned with the line" before and after, divided by the turned angle (3600°), is the turn bias in % per turn (the simulator randomizes ±1.5 %). Record both directions. | [ ] |
| 3 | Setup → **Better localization & return home** → On. Open Diagnostics. | A **Localization** block reads "Starts the next time BB-8 is at home". | [ ] |
| 4 | Put BB-8 on home, tap **I'm at home**. Open Diagnostics. | Localization reads "Raw odometry (too few bumps yet)", bumps 0. | [ ] |
| 5 | Map → **Explore** (classic) for about 3 minutes. Watch Diagnostics → Localization now and then. | After about 6–12 wall bumps it switches to **Correcting**, with a turn bias in the ±2 % range and most bumps agreeing ("Bumps / agree" above about 60 %). If it stays on Raw odometry with agree near 20 %, the impact direction convention is wrong (record it; see step 1). | [ ] |
| 6 | During step 5, watch the map. | Walls drawn on opposite sides of the room stay parallel instead of slowly rotating; the BB-8 marker may jump a few cm when the bias estimate changes, without painting a streak. "Wall re-anchors" counts up once walls have been touched 3+ times. | [ ] |
| 7 | Press **STOP** once during Explore; restart it. Lift BB-8 briefly once during Explore. | STOP stops BB-8 instantly; lifting stops it and asks to place it at home, exactly as with the toggle off. | [ ] |
| 8 | Let Explore run until it finishes or the battery reaches Low, so BB-8 returns home by itself. | BB-8 heads home; if it gets stuck it backs off, sidesteps and tries again instead of stopping with "Could not return home". Measure the distance between BB-8's centre and the home mark when it says it is home. | [ ] |
| 9 | Repeat 4–8 with the toggle **Off** (same room, similar start). | Classic behavior. Measure the same distance (or note "Could not return home"). | [ ] |
| 10 | With the toggle On, drive with the joystick and bump walls on purpose for 30 s. | Driving feels as before: no noticeable stall when a bump is fitted (on a slow phone a refit may take up to ~150 ms; note any stutter). | [ ] |
| 11 | Stop recording; open the `.ndjson` on a PC. | `{"k":"intent","kind":"setBetterLocalization","on":true}`, `config.brainParams.betterLocalization` in the header of a recording started with it on, and `{"k":"loc","event":"engaged"|"bias"|"wallReanchor"|"fallback",…}` lines. `bun run replay -- <file>` still parses it. | [ ] |

## Measurements to record

| Measurement | Value |
|---|---|
| Step 1: mean `atan2(ax, −ay)` for front / left / back / right hits (deg) | |
| Step 1: spread (std or max − min) of each group (deg) | |
| Step 2: turn bias, clockwise and counterclockwise (% per turn) | |
| Step 5: Localization state after 3 min (Correcting / Raw), turn bias, agree %, bump direction error (°) | |
| Step 8 vs 9: distance from home mark at the end, On vs Off (cm), or "gave up" | |
| Step 10: any stutter while driving (yes/no) | |

## What to do if something fails

- Use **Mark** when it happens; export the session anyway.
- If STOP or lift does not stop BB-8 with the toggle on, pick it up, turn the toggle off, record it, and do not repeat.
- If Localization never leaves Raw odometry in a square room, the step 1 numbers tell why (wrong axis convention or
  too noisy directions); the feature then behaves like classic odometry plus the persistent return home.

## Report

- Recorded session: `recordings/<file>.ndjson`
- Result: PASS / PASS WITH NOTES / FAIL
- Notes:
