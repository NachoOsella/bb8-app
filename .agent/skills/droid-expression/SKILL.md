---
name: droid-expression
description: Create or adjust the robot's personality (continuous mood, synthesized droid sound recipes using Web Audio API / react-native-audio-api, colors, head gestures driven by the internal carriage, timeline animations, collision suppression during animations). Use when working on app/src/expression/.
metadata:
  project: bb8-app
  docs: docs/10-expression-sounds-gestures.md
---

# Expression

Design is in [`docs/10-expression-sounds-gestures.md`](../../../docs/10-expression-sounds-gestures.md).

## Rules

1. **No Star Wars/Lucasfilm samples or assets.** All sounds are synthesized from scratch.
2. **Composing is not playback:** a recipe is `(params, rng) → Score` (pure and testable); the player converts the `Score` into Web Audio nodes.
3. Mood is derived from real brain events; `confusion` comes from SLAM `spread`.
4. Every animation ends with `stop`, including when canceled.
5. Collisions during an animation are marked `duringAnimation` and SLAM does not use them.

## Creating a sound recipe

1. Choose characteristics: melodic direction, duration (≤ 800 ms for events), timbre (sine, triangle, square, FM).
2. Write the recipe in `expression/synth/recipes/<name>.ts`, returning a `Score`.
3. Modulate it with mood: `arousal` → tempo and volume; `valence` → rising or falling; `confusion` → irregularity.
4. No tests (critical-test policy, doc 12). Keep frequencies between 200–4000 Hz and constrain duration by design.
5. Listen on the phone's Expression screen (Phase 8; the library is not installed until then, ADR-017). For quick iteration, the same recipe can be tried in a standalone HTML file using Web Audio on a PC.

## Creating a gesture

Long dances are deferred (doc 10); the `Animation` format already supports them.

1. Describe it as an `Animation` (steps with `at`, doc 10).
2. Estimate `maxDisplacementCm` honestly.
3. Test with the simulator (the simulated robot executes `roll`) and check the actual displacement.
4. Run a manual test on the phone: is the gesture visible, and does BLE latency spoil it? Record the result in the journal.

## Magnetic-head gesture techniques

- **Turn the head:** `roll` with speed 0 and a new heading (rotates the internal carriage).
- **Nod:** very short forward and backward movements (low speed, ~100–150 ms each).
- **Shake no:** alternating rotations of ±15–25°.
- **Tremble:** rapid rotations of ±5°.

Everything depends on actual latency (Q8 in doc 15): measure before tuning.
