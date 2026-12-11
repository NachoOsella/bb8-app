# 12 — Development and testing

Development happens on **Linux**; use the robot and phone as little as possible and only for specific tests.

## Test policy: critical tests only

**Explicit developer preference:** few tests, all important. We do not want hundreds of tests that slow down development or must be maintained for every minor change.

### What deserves a test

Write a test **only** if it meets at least one of these conditions:

1. **An error would be silent and expensive to find with the robot.** Example: protocol bytes, checksum, packet reassembly, streaming and collision decoding. One wrong byte makes the robot ignore a command without warning.
2. **Physical safety.** Example: `stop` priority, joystick and autonomy dead-man.
3. **A central algorithm invariant.** Example: deterministic SLAM with a seed, copy-on-write that does not corrupt other particles' maps, resampling that respects weights, A* that does not cross inflated obstacles.
4. **A real bug that has already happened** (regression test, one per bug).

### What does not need tests

- UI components, styles, screens.
- Sound recipes, mood, colors, gestures (validate by listening and looking).
- Getters, types, thin library wrappers, configuration code.
- Variations of the same case: **one good representative case is better than ten similar ones.**

### Budget

- **Default suite (`bun run test` / `bun test`): under 10 seconds** total (ADR-020). If it exceeds that, trim it before adding anything.
- Expected order of magnitude for the whole project: **dozens of tests, not hundreds.**
- Heavy checks **do not run by default**:
  - `bun run check:sim` → simulator scenarios with multiple seeds (manual; before closing a phase or after touching SLAM/planner).
  - `bun run check:replay` → replay regression sessions with snapshots (manual or in CI).
- Uses `bun:test` natively with TypeScript (no Jest/Babel overhead).

### Initial list of critical tests (reference)

| Area | Tests | Why |
|---|---|---|
| `protocol/packet` | The 3–4 byte examples from doc 04 §3.5 in one table-driven test | Silent error |
| `protocol/collector` | A packet split across two notifications + two packets in one notification + leading garbage + **corrupt `dlen`** (recovers and continues) | Silent error |
| `protocol/async` | One collision and one streaming packet (with negative values) | Silent error |
| `shared/angles` + `runtime/adapters` | Heading ↔ θ conversion and `norm360` with negative values and crossings of 0°/360° | Silent error (invalid headings or rotated map) |
| `controller/CommandQueue` | `stop` jumps the queue; timeout does not block | Safety / blocking |
| `controller` | Joystick dead-man and keepalive | Safety |
| `brain/map` | Copy-on-write does not affect another particle | Invariant |
| `brain/slam` | Determinism; resampling with known weights; **no bias in empty space** (doc 07 §13) | Invariant |
| `brain/planning` | A* does not cross inflated obstacles; no route → `failed` | Invariant / safety |
| `brain/behaviors` | Real floor driving does not look like a lift; a fall or an overturned robot does | Safety / real bug |
| `runtime` | No brain output in 500 ms → `stop` | Safety |
| `brain` + `expression` | Collisions during an animation do not reach SLAM; canceling an animation ends with `stop` | Invariant / safety |
| `brain/ml` (Phase 9) | **One** test, `app/src/brain/ml/forward.test.ts`, with one case per bundled model (9A map completer, 9B policy): the TypeScript forward pass matches the PyTorch reference vectors in `tools/ml/artifacts/<modelId>/reference.json` within `|a − b| ≤ 1e-4 · max(1, |b|)`, repeats bit-identically, and a weights file with one flipped bit is refused | Silent cross-runtime numeric mismatch / determinism / corrupt weights |

Approximately **18 tests through Phase 8**, plus this **single** critical ML test in Phase 9 (about 19 total; `bun test` reports its two model cases separately). No per-operator or training-loop test suite is added to `bun test`. Model-quality gates are evaluated separately with the opt-in tools in `tools/ml/` (`map-completion/evaluate.ts`, `rl/evaluate.ts`) and real sessions (doc 18). The test reads the artifacts in `tools/ml/artifacts/`; `bun run check:ml-bundle` checks that the app bundles those same bytes. Keep the full default suite under 10 seconds.

If a phase seems to need many more, check whether the tests cover details rather than behavior.

## Verification levels

```
            ┌───────────────────────┐
            │ Manual test on phone  │  a few, with a step list (template)
            │ + BB-8               │
            ├───────────────────────┤
            │ Replay real sessions  │  opt-in: bun run check:replay
            │ (snapshots)           │
            ├───────────────────────┤
            │ Simulator: scenarios  │  opt-in: bun run check:sim
            ├───────────────────────┤
            │ Critical tests (Bun)  │  bun test, < 10 s
            └───────────────────────┘
```

