# Manual test: Phase 13B, visible autonomy (intent line, cues, hypothesis layer, diagnostics)

- **Task / phase:** Phase 13B ([doc 09](../09-map-ui.md#phase-13b-the-intent-line-cues-and-decision-diagnostics), [doc 10](../10-expression-sounds-gestures.md#phase-13b-expression-synchronized-to-autonomy-decisions))
- **App commit / version:** record the installed commit and phone model
- **Estimated preparation:** 20 minutes after charging

## Before starting

- [ ] BB-8 charged (at least 15 minutes on the base) and off the base.
- [ ] Official app closed and no other device connected to the BB-8.
- [ ] Phone has the latest build (`bunx expo run:android`).
- [ ] Floor cleared: one room of about 3 × 3 m with a clear doorway into a second area, one box or chair leg in the middle. Home and heading marked with tape.
- [ ] Session recording enabled. Menu → Personality: sounds, light flashes and gestures on.
- [ ] Menu → Experimental → **Better return home** and **Smarter exploring** (Phase 10) on.
- [ ] A second person, or a phone camera, to note when each sound plays.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Open the Map sheet. Press **Explore**. | The Map's HUD card leads with a short intent line (*Tracing the walls of zone A*, then e.g. *Exploring zone A*), not an action code. A **Guesses** chip appears. | [ ] |
| 2 | Watch the map for a minute while BB-8 traces walls. | Lavender dashed lines appear along walls it bumped; dotted lavender lines across possible doorways and gaps. None looks like a solid cyan wall. | [ ] |
| 3 | Toggle **Guesses** off and on. | The lavender layer disappears and comes back; nothing else changes. | [ ] |
| 4 | Let BB-8 go through the doorway. | Line reads *Crossing doorway* while it passes. On entering the new area one short two-note sound, amber flash, and *Entered another zone* under the intent line for about 4 s. | [ ] |
| 5 | Let it cross the same doorway back and forth (or wait for a revisit). | No new discovery sound within 15 s of the last one; the crossed doorway turns into a thin solid lavender link. | [ ] |
| 6 | While BB-8 is exploring, take the joystick for 3 s, then release. | No cue sound plays while you drive. The HUD card leaves the map once the wheel is yours. | [ ] |
| 7 | Count sounds over 2 minutes of exploring (not counting bumps). | At most 5 discovery/ambience sounds per minute, never two within 3 s. | [ ] |
| 8 | Open Diagnostics during exploration. | Phase 10 block shows the intent line, *Recovery level*, a **Return plan** (route, ETA, left/reserve) and **Last decision** with three candidates (score, gain, cost, home, margin, risk) and one dropped (✕ with a reason). | [ ] |
| 9 | Press **Go home**. | One return sound (only once this mission). Line reads *Returning home — ETA N s (asked to)*; N counts down and is a whole number. | [ ] |
| 10 | Let it arrive. Note the Map notice (*evidence-supported* or *estimated*). | Evidence: *Arrived home*, happy sound, green, a small nod after it stopped. Estimated: *I think I'm home*, a soft sound, **no nod and no happy chirp**. | [ ] |
| 11 | Repeat 9–10 with the battery low (if possible) or start a return while BB-8 is moving fast. | Arrival still shows, but no gesture moves BB-8. | [ ] |
| 12 | Export the session. On the PC, open the recording `.ndjson` itself (not replay frames) in `tools/viewer/index.html`. | The event log lists `Cue: …` lines, with *(kept quiet)* for the ones that did not play. | [ ] |

## Measurements to record

| Measurement | Value |
|---|---|
| Sounds heard per minute while exploring (excluding bumps) | |
| Any discovery sound that did not match a real new area / corner / object (time) | |
| Arrival notice (evidence / estimated) and whether the nod played | |
| True distance from home tape at arrival (cm) | |
| Did the intent line ever disagree with what BB-8 was visibly doing? (time) | |

## What to do if something fails

- Record the step, what happened, and the approximate time.
- Use the app's **Mark** button when the problem occurs (it is saved in the session).
- Do not retry more than twice; export the session anyway.
- Stop immediately if a gesture moves BB-8 while it was rolling or while you held the joystick.

## Report

- Recorded session: `recordings/<file>.ndjson`
- Result: PASS / PASS WITH NOTES / FAIL
- Notes:
