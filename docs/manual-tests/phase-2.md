# Manual test: Diagnostics, sensors, recording, and Patrol

- Phase: [2](../13-roadmap.md#phase-2--sensors-recording-patrol-and-measurements-sim--phone)
- App build / phone / Android / BB-8:
- Estimated time: 10 minutes

## Before starting

- [ ] Install the Android development build with the Diagnostics, Sessions, and Patrol controls wired. Rebuild the native app if the installed build predates the file-system and sharing modules.
- [ ] Charge the robot, take it off the base, close other BLE apps, and clear a flat area. Keep the app's Stop control in reach. Use one stable obstacle for a low-speed contact.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect, open Diagnostics, and change the main LED color. | The command and raw incoming bytes appear. A round-trip time is shown after an acknowledged command. At rest the streaming frames may arrive as a 20-byte notification and a 2-byte tail. Error count does not rise during normal streaming. | [ ] |
| 2 | Start a labeled recording. Drive briefly, then make one low-speed contact with the obstacle. Add a mark and stop recording. | A fresh sample appears while driving. The collision counter increases. Sessions lists a completed file with the label. | [ ] |
| 3 | Share the session and inspect it on the PC. | The file is NDJSON, begins with a version-1 header, contains raw RX/TX, sample, collision, and mark lines, and ends with a user footer. The timestamps do not decrease. | [ ] |
| 4 | Start a second recording and Patrol. Let the robot touch the obstacle once, then press Stop. Repeat Patrol and take over with the joystick. | Patrol reverses, turns, then resumes. Stop cancels Patrol, and joystick takeover stops the old behavior before driving manually. | [ ] |
| 5 | While recording, tap Disconnect and reopen Sessions. | The robot stops and disconnects. The file ends with a disconnect footer and can be shared or deleted. | [ ] |

## Record

- Sample rate (count sample lines over 10 s):
- Collision magnitude and sign for the controlled contact:
- Typical round-trip time (ms):
- GATT errors or unexpected disconnects:
- Exported session filenames:
- Result: PASS / PASS WITH NOTES / FAIL

If movement does not stop, secure the robot and do not repeat Patrol. Save the recording and relevant Android logs for the failed step.
