# Manual test: Phase 1A drive

- Phase: [1A](../13-roadmap.md#phase-1a--drive-it-from-the-phone-sim--phone)
- App build / commit:
- Estimated time: 10 minutes

## Before starting

- [ ] Install the Android development build with the Connect and Drive screens. From `app/`, run `bunx --bun expo run:android`. Expo Go cannot run the BLE module.
- [ ] Charge the BB-8, take it off the base, and close other apps or tools connected to it.
- [ ] Clear a flat 2 m by 2 m area. Use a low speed and stay close enough to secure the robot if it does not stop.
- [ ] Note the phone model, Android version, and BB-8 name. Phase 1A does not record sessions. Use a stopwatch and, if possible, video for the release and background checks.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Turn off Bluetooth and start a scan. Turn it back on, grant the requested permissions, and scan again. | The first attempt shows Bluetooth is off. The next scan lists the `BB-` device. | [ ] |
| 2 | Connect to the BB-8 and wait until ready. Set the main LED to red. | While connecting, the orange disc shows each phase and tapping it cancels. When ready, Drive opens by itself with a battery reading, and the main LED turns red. | [ ] |
| 3 | At low speed, hold the joystick still for 3 seconds, then release it. Drive for 5 minutes, changing direction and releasing periodically. | A steady hold keeps the robot moving. Release starts braking without a visible delay. The link stays up and the robot does not stop unexpectedly. | [ ] |
| 4 | While holding the joystick with one finger, tap **STOP** with a second finger (keep the first finger down for 1 s). Then start moving again and put the app in the background. | STOP brakes immediately and cancels the active drag so the 175 ms heartbeat does not restart movement until you lift and touch again. STOP stays clear of Android system navigation buttons and Drive fits cleanly without accidental scrolling. With an error banner showing, STOP and the joystick have not moved. On backgrounding, the app attempts to stop and disconnect. | [ ] |
| 5 | Reconnect, leave the controls idle for 90 seconds, then slide along the color rail and lift on a new color. Tap **Disconnect** at the top of Drive and reconnect once more. | The LED color changes after the idle period and the robot accepts a fresh connection. | [ ] |

## Aim and drive feel

- [ ] At Slow, touch the top of the joystick well without dragging, then touch the left side. The robot moves at once, in the direction touched. Lifting the finger stops it.

- [ ] Set a visible main LED color. Tap the **Aim** key above the joystick. The robot stops, the main LED turns off, and the blue LED lights. Drag around the dial until the blue LED faces you. While dragging, tap **STOP** with a second finger: the robot stops turning and ignores that drag until you lift and touch again. Finish aiming, tap **Set forward**, then briefly push up at low speed. The robot moves away from you, and the previous main LED color returns.
- [ ] Open Aim again, rotate, then cancel. The blue LED turns off, the main LED color returns, and pushing up still moves in the previously calibrated direction.
- [ ] At the default speed of 130 on a clear floor, push the joystick halfway from center, then change direction. Note whether the robot starts moving without needing a full push, and whether a direction change is delayed.

## Record

- Time from tapping Connect to ready (s):
- Release and Stop observations:
- Any GATT write errors or unexpected disconnects during the five-minute drive, including `status=133` in `adb logcat`:
- Phone / Android / BB-8:
- Result: PASS / PASS WITH NOTES / FAIL

If a step fails, note its number, the app error, the robot's behavior, and the approximate time. If available, save relevant `adb logcat` output and the video. Do not repeat a failed movement step until the robot can be stopped safely.
