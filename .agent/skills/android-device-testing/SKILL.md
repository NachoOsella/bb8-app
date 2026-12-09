---
name: android-device-testing
description: Prepare builds for an Android phone from Linux (Expo development build, adb, udev rules, logcat, exporting sessions) and write manual test instructions for a person to test with the BB-8, since the agent has no hardware access. Use for any task marked as requiring hardware or when something needs validation on the phone.
metadata:
  project: bb8-app
  docs: docs/12-development-testing.md, docs/14-agent-workflow.md §4
---

# Phone testing

Environment details are in [`docs/12-development-testing.md`](../../../docs/12-development-testing.md).

## What the agent can and cannot do

- **Can:** prepare everything for a build, write the manual test, analyze a session recorded by the person.
- **Cannot:** run the app on the phone or see the robot. **Never** claim something works on hardware without a report from the person and a recorded session.

## Before requesting a manual test

- [ ] Verification levels 1–5 have been completed (doc 14 §2.5).
- [ ] If native code changed (library, permissions, `app.json`), explain that `bunx expo prebuild --platform android` and a rebuild are needed. If the PC cannot handle it (NDK/C++), mention the Gradle or EAS Build limits (doc 12).
- [ ] Session recording is enabled in that build.

## Writing the manual test

Use `.agent/templates/manual-test.md`. Good practices:

- Short, observable steps ("the LED turns red in < 1 s"), not vague ones ("check that it works").
- State **what to measure** and with what (measuring tape, stopwatch).
- Ask for **marks** in the app at key moments.
- Include what to do if it fails (record, mark, export anyway).
- Keep it completable in ≤ 15 minutes; otherwise split it up.

## Useful commands (for the person or for documentation)

```bash
adb devices                                  # the phone should appear as "device"
bunx expo run:android                         # build, install, and open
adb reverse tcp:8081 tcp:8081                # Metro over USB
adb logcat | grep -i -E "ble|bluetooth|ReactNativeJS"
adb exec-out run-as <package> tar -cf - files/recordings | tar -xf - -C ./   # sessions (debuggable build; doc 11 §1, Q14)
```

If `adb devices` shows `no permissions`: add a udev rule using the `idVendor` from `lsusb` (doc 12). Direct `adb pull` does not work for sessions: they are in the app's private storage.

## After receiving the result

1. Save the session in `recordings/` with a descriptive name.
2. Analyze it with the `session-replay-sim` skill.
3. Close or reopen the task; update docs (measurements in doc 03, resolved questions in doc 15).
