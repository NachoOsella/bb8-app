# Manual test: Phase 6 autonomy, Tap-to-Go, and safety

- **Task / phase:** [Phase 6 — Autonomy](../13-roadmap.md#phase-6--autonomy-sim--phone)
- **App commit / version:** the hardware-calibration commits of 2026-12-10 or later (yaw sign)
- **Estimated preparation:** 15 minutes

## Before starting

- [ ] BB-8 charged (at least 15 minutes on the base) and off the base.
- [ ] Official app closed and no other device connected to the BB-8.
- [ ] Phone has the latest Android APK build installed.
- [ ] Floor cleared: ~3 × 3 m room (or boxed area) with one interior obstacle (cardboard box or chair leg) and a clear home corner marked with tape.
- [ ] Session recording enabled before starting autonomy.
- [ ] Measuring tape ready to measure return-home and Tap-to-Go error in cm.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Place BB-8 at the marked home spot, connect, tap **Record**, then open **Map**. | The Map opens with the canvas as its stage; the pose line reads near `0.00, 0.00 m`; the action row shows **Explore**, **Patrol**, **Go home**; **Follow**, **Fit**, **More** sit top right on the canvas. | [ ] |
| 2 | Tap **Explore** and observe for 60–90 seconds (or until walls are outlined). | The HUD card reads *Exploring* (with *Following a wall.* while it traces a wall); BB-8 explores frontiers, reverses ~9 cm after collisions, arcs back to trace walls, and amber frontier squares + cyan dashed route appear on the map. | [ ] |
| 3 | While BB-8 is moving autonomously, tap **STOP** (and test dragging the joystick). | BB-8 stops immediately, mode returns to manual, and the route clears. | [ ] |
| 4 | Tap a **free** (teal) cell across the room on the map (Tap-to-Go). | Cyan crosshair target and dashed route appear immediately; BB-8 turns the right way (not mirrored left to right), plans around mapped obstacles and stops near the tapped spot. | [ ] |
| 5 | Tap an **unexplored** (dark) or **occupied** (cyan wall) cell on the map. | A question over the canvas bottom ("That spot is unexplored. Go anyway?" / "That spot looks like a wall. Go anyway?") with **Cancel** / **Go anyway** in the action row, without covering STOP; tapping **Cancel** dismisses it cleanly. | [ ] |
| 6 | **Long-press** a free cell and a wall cell on the map. | A toast shows the cell state, wall probability and `L` ("Free: 3% chance of a wall, L −1.20", "Wall: 77% chance of a wall, L +1.20"). | [ ] |
| 7 | Tap **Go home** while BB-8 is ~1–2 m away. | BB-8 routes to the home approach point, slows on final approach, stops near home, and triggers re-anchor. Measure final distance from taped home mark. | [ ] |
| 8 | Start **Explore**, then drive it over the floor for 60 s without lifting it. Then **pick BB-8 up** and hold it on its side for 1–2 s; repeat, lifting it level. | No lift notice while it stays on the floor, even when it brakes or pushes a wall. On its side: BB-8 stops, the red banner "BB-8 was lifted. Put it on its home spot, facing the way it started." stays visible on every screen with its **I'm at home** action, and moving BB-8 in the air does not paint fake trail/walls until you set it at home and tap **I'm at home**. A level lift may go unnoticed: note it. | [ ] |
| 9 | Stop recording and export the `.ndjson` session from Menu → **Stats** → Sessions. | Exported file replays cleanly in `bun run replay` and opens in `tools/viewer/index.html` with `R` (Route) and `T` (Frontiers) layers. | [ ] |

## Measurements to record

| Measurement | Value |
|---|---|
| Tap-to-Go stopping error from intended spot (cm) | |
| Return home stopping error from taped home mark (cm) | |
| Chair-leg / obstacle wall-follow behavior (exited cleanly without circling?) | |
| Map canvas usability on phone height (one action row, compact dial) | |

## Autonomy stops (ADR-031)

- [ ] Start Explore, Tap-to-Go and Go home once each. If BB-8 stops by itself, a banner on every screen says why ("BB-8 stopped driving itself: it stopped sending sensor data.", "…: the phone fell behind." or "…: autonomy hit an error."). Write down the text and keep the recording: its `diag brain-late` lines show how long the phone froze.

## What to do if something fails

- Record the step, what happened, and the approximate time.
- Use the app's **Mark** button when the problem occurs (it is saved in the session).
- Do not retry more than twice; export the session anyway.

## Report

- Recorded session: `recordings/<file>.ndjson`
- Result: PASS / PASS WITH NOTES / FAIL
- Notes:
