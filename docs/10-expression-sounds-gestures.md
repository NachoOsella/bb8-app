# 10 — Expression: sounds, colors, gestures, and dances

The `expression/` module gives the robot a personality **based on its actual state**. It listens to brain events (collisions, discoveries, confusion, reaching a goal) and chooses sounds, colors, and gestures. It does not import the brain or controller: it receives events and emits **requests** for runtime to execute.

## Facts about the BB-8

- **It has no speaker.** Sound comes from the phone, as in the original app.
- **The head is passive and magnetic**, but follows the internal carriage: rotating in place turns the head; short forward and backward movements make it bob. This is how "head gestures" work.
- **Lights:** RGB main LED and back light (single color, with brightness control).

## Mood

A continuous state variable, updated by events and decaying toward neutral:

```ts
type Mood = {
  valence: number;   // −1 (sad/annoyed) … +1 (happy)
  arousal: number;   // 0 (calm) … 1 (agitated)
  confusion: number; // 0 … 1, tied to SLAM uncertainty
};
```

| Event | Effect |
|---|---|
| `Collision` (strong) | arousal +0.4, valence −0.2 |
| `NewObstacle` | arousal +0.2, valence +0.1 (curiosity) |
| `KnownObstacleHit` | confusion −0.3 |
| `Lost` | confusion → high |
| `Relocalized` | confusion → low, valence +0.3 |
| `GoalReached` | valence +0.4 |
| `ExplorationDone` | valence +0.6, arousal +0.3 |
| Low battery | valence −0.3, arousal −0.3 |
| Every second | decay toward (0; 0.2; confusion according to `spread`) |

`confusion` is derived **directly** from SLAM `spread`: the robot sounds uncertain exactly when the algorithm is uncertain. Listening to the robot provides a way to debug without looking at the screen.

Pure functions in `expression/mood.ts` (no tests: validate by listening, under the doc 12 policy).

## Synthesized sounds

Library: `react-native-audio-api` (Software Mansion, 1.x as of December 2026), which implements the **Web Audio API** in React Native. It is installed only in **Phase 8** (ADR-017). Because the API is standard Web Audio, a recipe can also be auditioned by opening a standalone HTML file in a PC browser for quick iteration, but final validation is on the phone (Expression screen).

**No samples from the original app or films** (ADR-012).

### Ingredients

- Oscillators (`sine`, `triangle`, `square`) with fast **frequency sweeps** (`exponentialRampToValueAtTime`).
- **FM:** one oscillator modulates another's frequency → metallic droid-like timbres.
- Short gain **envelopes** (5 ms attack, 50–150 ms decay).
- **Trills:** sequences of 3–8 short notes with pitches randomized within a scale.
- Band-pass filter to give a "small speaker" color.

### Recipes

Each recipe is a pure function `(params, rng) → Score`, where `Score` is a list of timed notes/events. A player converts the `Score` into Web Audio nodes. Separating "compose" from "play" keeps recipes simple and reproducible with a seed (no tests).

| Recipe | When | Characteristics |
|---|---|---|
| `chirpHappy` | Goal reached, exploration complete | Ascending trill, fast, high-pitched |
| `ouch` | Collision | Short downward sweep; lower pitch for stronger collisions |
| `curious` | `NewObstacle` | Two notes, second higher (question) |
| `confused` | `Lost` | Notes rise and fall unresolved, irregular rhythm |
| `relief` | `Relocalized` | Soft, long downward sweep |
| `boot` | Connection | Ascending arpeggio |
| `sleepy` | Low battery / disconnect | Slow downward sweep |

Parameters (speed, pitch, number of notes) are modulated by mood: `arousal` → tempo and volume; `valence` → melodic direction; `confusion` → irregularity.

### Playback rules

- At most one "event" sound every 400 ms (avoid bursts when many collisions occur).
- Priorities: `ouch` < `curious` < `confused`/`relief` < `chirpHappy`.
- Global volume and mute setting.

## Animations: timeline

Gestures and dances are described as **data**:

```ts
type Animation = {
  id: string;
  steps: Array<
    | { at: number; kind: 'roll'; speed: number; headingDelta: number }   // relative to current heading
    | { at: number; kind: 'rotate'; headingDelta: number }                // roll with speed 0
    | { at: number; kind: 'stop' }
    | { at: number; kind: 'led'; rgb: [number, number, number] }
    | { at: number; kind: 'backLed'; brightness: number }
    | { at: number; kind: 'sound'; recipe: string; params?: Record<string, number> }
  >;
  durationMs: number;
  maxDisplacementCm: number;  // estimated; brain uses it for validation
};
```

A player walks through the steps using runtime's clock and turns them into controller and audio requests.

### Basic gestures

| Gesture | Steps | Use |
|---|---|---|
| `lookAround` | rotate +40°, pause, −80°, pause, +40° | `Lost`, start of exploration |
| `nod` | 2 × (short forward movement at speed 40 for 120 ms, same backward) | Confirmation, `GoalReached` |
| `shakeNo` | 3 × (rotate +20°, −20°) quickly | Impossible route |
| `shiver` | rotations of ±5° at 10 Hz for 600 ms | Strong collision |
| `bow` | short backward movement + dim LED | Goodbye |

### Dances (ideas for later)

Longer sequences (10–30 s) combining gestures, full turns, colors, and sounds, saved as JSON. **Out of Phase 8** after review: sounds and colors tied to SLAM provide most of the effect without risking BLE latency or polluting the map. The `Animation` format already supports them, so adding them later does not change the architecture.

### Latency and precision

BLE adds irregular latency. Measure it before tuning gestures (doc 03). If fast gestures look clumsy, a future option is **firmware macros** (doc 04, D4: unverified on BB-8).

## Interaction with SLAM

Gestures move the robot and shake the accelerometer. While an animation is active:

- SLAM **continues integrating odometry** (the movement is real).
- Detected collisions are marked `duringAnimation` and **not used as observations** (high probability of false positives).
- Before starting, the brain checks that `maxDisplacementCm` fits in the known free space around the robot; if not, replace the gesture with a lights-and-sound-only version.
- Long dances are allowed only in `Manual` or `Idle` mode, not while mapping.

## Implemented in Phase 8 (ADR-027)

- `expression/mood.ts`, `expression/synth/` (`score.ts`, `player.ts`, `recipes/`), `expression/animation.ts`, `expression/Expression.ts`; `runtime/personality.ts` runs them against the robot. The audio context is injected (`RuntimeOptions.audio`).
- Only events the default runtime emits are used: connect, collision, `NewObstacle`, `KnownObstacleHit` (mood only), re-anchor, GoTo arrival, exploration complete, autonomy failure, low battery and disconnect; `Lost`/`Relocalized` only with the opt-in SLAM mapper. The event table is in ADR-027.
- `headingDelta` in a gesture is relative to the heading when the gesture began, and every gesture ends facing there with `stop`. `nod` is two short pushes forward (the head bobs as the carriage starts and stops), not forward and back: rolling backwards would turn BB-8 around first. `bow` and dances are not implemented.
- A sound arriving within 400 ms of the last one plays only if it ranks higher, and replaces it.
- Light flashes restore the Setup color (or off). Gestures after events happen only when the robot has just stopped and the user is not driving.
- The Expression screen of this doc is the **Personality** sheet, opened from Setup.

## Tests

Under doc 12 policy, mood, recipes, and gestures **have no tests**; validate by listening and viewing them on the phone's Expression screen. Only these are critical:

- **Canceling an animation always ends with `stop`** (safety).
- **Collisions during an animation do not reach SLAM** (one brain test; otherwise the map fills with ghost obstacles).
