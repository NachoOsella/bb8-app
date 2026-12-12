# Manual test: Diagnostics, sensors, recording, and Patrol

- Phase: [2](../13-roadmap.md#phase-2--sensors-recording-patrol-and-measurements-sim--phone)
- App build / phone / Android / BB-8:
- Estimated time: 10 minutes

## Before starting

- [ ] Install the Android development build. Rebuild the native app if the installed build predates the file-system, sharing, and keep-awake modules.
- [ ] Charge the robot, take it off the base, close other BLE apps, and clear a flat area. Keep the app's Stop control in reach. Use one stable obstacle for a low-speed contact.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect, open Diagnostics, and change the main LED color. | The command and raw incoming bytes appear. A round-trip time is shown after an acknowledged command. At rest the streaming frames may arrive as a 20-byte notification and a 2-byte tail. Error count does not rise during normal streaming. | [ ] |
| 2 | Tap **Record**. Open Diagnostics and drive briefly with it open, then make one low-speed contact with the obstacle. Close Diagnostics and, with a thumb still on the joystick, tap the **Bump** mark once. Tap **Stop recording** and open Menu → Stats → Sessions. | The sensor readings change while driving and Bumps increases. The mark shows "Bump marked" without stopping the robot. Sessions lists the file with a duration and event count. The shared file (step 3) has exactly one `mark` line. | [ ] |
| 3 | Share the session and inspect it on the PC. | The file is NDJSON, begins with a version-1 header, contains raw RX/TX, sample, collision, and mark lines, and ends with a user footer. The timestamps do not decrease. | [ ] |
| 4 | Start a second recording and Patrol (Map → **Patrol**). Let the robot touch the obstacle once, then press Stop. Repeat Patrol, open Diagnostics and close it with Android's Back, then take over with the joystick. Leave the phone untouched for longer than its screen timeout during one Patrol. | Patrol reverses, turns, then resumes. Opening and closing Diagnostics does not interrupt it. STOP (or the task card's **Stop patrol**) cancels Patrol, and joystick takeover stops the old behavior before driving manually. The screen does not turn off. | [ ] |
| 5 | While recording, Menu → **Disconnect BB-8** → **Disconnect**, turn BB-8 off, and open Menu → Stats → Sessions from the Connect screen. Open the file, share it, then delete it: tap **Delete…** and **Keep** first, then **Delete…** and **Delete**. | The robot stops and disconnects. The file ends with a disconnect footer. Keep leaves it in the list; Delete removes it. | [ ] |
| 6 | **Collision thresholds (50/70).** While recording on Slow, drive 60 s on a clear floor with turns and stops, touching nothing. Then touch a wall gently 5 times and firmly 5 times, tapping **Bump** each time. | Bumps stays at 0 on the clear floor. Note how many of the 5 gentle and 5 firm touches count. | [ ] |

## Record

- False bumps on a clear floor / gentle touches detected / firm touches detected:
- Sample rate (count sample lines over 10 s):
- Collision magnitude and sign for the controlled contact:
- Typical round-trip time (ms):
- GATT errors or unexpected disconnects:
- Exported session filenames:
- Result: PASS / PASS WITH NOTES / FAIL

If movement does not stop, secure the robot and do not repeat Patrol. Save the recording and relevant Android logs for the failed step.
