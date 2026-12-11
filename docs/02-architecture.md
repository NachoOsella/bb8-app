# 02 — Architecture

## Overview

```
┌──────────────────────────────────────────────────────────────┐
│ ui/            Screens, hooks, Skia components               │
└───────────────▲───────────────────────────┬──────────────────┘
                │ snapshots (2–4 Hz)        │ intents (go to, explore, joystick)
┌───────────────┴───────────────────────────▼──────────────────┐
│ app/runtime    Orchestrator: fixed-rate loop, recording       │
└──────▲──────────────┬───────────────▲─────────────┬──────────┘
       │ events      │ commands      │ events     │ expression requests
┌──────┴──────┐ ┌─────▼─────────┐ ┌───┴─────────┐ ┌─▼──────────────┐
│ brain/      │ │ controller/   │ │ recorder/   │ │ expression/    │
│ SLAM, map,  │ │ robot API,    │ │ NDJSON      │ │ sounds, gestures│
│ ML, planner,│ │ queue, states │ │             │ │ mood           │
│ behaviors   │ └─────┬─────────┘ └─────────────┘ └────────────────┘
└─────────────┘       │ packets
                ┌─────▼─────────┐
                │ protocol/     │  pure encode/decode (Sphero v1 API)
                └─────┬─────────┘
                ┌─────▼─────────┐
                │ transport/    │  BleTransport (BLE library) | FakeTransport | SimTransport
                └───────────────┘
```

## Folders (planned, inside `app/src/`)

```
src/
├── shared/          # types, Result, errors, math utilities (angles, seeded RNG)
├── transport/
│   ├── BleTransport.ts         # interface
│   ├── NativeBleTransport.ts   # implementation using the chosen library (ADR-005)
│   └── testing/                # tests and tools only; never imported by production
│       ├── FakeTransport.ts    # replies OK with the same SEQ; injects scripted async messages
│       └── SimTransport.ts     # connected to the simulator (src/sim/)
├── sim/                        # room and robot simulator (doc 11 §3)
├── protocol/
│   ├── constants.ts            # UUIDs, DID/CID, masks (source in comment)
│   ├── packet.ts               # buildCommand, checksum
│   ├── collector.ts            # reassemble notifications → packets
│   ├── commands.ts             # typed command builders
│   ├── responses.ts            # parse simple responses
│   ├── async.ts                # parse asynchronous messages (streaming, collisions, sleep)
│   └── streaming.ts            # masks ↔ field list ↔ decoding
├── controller/
│   ├── Bb8Controller.ts        # high-level API
│   ├── CommandQueue.ts         # serialization, SEQ, timeouts, response handling
│   └── connectionMachine.ts    # connection state machine
├── brain/
│   ├── types.ts                # Pose, Odometry, BumpEvent, BrainInput, BrainOutput
│   ├── map/                    # confirmed OccupancyGrid, log-odds, chunks
│   │   └── predicted/          # separate predicted occupancy layer; never mutates confirmed map
│   ├── slam/                   # ParticleFilter, motion model, observation models
│   ├── ml/                     # deterministic TypeScript inference; imports shared/ only
│   ├── planning/               # frontiers, A*, inflation, path following
│   ├── behaviors/              # Manual, Patrol, Explore, RlExplore, WallFollow, GoTo, ReturnHome, Relocalize
│   └── Brain.ts                # step(input, dt) → output; pure and deterministic
├── expression/
│   ├── mood.ts                 # mood variable from brain events
│   ├── synth/                  # sound recipes (Web Audio API)
│   ├── timeline.ts             # animations: timed steps (roll, LED, sound)
│   └── Expression.ts           # chooses sounds/gestures for events
├── recorder/
│   ├── schema.ts               # NDJSON format types (versioned)
│   └── Recorder.ts             # append with expo-file-system FileHandle (new API, doc 11)
├── runtime/
│   ├── adapters.ts             # conversions to brain's internal frame (cm→m, heading→θ, yaw→θ)
│   └── Runtime.ts              # joins everything: fixed loop, event queue, snapshots
└── ui/
    ├── screens/                # Connect, Drive, Map, Sessions, Settings, Debug
    ├── components/             # Joystick, MapCanvas (Skia), Legend…
    └── hooks/                  # useRuntime, useSnapshot, useConnection
```

Offline tools live outside the app and are never included in the Android build:

```
tools/ml/
├── map-completion/       # synthetic dataset pipeline, PyTorch training and export
└── rl/                   # Bun simulator workers and offline PPO training pipeline
```

Bun workers run the TypeScript simulator/SLAM and the same `brain/ml` inference used by the app in complete episodes; Python/PyTorch is used only to train and export models. Dataset generation and evaluation use TypeScript/Bun. See doc 18.

## Dependency rules

| Layer | May import | Must not import |
|---|---|---|
| `shared` | nothing from the project | everything else |
| `protocol` | `shared` | React, BLE libraries, `controller`, `brain` |
| `transport` | `shared`, BLE library | `protocol` (only moves bytes), `brain` |
| `transport/testing` | `shared`, `protocol`, `sim`, `BleTransport` interface | imported by no production code |
| `sim` | `shared`, `protocol` (to construct real packets) | `controller`, `brain`, `ui` |
| `controller` | `shared`, `protocol`, `BleTransport` interface | `brain`, `ui`, concrete transport implementations |
| `brain` core | `shared` and its internal pure modules (`brain/ml`, `brain/map/predicted`) | protocol, transport, controller, React, timers, file I/O |
| `brain/ml` | `shared` only | every other app layer, React, native modules, Python, PyTorch, file I/O |
| `brain/map/predicted` | `shared`; receives prediction arrays as parameters | confirmed SLAM map mutation, platform APIs, model loading |
| `tools/ml` (offline, outside `app/`) | Python/PyTorch training/export; Bun workers may call TypeScript `sim`, `brain/slam`, `brain/ml`, and `shared` | app runtime, transport, controller, Android/native packaging |
| `expression` | `shared`, injected audio API | `brain` (receives events, does not import it), `controller` (emits requests) |
| `recorder` | `shared`; takes an injected writer interface | `brain`, `ui`, native file modules |
| `runtime` | everything except `ui`, `sim`, and `transport/testing` | `ui` |
| `ui` | `runtime`, `shared`, UI libraries | `protocol`, `transport`, direct `brain` imports |

