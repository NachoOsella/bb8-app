# Working on BB-8 Survey

The only active app is `rewrite-android/`. Read its [README](rewrite-android/README.md)
and [architecture notes](rewrite-android/docs/architecture.md) first.

- `rewrite-android/app/` has the Android UI, BLE transport and robot session.
- `rewrite-android/core/` is plain Kotlin/JVM. Keep mapping, planning and the
  simulator testable without Android or the physical robot.
- `rewrite-android/docs/` has the current guides, including the
  [physical test procedure](rewrite-android/docs/manual-validation.md).

Run the project's Gradle wrapper with JDK 17 or 21 and Android SDK 35:

```sh
cd rewrite-android
./gradlew :core:test :app:testDebugUnitTest :app:assembleDebug
```

Keep STOP and motion limits independent of route planning. Connecting or
reconnecting must never start motion. Do not substitute an estimated location,
a BLE write, an emulator run or a simulator run for a physical pass. Keep
hypotheses distinct from measured floor. Treat release signing and changes to
the app ID or on-device map storage as separate decisions.

Root `docs/` and `.agent/` describe the retired React Native/Expo project.
Use them for protocol history and prior experiments, not current build commands.
The old app, tools and ML artifacts are in
[commit `854f4a2`](https://github.com/NachoOsella/bb8-app/tree/854f4a2a3c1092cb25ec5112fcf929b36154f67c).
There is no Bun setup, Expo prebuild, or trained model in the active app.
