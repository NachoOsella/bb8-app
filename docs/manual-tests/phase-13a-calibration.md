# Manual test: Phase 13A physical calibration (sessions A–D)

- **Task / phase:** [Roadmap, Phases 11–13](../13-roadmap.md#phases-1113--explore-understand-and-return), ADR-034–ADR-039
- **App commit / version:** record the installed commit (`git rev-parse --short HEAD`) and the phone model and Android version
- **Estimated preparation:** 15 minutes per session after charging; sessions A and B take 10–15 minutes each once the floor is ready

These sessions measure the real robot so the simulator stops guessing. They do not approve any
behavior: a session that "looks good" is data, not a gate. The agent prepares the software and
analyses the recordings; a person present runs every step. If the installed build does not allow a
step, write down the limitation and skip it.

Related procedures: [phase-10](phase-10.md), [localization-return-home](localization-return-home.md),
[motion-safety](motion-safety.md).

## Before starting (every session)

- [ ] BB-8 charged (at least 15 minutes on the base) and off the base. Write down the starting battery state.
- [ ] Official app closed and no other device connected to the BB-8.
- [ ] Phone has the build being measured (`bunx --bun expo run:android` in `app/`).
- [ ] Level, cleared floor: no stairs, drops, pets or people crossing the path. Fragile objects removed.
- [ ] Home marked with tape (a cross for the centre, a line for the heading). STOP within reach.
- [ ] Session recording enabled. **One recording per attempt.**
- [ ] Tape measure (cm). Optional: an overhead video with a fixed scale, only with consent of anyone in frame.
- [ ] Write down floor type (tile, wood, rug). **Never mix floor types in one session.**
- [ ] Write down which switches are on: Menu → Experimental → **Better return home**, **Smarter exploring** (Phase 10).

Stop the case at once if STOP, lift detection or manual control fails, and keep the recording. For
other failures, write down the attempt and retry at most twice. Keep failed attempts; do not pick
only the best video.

## Session A — control and linear odometry

| # | Action | Expected result | Pass |
|---|---|---|---|
| A1 | Place BB-8 on the home cross. Run **Aim** and check the tail light faces you. Check STOP as in [motion-safety](motion-safety.md). | Heading matches the tape line; STOP halts motion. | [ ] |
| A2 | Tape a straight line of measured length that fits with margin (for example 1.50 m). Write down the length. | — | [ ] |
| A3 | Start a recording. Press **Mark**. Drive along the line at a normal speed and stop at the end. Press **Mark**. Measure the robot centre's real end point: distance along the line and lateral offset (cm). | BB-8 stops near the end of the line. | [ ] |
| A4 | Repeat A3 in the opposite direction. Repeat each direction 3 times (6 recordings). | — | [ ] |
| A5 | Drive a sequence of turns (for example four 90° turns to the left) and return to the cross; then the same to the right. Measure the final position and heading error. | — | [ ] |
| A6 | (Optional, separate session) Repeat A2–A5 on a different floor. | — | [ ] |

Reported displacement: replay each recording and read the estimated pose at the two marks from
`trajectory.csv`:

```sh
bun run replay -- recordings/<file>.ndjson --mapper baseline --out out/13a/<file>
```

The replay uses the baseline mapper, not necessarily the live corrected pose; write down which one
you read. Never measure the physical distance from the app's own map.

## Session B — contact direction

Use the dedicated four-group procedure in step 1 of [localization-return-home](localization-return-home.md)
and step 1 of [phase-10](phase-10.md), in its own recording.

| # | Action | Expected result | Pass |
|---|---|---|---|
| B1 | Start a fresh recording. Press **Mark** exactly once, then make at least 5 valid frontal contacts with a wall. | Each bump shows in Diagnostics → Sensors → Last bump. | [ ] |
| B2 | Press **Mark** once; at least 5 contacts on the **left** side. | — | [ ] |
| B3 | Press **Mark** once; at least 5 contacts on the **back**. | — | [ ] |
| B4 | Press **Mark** once; at least 5 contacts on the **right** side. Stop the recording. | — | [ ] |
| B5 | Run the analysis below. | `calibrate.ts` reports four groups. | [ ] |

Do not press **Mark** for anything else in this recording: the analyser counts marks to find the
group (front, left, back, right).

```sh
SESSION=recordings/<calibration>.ndjson
bun tools/ml/phase10/calibrate.ts "$SESSION"
bun run replay -- "$SESSION" --from-rx --out out/13a/calibration-rx
```

Read `biasDeg` and `sigmaDeg` per group, `sampleGapP95Ms`, `gapsOver500Ms`, `conventionConsistent`
and `impactNoiseDeg`. If any absolute bias is 15° or more, `impactNoiseDeg` is `null`: check the
axes, the starting heading and the grouping before anything else. Do not hand-tune the bias. The
sample gap describes data delivery, not command latency; command latency needs the command, the first
visible motion and the video together.

## Session C — simple return

| # | Action | Expected result | Pass |
|---|---|---|---|
| C1 | Photograph the layout. Start a recording at the home cross with **Better return home** off and **Smarter exploring** off. Explore about 2 minutes, then press **Go home**. | Classic return runs. | [ ] |
| C2 | When BB-8 stops, measure the distance from its centre to the cross (cm) **before moving it**. Write down whether the HUD declared arrival. | — | [ ] |
| C3 | Repeat from the cross with **Better return home** on. | — | [ ] |
| C4 | Repeat with **Smarter exploring** on; let the budget or a manual request start the return. | The HUD card shows the return reason and, unfolded, *Home spot confirmed* or *Home spot estimated* only if it arrived. | [ ] |
| C5 | Alternate the order of variants between blocks (for example A-B-C, then C-B-A) so battery level does not favour one. | — | [ ] |

For each run, write down what started the return (manual, budget, battery, recovery), when the HUD
changed, whether BB-8 passed close to home and kept going, the return duration, the declared arrival,
the physical distance and any human intervention.

## Session D — doorway crossing and return

| # | Action | Expected result | Pass |
|---|---|---|---|
| D1 | Choose a wide doorway between two cleared areas. Measure its clear width (cm) and the home position. | — | [ ] |
| D2 | With **Smarter exploring** on, explore from home. Tap a recording mark (Bump, Corner or Slip: each saves a timestamped `mark` line; note which moment each tap was) at: doorway detected in the HUD card, approach, physical crossing, new zone shown, return start, end. | — | [ ] |
| D3 | After BB-8 has crossed, request **Go home**. Observe whether it reuses the doorway. Measure the final distance to the cross. | — | [ ] |
| D4 | Repeat letting the return start on its own. | — | [ ] |
| D5 | In a later session, move a chair before starting (never during motion) and repeat D2–D4. | Contacts with the moved chair are recorded as unexpected; the robot still returns. | [ ] |

If a run fails, classify it: doorway never shown, doorway chosen but not crossed, or crossed but
the robot lost its position. Use a normal recording, separate from the session B calibration.

## Measurements to record

Copy this sheet once per session.

- **Phone / Android:**
- **Build / commit:**
- **Robot:** `BB-533B` (battery at start / end):
- **Space and floor:**
- **Variants and order:**
- **Safety checked before starting:** STOP [ ] lift [ ] cleared [ ]

| # | Variant | NDJSON file | Start / target | Key event (crossing / return) | Real distance to mark (cm) | HUD state at end | Human intervention | Notes |
|---:|---|---|---|---|---:|---|---|---|
| 1 | | | | | | | No / Yes (why) | |
| 2 | | | | | | | No / Yes (why) | |

Session A summary (one row per run):

| Run | Direction / turns | Real length (m) | Reported length (m) | Scale = real / reported | Lateral offset (cm) | Heading error (°) |
|---:|---|---:|---:|---:|---:|---:|
| 1 | | | | | | |

Session B summary: paste the JSON printed by `calibrate.ts`.

Sessions C/D summary:

| Run | Variant | Return trigger | Return time (s) | Declared arrival | Real distance (cm) | Doorway reused | Intervention |
|---:|---|---|---:|---|---:|---|---|
| 1 | | | | | | | |

## How the results update the simulator

This part is agent work, done after the sessions (guide §13.6). No calibration tool beyond
`calibrate.ts` and `bun run replay` exists yet; a script that extracts linear scale, lateral drift
and turn drift from marked recordings is **pending**.

1. Split the sessions: fit on some, keep others for checking. Never fit across floor types.
2. Compare real and simulated distributions of longitudinal error, lateral drift, turn drift, impact
   direction spread, contacts per metre and return time.
3. Change one simulator parameter at a time (`app/src/sim/`, scenario noise in
   `tools/ml/phase10/scenarios.ts`, the `--noise` option of `bun run ml:phase10-eval`), then rerun the
   old and new reference runs with the same settings.
4. If the real tail is much longer than the simulated one, add a stress scenario that reproduces it
   instead of widening all noise.
5. Return-time measurements feed the `HomeRoutePlan` effective speeds and multipliers (Q29); crossing
   observations feed `PassageTracker` thresholds (Q30). Any change to these is a parameter change with
   a journal entry, not a new ADR, unless it changes an algorithm.
6. Report how many homes, floors, sessions per condition and interventions. Repeated runs in one room
   help debugging but do not show generalization.

## What to do if something fails

- Write down the step, what happened and the approximate time.
- Press **Mark** when the problem happens (except in the session B recording).
- Do not retry more than twice; export the session anyway.
- Keep personal recordings out of Git unless the owner explicitly approves.

## Report

- Recorded sessions: `recordings/<file>.ndjson` (not committed without approval)
- Result per session: PASS / PASS WITH NOTES / FAIL
- Notes:
