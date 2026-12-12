# Manual test: drive feel and following the phone

- Phase: ADR-025 and doc 06 §Joystick (linear speed, start boost, turn speed, Follow my phone)
- App build / commit:
- Estimated time: 15 minutes

## Before starting

- [ ] **Rebuild the APK**: this branch adds the `expo-sensors` native module. From `app/`, `bunx --bun expo run:android`. `bun run start` alone will crash on Drive.
- [ ] Charge BB-8, clear a flat 2 m by 2 m area, set **Top speed** to Medium, and keep the phone away from large metal.
- [ ] Open **Diagnostics** once and note the reply latency, for comparison with an older build.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect. In Diagnostics, look for a `drive-tuning` event. | None: Set rotation rate was accepted. If there is one, note its error. | [ ] |
| 2 | From rest, drag a third of the way to the edge and hold for 2 s. Repeat at half and at 80%. | It sets off at once, with a short push in the first moment, then holds a steady speed. Half a drag is clearly faster than a third, and 80% is already full speed. No late surge. | [ ] |
| 3 | From rest, a small drag (just past the dead zone) on Slow. | It starts rolling instead of sitting still. Note if the start feels like a jolt. | [ ] |
| 4 | While driving straight on Med, swing the finger 90° and then 180° in one drag. | BB-8 turns toward the new direction quickly. Note any wobble, fall, or loss of balance on the 180°. | [ ] |
| 4b | Tap **Aim** and drag slowly around the dial, then quickly. | BB-8 turns in place with the finger without overshooting or twitching past where the finger stops. | [ ] |
| 4c | Start **Patrol** for 30 s, then Stop. | Turns look controlled; no wobble or fall. | [ ] |
| 5 | Aim BB-8 (**Aim**, turn it until the blue light points at you, **Set forward**). Push up. Then turn your body 90° and push up again. | It goes away from where you stood at Aim both times: with **Follow my phone** off (the default, as in Sphero's apps), up is fixed in the room. | [ ] |
| 5b | Face the way you aimed, open **Menu**, turn **Follow my phone** on, close the Menu, push up. | It goes away from you. | [ ] |
| 6 | Turn your whole body 90° to the right, holding the phone in front of you as you drive. Wait 1 s, then push up. Repeat facing the opposite way from step 5. | Each time it goes away from you, the way you now face, without aiming again. The dial's frame turns as you turn. | [ ] |
| 7 | Hold a drag and turn your body while dragging. | BB-8 keeps the direction it had when the drag started; the next drag uses your new facing. | [ ] |
| 8 | Hold the phone close to upright (screen facing you, like a photo) and repeat step 6. | Note whether up still matches where you face, or wanders. | [ ] |
| 9 | Drive for 3 minutes, facing one way, then push up. | Still away from you. Note how far off it is, if at all. **Re-aim** fixes it. | [ ] |
| 10 | Open **Menu**, turn **Follow my phone** off, close the Menu, turn 90° and push up. | Up stays where it pointed when you turned the option off (the default, fixed behaviour). | [ ] |

## Record

- Step 2: did it start promptly? Any surge or jolt?
- Steps 4, 4b, 4c: wobble, fall, or overshoot on sharp turns, in Aim, or in Patrol? (If yes, lower `DRIVE_ROTATION_RATE`.)
- Step 6: which way did it go each time?
- Which feels more natural, fixed (step 5) or following (step 6)?
- Step 8: upright phone, steady or wandering?
- Step 9: drift after 3 minutes (degrees, roughly):
- Diagnostics reply latency, old build / this build:
- Phone / Android / BB-8:
- Result: PASS / PASS WITH NOTES / FAIL
