# Manual test: driving with a PS4 gamepad

- **Task / phase:** gamepad driving ([ADR-048](../01-decisions.md#adr-048--bluetooth-gamepad-driving-through-a-local-expo-module), [doc 09](../09-map-ui.md#gamepad))
- **App commit / version:** <hash>
- **Estimated preparation:** 10 minutes

## Before starting

- [ ] BB-8 charged (at least 15 minutes on the base) and off the base.
- [ ] Official app closed and no other device connected to the BB-8.
- [ ] Phone has an APK built from this change (native code changed: a JS-only update is not enough).
- [ ] PS4 DualShock 4 charged and paired in Android's Bluetooth settings (hold **Share** + **PS** until the light bar flashes fast, then pick *Wireless Controller*). Android 10 or later.
- [ ] Floor cleared: about 2 × 2 m.
- [ ] Session recording enabled.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect BB-8 with the pad already paired. | Drive shows **Gamepad** in the top bar, next to the battery status; TalkBack reads *Gamepad connected: Wireless Controller* (or the pad's name). | [ ] |
| 2 | Press **Cross**. Turn BB-8 with the left stick, then press **Cross** again. | Aim opens; BB-8 turns smoothly left and right with the stick; the second Cross sets forward and closes Aim. | [ ] |
| 3 | Push the left stick forward, then left and right, then release it. | BB-8 drives the same way as the on-screen dial and stops within a moment of the release. | [ ] |
| 4 | Press **D-pad up** twice, then **down** once. | **Top speed** moves up one stop per press and down one, from wherever it started (Slow, Medium, Fast). | [ ] |
| 5 | Drive, and press **Circle** with the stick still pushed. | BB-8 stops and stays stopped while the stick is held. It drives again only after the stick is released and pushed again. | [ ] |
| 6 | Press **Square**, wait a few seconds, press **Square** again. | Patrol starts (Drive shows the *Patrolling* card), then stops. | [ ] |
| 7 | Drive away from the start, then press **Triangle**. | Going home starts (Drive shows the *Returning home* card). Release the stick, then push it to take over. | [ ] |
| 8 | Push the stick and hold it still for 6 s. | BB-8 drives about 5 s, then stops; a small stick movement resumes. Note whether the stop came while you were still holding. | [ ] |
| 9 | Push the stick, then switch the pad off (hold **PS** 10 s). | BB-8 stops. Note how long it kept rolling. | [ ] |
| 10 | Push the stick and press the phone's Home button. | BB-8 stops. | [ ] |
| 11 | Back on Drive, press **Circle** while not driving. | Nothing leaves the Drive screen (Circle is not Android's Back). | [ ] |

## Measurements to record

| Measurement | Value |
|---|---|
| Step 8: did the 5 s stop trigger while holding the stick? (yes/no) | |
| Step 9: seconds BB-8 kept rolling after the pad switched off | |
| Any button that did something different from the table | |

## What to do if something fails

- Record the step, what happened, and the approximate time.
- Use the app's **Mark** button when the problem occurs (it is saved in the session).
- Do not retry more than twice; export the session anyway.

## Report

- Recorded session: `recordings/<file>.ndjson`
- Result: PASS / PASS WITH NOTES / FAIL
- Notes:
