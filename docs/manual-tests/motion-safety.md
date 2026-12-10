# Manual test: Motion safety (firmware motion timeout and stop on disconnect)

- Doc: [06 §Motion safety at startup](../06-controller.md#motion-safety-at-startup), [04 §4.2](../04-sphero-v1-protocol.md), Q16
- App build / phone / Android / BB-8:
- Estimated time: 10 minutes

## Before starting

- [ ] Install a build that includes the motion-safety startup (2026-12-10 or later).
- [ ] Charge the robot and clear a flat area of at least 3 m. Drive on **Slow** only. Keep a hand ready to catch the robot.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect and open Diagnostics. | No `motion-safety` diagnostic. The TX log shows Sphero commands `37`, `36`, then `34` with data `05 DC`; `35` appears only on the first connect after a reset. | [ ] |
| 2 | Hold the joystick forward on Slow, then remove the app from Android's recent apps while the robot rolls. | BB-8 stops by itself within about 1.5 s. Note the distance it rolls after the app dies. Android usually drops the BLE link too, so this step cannot tell stop on disconnect from the motion timeout. | [ ] |
| 3 | Reconnect. Drive forward, then turn off Bluetooth from Android's quick settings while the robot rolls. | BB-8 stops within about 1.5 s (stop on disconnect, or the motion timeout). | [ ] |
| 4 | Reconnect and drive normally for 30 s, holding a steady push for 10 s. | The robot never stops by itself while the joystick is held (the 500 ms keepalive keeps it moving). | [ ] |
| 5 | Turn BB-8 off and on, connect again, and repeat step 1. | `35` is not sent again if the persistent option survived the restart. | [ ] |

## Record

- Stop delay and distance after the app was killed (step 2):
- Stop delay after Bluetooth was turned off (step 3):
- Any unexpected stop during step 4:
- `motion-safety` diagnostics (step and error), if any:
- Result: PASS / PASS WITH NOTES / FAIL

If BB-8 keeps rolling in step 2 or 3, catch it, record the result, and do not repeat the step. Answer Q16 in doc 15 with what you saw.
