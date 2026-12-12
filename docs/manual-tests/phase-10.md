# Manual test — experimental autonomy

- **Task** · [Phase 10](../25-mission-evaluation.md)
- **App commit / version** · record the installed commit and phone model
- **Preparation** · about 20 minutes after charging

## Before starting

- [ ] Charge BB-8 on its base for at least 15 minutes, then take it off.
- [ ] Close the official app and disconnect any other device. Install the current development build.
- [ ] Clear a level floor with no stairs or drops. Mark home and the heading with tape. Keep STOP accessible.
- [ ] Prepare a tape measure and a second area connected by a clear doorway. Enable session recording.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Make a dedicated recording of the four impact groups in [doc 21's test](localization-return-home.md), front, left, back, right. Mark exactly once before each group of five. Stop the recording. | Calibration reports all four groups and their angular errors. | [ ] |
| 2 | Begin a new recording. Aim and explore once with defaults. Record the time, contacts and end distance. | Classic behavior remains available. | [ ] |
| 3 | Start again at the mark with better localization and experimental exploration enabled. | The HUD reports an intent, confidence and a destination when one exists. | [ ] |
| 4 | Test STOP, manual takeover and lift separately while nearby. | Motion ceases and autonomy cannot silently resume. | [ ] |
| 5 | Restart from home. Allow a perimeter pass and a doorway investigation. Observe cues and target changes. | Goals track actual behavior. Guessed openings never become confirmed free space on their own. | [ ] |
| 6 | Request return after passing the doorway. Repeat with automatic return. Measure the distance from the center to the tape before moving BB-8. | Record route choice, reported confidence and physical error separately. A pose estimate cannot prove charging. | [ ] |
| 7 | Re-anchor, repeat with a moved chair, then disable the experiment. | Stale goals clear. Classic mode and the joystick remain usable. | [ ] |

## Measurements and report

Record the session files, floor, starting battery, layout dimensions, true home error (cm), observed contact
count, repeated loops, any dropped controls, cues, notices and approximate timestamps. Mark problems and
export the session even after a failure. Stop immediately on a control or lift failure. Do not repeat that
case. For other failures retry at most twice. Report PASS / PASS WITH NOTES / FAIL for each run.
