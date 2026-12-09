# 09 — UI and live map

The UI communicates only with `Runtime` (doc 02): it reads **snapshots** and sends **intents**. It never imports `protocol/`, `transport/`, or `brain/`.

## Screens

| Screen | Contents | Phase |
|---|---|---|
| **Connect** | Bluetooth and permission status, list of `BB-…` devices with RSSI, connect button, clear errors | 1 |
| **Drive** | Joystick, color selector, Stop (1A); back light, "Calibrate heading" button (*aim* flow), battery, max speed, Patrol (1B–2) | 1–2 |
| **Map** | Live map, robot, layers, mode buttons (Explore, Go to, Return home, Patrol, Stop), **"I'm at home"** button, confidence, Classic / RL switch (Phase 9) | 4–6, 9 |
| **Sessions** | Recording list, duration, size, share/export, delete | 2 |
| **Rooms** | Saved maps, rename, delete, "start from home" | 7 |
| **Expression** | Test sounds and gestures; volume; current mood | 8 |
| **Diagnostics** | Recent packets (hex), latency, error counters, raw streaming data | 1–2 |
| **Settings** | Parameters (speeds, collision thresholds, particle count), automatic reconnection | ongoing |

Navigation: standard Expo library (`expo-router` or React Navigation; decide in Phase 0).

## UI snapshot

```ts
type UiSnapshot = {
  connection: ConnectionState;
  battery?: PowerState;
  mode: BehaviorName;
  pose?: { x: number; y: number; theta: number };
  confidence?: number;
  map?: {
    sourceParticleId: number;  // which particle this confirmed map comes from
    fullRefresh: boolean;      // true if the particle changed: replace EVERYTHING cached
    res: number;
    chunks: Array<{ key: ChunkKey; revision: number; data: Int8Array }>;
      // copies (not views of the live grid) of chunks with a revision newer than the last sent;
      // on fullRefresh, all active chunks (~12 KB in a 5 × 5 m room)
  };
  predictedMap?: {
    modelId: string;
    modelVersion: string;
    weightsSha256: string;
    fullRefresh: boolean;
    chunks: Array<{ key: ChunkKey; revision: number; data: Float32Array }>;
      // separate predicted occupancy probabilities; never merged into confirmed map
  };
  explorationPolicy?: 'classic' | 'rl';
  particles?: Float32Array;    // x, y, w interleaved (subsampled to ≤ 100)
  path?: Array<[number, number]>;
  plannedRoute?: Array<[number, number]>;
  frontiers?: Array<[number, number]>;
  collisions?: Array<{ x: number; y: number; known: boolean; t: number }>;
  mood?: MoodState;
};
```

Runtime publishes a snapshot every **250–500 ms**. The UI does not re-render entirely: Skia components read values by reference and redraw.

**Why copies with revisions** (correction after external review): the first version exposed `readChunk()` on the live grid and a `dirtyChunks` list. That (a) shared mutable state with the UI, incompatible with moving the brain to another thread (ADR-013); (b) lost changes if the UI skipped a snapshot; and (c) mixed chunks from two particles when the best particle changed. With monotonically increasing revisions per chunk, runtime remembers the last revision sent and always sends what is missing; with `fullRefresh`, the UI discards its cache.

## Drawing the map with Skia

Installed only in **Phase 4** (ADR-017). Package depends on the phone:

- If it supports **Vulkan**: `react-native-skia` 3.x (current package; its Android backend requires Vulkan).
- If not: `@shopify/react-native-skia` 2.x (OpenGL ES; latest version 2.14).

Check this at the start of Phase 4 and record it in doc 03.

### Strategy: one image per chunk

- Convert each 16 × 16 cell chunk to a **16 × 16 pixel RGBA image** (`Skia.Image.MakeImage(info, data, bytesPerRow)`).
- Color by log-odds: unknown = medium gray; free = light; occupied = dark (continuous scale by `sigmoid(L)`).
- Cache images by `key` + `revision`, regenerating only chunks arriving in the snapshot (or all of them on `fullRefresh`).
- Draw them scaled with **nearest-neighbor** filtering (crisp pixels) inside a `Group` with the camera transform (zoom and pan).

