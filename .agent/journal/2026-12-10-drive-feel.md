# Session 2026-12-10: Drive feel and following the phone

## Task

The user found driving slow to start, then surging; wanted faster acceleration, less latency, more responsive turns, and steering that stays intuitive relative to the phone.

## Changes

- `protocol/`: `CID_SET_ROTATION_RATE` (`03`), `buildSetRotationRate()`, `DRIVE_ROTATION_RATE = 0xFF`, and a byte test. Doc 04 §4.2 gains the units and the [S8] warning.
- `controller/Bb8Controller.ts`: linear speed curve reaching max at 0.8 of the radius (was a 1.7 exponent over the full radius); a 300 ms start boost from rest (×1.6, at least +15, capped at max) that settles on the target by timer; Set rotation rate as a best-effort startup step with a `drive-tuning` diagnostic.
- `runtime/Runtime.ts`: `followPhone`, `setFollowPhone()`, `setPhoneHeading()`. After Aim the room frame turns by the phone's turn since Aim; turning following off or losing the sensor keeps the frame where it was.
- `ui/hooks/usePhoneHeading.ts` reads `expo-sensors` `DeviceMotion` (new dependency), mounted in Drive; **Follow my phone** toggle in Setup.
- ADR-025; docs 04, 06, 09; `docs/manual-tests/drive-feel.md`.
- Two critical tests: the start boost, and the phone-following frame. Each fails without its change.

## Latency

Nothing to remove in the app: the queue already spaces writes from write start (60 ms), coalesces `roll` without waiting for replies, and the transport asks for high connection priority. What is left is the BLE round trip and BB-8's own ramp. The start boost and the faster turn rate are what should make it feel quicker.

## Verification

- Typecheck (app and tools), lint, 27 tests, `check:sim` (results identical to before; only timing columns differ).

## Review

Independent subagent review (protocol/ changed): no blockers, packet bytes checked by hand. Applied: doc 04 notes that `FF` may mean the firmware maximum rather than 255 × 0.784°/s (not in our sources); `DRIVE_ROTATION_RATE` moved to the controller; the faster turn rate also affects Aim and Patrol, now in doc 06 and the manual test; `app.json` blocks the `ACTIVITY_RECOGNITION` permission that `expo-sensors` adds; leaving Steer from Me settles the room frame in the runtime instead of relying on the UI hook; the unused curve exponent is gone. Left as is: a quick re-touch while BB-8 still coasts boosts again, and the toggle shows On on a phone without the sensor.

## Default steering

The user asked to match Sphero's own joystick mode as the default. Sphero's material (Sphero Play help, Sphero Mini play cards, classroom guides) describes aiming once so the blue light points at you, then driving in that fixed frame and re-aiming when needed; no Sphero app was found that follows the phone. So **Follow my phone** is off by default and stays as an optional second mode.

## Not verified

- Everything on the robot and phone: the feel of the boost, whether `FF` turn rate wobbles BB-8, the sign of the phone heading, compass steadiness near BB-8 and with the phone upright.

## Notes

- Stacked on `feat/auto-reconnect`. Needs an APK rebuild for `expo-sensors`.