**Rule:** first reproduce a bug found on the robot with a recorded session or in the simulator; if it is worth guarding against (see criteria), add **one** regression test.

## Linux environment

- Current Bun (`bun` 1.4+, ADR-020).
- Android SDK: platform-tools (`adb`), build-tools, one platform, **NDK and CMake** (React Native and several libraries compile C++), and a JDK compatible with the Expo/RN version. Android Studio is optional; command-line tools (`sdkmanager`) are enough.
- Expo CLI via `bunx --bun expo` to run it with Bun rather than the executable's default runtime.
- No emulator required: **emulators do not have a BLE radio**.

### Low-resource PC

- The first native build may take a long time and run out of memory. In `android/gradle.properties`: limit `org.gradle.jvmargs` (for example, `-Xmx2g`), set `org.gradle.workers.max=2`, and build only for the phone's architecture (`reactNativeArchitectures=arm64-v8a`).
- Heavy native dependencies (Skia, audio) are added only when needed (ADR-017): Phases 0–3 use only the BLE library.
- **Fallback:** if local compilation fails, EAS Build (Expo cloud) can generate the development APK; install it with `adb install` and use local Metro.

Phase 0.2 uses Bun 1.4, Expo SDK 58, React Native 0.88, and `react-native-ble-manager` 13. See `app/bun.lock` for exact installed versions. Skia (Phase 4) and `react-native-audio-api` (Phase 8) are not installed.

## Expo project with development build

BLE modules are native, so **Expo Go is not suitable**. Run these commands in `app/`:

1. Run `bun install --frozen-lockfile`. The first BLE candidate and its config plugins are already in `app.json` (permissions in doc 05).
2. Run `bunx --bun expo prebuild --platform android` to generate `android/`. Do not edit generated files unless necessary and documented.
3. Run `bunx --bun expo run:android` with the phone connected to build, install, and open the app connected to Metro.
4. For JS-only changes, use hot reload; for native changes (new library, permissions), rebuild.

Retrieve sessions from the phone with Share or `adb exec-out run-as` (doc 11 §1); direct `adb pull` does not work with the app's private storage.

## Android phone over USB

1. On the phone: Developer options → **USB debugging**.
2. Connect and accept the RSA fingerprint prompt.
3. `adb devices` should list it as `device`. If it shows `no permissions`, add a **udev rule** for the manufacturer (file in `/etc/udev/rules.d/51-android.rules` with the `idVendor` shown by `lsusb`), reload rules, and reconnect. Alternative: the distribution's `android-sdk-platform-tools-common` package, which usually includes rules.
4. Optional: `adb reverse tcp:8081 tcp:8081` to make Metro work over USB without shared Wi-Fi.
5. Native logs: `adb logcat | grep -i -E "ble|bluetooth|ReactNativeJS"`.

## Testing without a phone

| What | How |
|---|---|
| Critical tests (protocol, safety, invariants) | `bun test` (`bun:test`, < 10 s) |
| Complete behaviors | `bun run check:sim` or the simulator CLI (doc 11) |
| Regression with real data | `bun run check:replay` |
| View maps, trajectories, and particles | HTML viewer in `tools/viewer/` (doc 11 §4) |

The app **does not** run in a browser (ADR-015): screens are tested on the phone.

A PC CLI for communicating with the BB-8 over Bluetooth was rejected: `@abandonware/noble` (the Node option for BlueZ) has had almost no recent releases, and the phone's development build with the Diagnostics screen serves that purpose (see "Ideas for later" in doc 13).

## Code conventions

- TypeScript `strict`. No `any` in `protocol/` and `brain/`.
- Use `Result<T, E>` for expected errors; exceptions only for bugs.
- Pure functions with explicit parameters (`nowMs`, `rng`).
- Protocol constants in hex with source comment: `export const CID_ROLL = 0x30; // doc 04 §4.2 [S1]`.
- File names in `camelCase.ts` for modules and `PascalCase.tsx` for components.
- Tests next to code (`foo.ts` + `foo.test.ts`), only for cases that meet the critical-test policy.
- Lint layer boundaries (doc 02).

## Continuous integration (when a remote repository exists)

On each push: `bun run typecheck`, `bun run lint`, `bun test`, and `bun run check:ml-bundle` (the generated `app/src/runtime/mlModels.generated.ts` matches `tools/ml/artifacts/`). Heavy checks (`check:sim`, `check:replay`) may run in CI because they do not slow down local development, but are never mandatory on the local machine. No step requires hardware.

## Manual test strategy

Every phase involving hardware has a **manual test checklist** (template in `.agent/templates/manual-test.md`) with numbered steps, expected results, and checkboxes. Report the result with the corresponding recorded session. An agent must not consider a hardware task complete without that report.