This makes cost proportional to what changes, not map size.

### Layers (bottom to top)

1. Background grid (every 50 cm) and scale.
2. Confirmed occupancy map.
3. Predicted occupancy (Phase 9): translucent or dashed walls, visually distinct from confirmed cells and toggleable.
4. Frontiers (accent-colored points), toggleable.
5. Traversed trajectory (polyline with decreasing opacity).
6. Planned route (dotted line).
7. Collisions: points; red = new obstacle, green = known obstacle.
8. Particle cloud, toggleable and useful for understanding confidence.
9. Robot: true-size circle + heading arrow; halo grows with `spread`.
10. *Home* marker.

### Interaction

- Pinch to zoom, drag to pan (with `react-native-gesture-handler` + Reanimated).
- "Follow robot" button (center camera on pose).
- **Tap = go to**: convert the screen point to map coordinates and send `intent: { kind: 'goTo', x, y }`. If the point is in an occupied or unknown cell, show a warning before sending.
- Long-press a cell: show its `L` and probability (diagnostic mode).
- **"I'm at home"** button: user confirms they placed the robot at home and SLAM re-anchors (doc 07 §5.5).
- **Classic / RL switch (Phase 9):** Classic remains selected by default. Show RL as available only when a model passed the simulator and real-session gates in doc 18 and its manifest/hash is valid. Switching modes changes the exploration policy only; the same speed, battery, Stop, and classical behavior protections remain active. If the model fails to load or inference fails, fall back to Classic and report the reason.

### Map jumps

When the best particle changes, the map and pose may "jump." This is an SLAM correction, not an error (doc 07 §7.1). In the UI:

- Animate the robot pose to the new position over ~300 ms.
- Show a subtle "position corrected" notice if the jump exceeds 10 cm.

## Optional "3D" visualization

The data is 2D. For more depth, an isometric view could draw each occupied cell as a prism of fixed height, with simple Skia shading. This is purely aesthetic and remains P3.

The UI has no automated tests (doc 12 policy): validate visually on the phone.

## Map debugging on Linux: HTML viewer

The app **does not** run in a browser (ADR-015). To view maps, trajectories, collisions, particles, and the simulator's ground-truth map on a PC, use the **HTML viewer** in `tools/viewer/` (doc 11 §4). It shares only the color palette with the app (log-odds → color) so both render the same way.

## Accessibility and real-world use

- Large **Stop** button always visible on Drive and Map screens.
- Connection states shown with text, not color alone.
- Sounds can be disabled.
- Keep the screen on while mapping (`expo-keep-awake`).

## Visual direction (future UI polish & new screens)

Apply a **clean, professional Star Wars–inspired sci-fi droid cockpit / holo-datapad aesthetic** across future UI updates and new screens, without using copyrighted Star Wars/Lucasfilm logos, fonts, or media assets (`AGENTS.md` rule 8):

- **Tone:** sleek, legible, and restrained — **never cluttered or gimmicky**. Prioritize clarity, generous spacing, and instant readability while driving the robot.
- **Palette:** deep space-black / dark obsidian surfaces paired with **subtle neon/laser accents** — holo-cyan (`#38BDF8` / `#22D3EE`) for telemetry, scan lines, and HUD details; warm BB-8 orange (`#F97316`) for primary droid actions and active drive focus; sharp laser-red (`#EF4444` / `#DC2626`) reserved strictly for **STOP** and critical alerts; crisp ceramic white for key values.
- **Tactical HUD details (pure code, zero extra native deps):**
  - Thin luminous borders, restrained neon/laser glow highlights (e.g., active controls, joystick knob, laser-style active tab underlines or divider accents), and subtle geometric corner brackets on key cards/viewports.
  - Monospace / tabular-nums typography for live telemetry (RSSI, voltage, speed, heading, pose, diagnostics).
  - Concentric holo-radar rings and crisp reticle markings for the joystick and live map viewport.
- **Performance guardrails:** keep glows, borders, and animations lightweight (no heavy blur passes or per-frame React state updates) so driving and map rendering stay smooth on an ordinary Android phone.