`app/eslint.config.mjs` checks static imports and re-exports with ESLint's `no-restricted-imports`. Use normalized relative imports in app code. Controller tests ending in `.test.ts` may import `transport/testing`; production code may not.

## Purity and determinism

`protocol/`, `brain/`, `sim/`, and `expression/mood.ts` are **pure functions or classes without I/O**:

- They do not read the clock: receive `nowMs` or `dt` as an argument.
- They do not use `Math.random()`: receive a seeded generator (`shared/rng.ts`, such as xorshift or mulberry32).
- They do not use `console.log` for logic: emit diagnostic events that runtime can record.
- `brain/ml` uses fixed-order operations and preallocated workspaces; inference is deterministic and makes no per-inference allocations. It imports only `shared/`.

This lets a recorded session + seed reproduce exactly the same result on Linux.

## Real-time data flow

1. **Transport → controller:** BLE notifications (fragments sized according to the negotiated MTU) go to `Collector`, which reassembles complete packets.
2. **Controller:** responses resolve the pending command promise (by `SEQ`); asynchronous messages become typed events: `SensorSample`, `Collision`, `WillSleep`, `PowerState`.
3. **Runtime:** queues the events with their arrival timestamps and records them.
4. **Fixed-rate loop (10 Hz):** runtime builds a `BrainInput` from events since the last tick and calls `brain.step(input)`.
5. **Brain → output:** `BrainOutput` contains the desired movement command (`roll` or `stop`), semantic events (`NewObstacle`, `Relocalized`, `Lost`, `GoalReached`…), and UI state. When a validated model is enabled, `brain/ml` can also produce a separate predicted-map layer or a high-level `RlExplore` intent; it never emits motor commands.
6. **Runtime:** sends the command to the controller (which respects its own queue and maximum rate), passes semantic events to `expression/`, and publishes confirmed and predicted map snapshots every 250–500 ms.

## Control loop and frequencies (initial values, to measure)

| Element | Frequency | Reason |
|---|---|---|
| Robot streaming (locator + speed + accelerometer) | ~10–20 Hz | Locator document recommendation: N between 20 and 50 out of ~400 Hz |
| Brain loop | 10 Hz | Enough for low-speed mapping |
| `roll` commands | ≤ 10 Hz when changed; **keepalive every 500 ms** if unchanged and `speed > 0` | Avoid BLE saturation without letting the robot stop on its own (doc 04 §4.2, doc 06) |
| Minimum interval between writes | 60 ms | `spherov2` uses `cmd_safe_interval = 0.06` s for BB-8 |
| UI snapshot | 2–4 Hz | Cheap rendering, no JS blocking |

## Global app states

```
Disconnected → Scanning → Connecting → Handshake → Awake(Ready)
                                                    ├─ Manual
                                                    ├─ Mapping (Explore/WallFollow)
                                                    ├─ Navigating (GoTo/ReturnHome)
                                                    └─ Animating (Dance/gesture)
any state ─(disconnect / will-sleep / error)→ Disconnected (with reason)
```

Valid transitions live in `controller/connectionMachine.ts` (connection) and `brain/behaviors` (mode). `Animating` mode pauses map updates from collisions (see doc 10).

## Loop watchdog (known limitation)

Runtime sends `stop` if the brain produces no output in 500 ms or throws an exception. **But in single-threaded JavaScript, an infinite loop inside `brain.step()` also blocks the watchdog.** The actual safety net is the **firmware motion timeout** (doc 04 D6): if available, configure it to ~1.5 s; because the app resends `roll` every 500 ms (keepalive), if the app hangs, those resends stop and the robot stops by itself. If D6 confirms that the BB-8 does not have this timeout, a hang leaves the robot rolling until it hits something; this is accepted because autonomous speeds are low. If the brain moves to worklets (ADR-013), the watchdog on the main thread becomes effective.

## Persistence

| Data | Location | Format |
|---|---|---|
| Recorded sessions | `Paths.document/recordings/` | Versioned NDJSON (doc 11) |
| Maps per room | `Paths.document/maps/<roomId>/` | `meta.json` + `grid.bin` (`Int8` log-odds, ADR-026), written by `runtime/roomStorage.ts` |
| Preferences | Key-value storage | JSON |

Use the object-oriented `expo-file-system` API (`Paths`, `File`, `Directory`, `FileHandle`), current since Expo SDK 54; the old functional API (`documentDirectory`, `writeAsStringAsync`) exists only in `expo-file-system/legacy` and is not used. On Android, `Paths.document` is the app's private storage: sessions are retrieved with **Share** or `adb exec-out run-as` (doc 11 §1).

## Planned extensibility

- **New observation source** (for example, a future camera): add another event type to `BrainInput` and another observation model in `slam/`. The rest stays unchanged.
- **Another BLE library:** add a new `BleTransport` implementation.
- **Another Sphero robot (API v2):** add another protocol module and controller; `brain/` stays unchanged because it only sees odometry and collisions.
