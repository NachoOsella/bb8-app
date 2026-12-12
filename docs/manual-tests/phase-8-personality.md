# Manual test: Phase 8 personality (sounds, light flashes, gestures)

- Doc: [10](../10-expression-sounds-gestures.md), ADR-027
- App build / phone / Android / BB-8:
- Estimated time: 20 minutes

## Before starting

- [ ] **Rebuild and install the APK.** This phase adds a native module (`react-native-audio-api`); a JS update alone crashes or plays no sound.
- [ ] Phone volume up, not on silent. Clear a flat area of at least 1 m around BB-8's home spot. Pick a color in the Menu (Lights) first, so flashes have a color to return to.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect. | A rising "hello" arpeggio from the phone and a short green flash, then your color again. | [ ] |
| 2 | Menu → **Personality**. Tap each chip under **Try a sound**. | Seven different short droid sounds, none longer than about a second, none harsh. The context line reads *BB-8 feels …*. | [ ] |
| 3 | Set volume to 30%, play **Happy**; set it back to 80%. | Clearly quieter, then louder. | [ ] |
| 4 | Not touching the joystick, tap **Look around**, **Nod**, **Shake no** and **Shiver**, one at a time. | BB-8 turns its head left and right; bobs twice; shakes no three times; trembles. Each ends facing where it began and stopped. Note any gesture that looks clumsy or late. | [ ] |
| 5 | Start **Look around** and touch the joystick at once. | The gesture stops, and BB-8 drives as you push. | [ ] |
| 6 | Drive gently into a wall. | An "ouch" and a red flash. A harder hit sounds lower. | [ ] |
| 7 | Open Map, tap a free spot a meter away (Tap-to-Go). | When BB-8 arrives: a happy chirp, a green flash and, after it stops, a nod. | [ ] |
| 8 | Tap-to-Go into a spot that cannot be reached (behind a wall). | When it gives up: a confused sound, a violet flash and a shake no. | [ ] |
| 9 | Put BB-8 at home and tap **I'm at home**. | A soft downward "relief" sound and a blue flash. | [ ] |
| 10 | In Personality, turn **Sounds**, **Light flashes** and **Gestures after autonomy** off, and repeat step 7. | No sound, no flash, no nod. Sound keys still play when tapped. | [ ] |
| 11 | Turn them back on. Disconnect. | A slow "sleepy" sound. | [ ] |

## Record

- Gestures that looked clumsy, late or too small (step 4), and how:
- Any sound that was too loud, too long or unpleasant:
- Distance BB-8 moved during **Nod**:
- Result: PASS / PASS WITH NOTES / FAIL

If BB-8 keeps moving after a gesture or after step 5, press STOP, record it, and do not repeat the step.
