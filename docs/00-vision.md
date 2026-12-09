# 00 — Vision

## The problem

The official Sphero BB-8 app can no longer be installed on current phones, so the robot has become unusable. The hardware works; what is missing is software that can communicate with it over Bluetooth.

## The goal

A custom Android app that:

1. **Controls the BB-8 manually:** connection, joystick, LED color, back light, and "forward" calibration.
2. **Gives it autonomy:** it explores a room on its own, builds a **map from collisions**, knows where it is within that map, and **avoids** known obstacles.
3. **Shows the map live** on the phone as it is built, and lets the user **tap a point** to send the robot there.
4. **Gives it a personality:** **synthesized** droid sounds (not recordings), colors, and gestures that reflect its actual state (confused, happy, bumped). Choreographed dances may come later.

This is also a **learning project**: the protocol, SLAM, and exploration layers are deliberately implemented by hand. Only the "boring" layers are reused: Bluetooth access, drawing, and low-level audio.

## Principles

- **Lightweight.** App runtime runs on an ordinary Android phone without a GPU or heavy training. Phase 9 training is offline on Linux and must run on CPU; an accelerator is optional. The developer has limited computing resources.
- **Algorithms before ML.** Mapping starts with classical probabilistic robotics (occupancy maps, particle filters). The optional Phase 9 ML work is isolated: train offline on Linux, run deterministic pure-TypeScript inference on the phone, and enable a model only if it beats its classical alternative on measured simulator and real-session metrics.
- **Testable without hardware.** Logic is pure and can be tested on Linux with a simulator and recorded sessions.
- **Few tests, all critical.** No huge suites that slow down development (doc 12).
- **Honest about limitations.** The BB-8 only "senses" through contact, and its position drifts. The design accounts for that instead of hiding it.
- **Agent-friendly.** The repository is designed for coding agents to work autonomously: documentation is the source of truth, with skills, templates, and explicit completion criteria.
- **ML stays lightweight and optional.** CPU-only offline training is required; inference in the app has no Python, PyTorch, TFLite, ONNX Runtime, or native ML dependency.

## Scope

### Yes

- Android (one physical phone belonging to the developer).
- One robot: Sphero BB-8 (the original model with a magnetic head).
- 2D maps of one room at a time, about 5 × 5 m as a reference.
- Persistent maps per room.
- Session recording and replay.

### No (for now)

- **iOS.** From Linux, iOS cannot be built without cloud services and an Apple Developer account. The architecture does not prevent it, but it is not a goal.
- **Camera, ARCore, or computer vision.** A prior scan with ARCore (Depth API) was considered and rejected due to compute and complexity (see ADR-006).
- **Real 3D maps.** The robot only detects contact at its own height. The map is 2D; the UI may draw it with some depth, but the data has no height.
- **Multiple robots at once.**
- **Other Sphero models** (BB-9E, R2-D2, BOLT, Mini, RVR). They use a different protocol version.
- **Publishing on the Play Store.** This is a personal app.

## Features, by priority

| Priority | Feature | Phase |
|---|---|---|
| P0 | Verify battery and robot condition | 0 |
| P0 | Scan, connect, wake, disconnect cleanly | 1A |
| P0 | Joystick and main LED | 1A |
| P0 | Back light and heading calibration ("aim") | 1B |
| P0 | Stream position (locator), speed, and collisions | 2 |
| P0 | Session recording | 2 |
| P1 | Patrol (like the original app; also collects sessions) | 2 |
| P1 | Simulator, replay, and HTML viewer on Linux | 3 |
| P1 | Simple occupancy map (baseline) | 3 |
| P1 | Live map on the phone with Skia, "I'm at home" button | 4 |
| P1 | SLAM with particle filter (with exit criterion) | 5 |
| P1 | Autonomous exploration, obstacle wall following, A* | 6 |
| P1 | "Go where I tap" | 6 |
| P2 | Persistent maps per room | 7 |
| P2 | Synthesized sounds, mood, colors, and basic gestures | 8 |
| P3 | Choreographed dances | later |
| P3 | Synthetic map completion and high-level Active SLAM exploration (gated ML) | 9 |

## How we will know it works

- The robot explores a room of about 3 × 3 m without help and produces a map where a person can recognize the walls and large furniture.
- When a known point on the map is tapped, the robot gets within ~30 cm while avoiding obstacles already mapped.
- Critical areas (protocol bytes, safety, SLAM and planner invariants) have tests, and the full suite runs on Linux in under 10 seconds.
- Any real session can be replayed on a PC and produces the same map (determinism with a fixed seed).
