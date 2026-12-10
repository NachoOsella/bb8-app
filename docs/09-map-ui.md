# 09 — UI and live map

The UI communicates only with `Runtime` (doc 02): it reads **snapshots** and sends **intents**. It never imports `protocol/`, `transport/`, or `brain/`.

## Screens

| Screen | Contents | Phase |
|---|---|---|
| **Connect** | Bluetooth and permission status, list of `BB-…` devices with RSSI, connect button, clear errors | 1 |
| **Drive** | Joystick, Stop, Aim, Patrol, Record, light color, max speed, battery | 1–2 |
| **Map** | Live map, robot, layers, mode buttons (Explore, Go to, Return home, Patrol, Stop), **"I'm at home"** button, confidence, Classic / RL switch (Phase 9) | 4–6, 9 |
| **Sessions** | Recording list: date, duration, events, size, share, delete (confirmed) | 2 |
| **Rooms** | Saved maps, rename, delete, "start from home" | 7 |
| **Expression** | Test sounds and gestures; volume; current mood | 8 |
| **Diagnostics** | Live sensor readings, last bump, average reply time, error count, recent packets (hex) with Hold | 1–2 |
| **Settings** | Parameters (speeds, collision thresholds, particle count), automatic reconnection | ongoing |

Navigation: there are no tabs and no navigation library. The connection state picks the screen (Drive while ready, Connect otherwise), and `AppShell` holds at most one open **sheet**, Sessions or Diagnostics, reached from links in the header of both screens. A sheet survives connecting and losing the connection, and Close or Android's Back closes it. With no robot it fills the screen, so recordings can be shared with BB-8 off. Over Drive it replaces the header and the middle only: **STOP and the joystick stay mounted and live**, which also lets you drive while reading the sensors. Unmounting the joystick stops the robot and ends Patrol, so never put it behind another screen. Reconsider a library when the Map arrives.

While patrolling or recording, the light-color panel gives its place to the live panel (bumps and position; elapsed time, event count, and the Bump, Corner, and Slip marks) and the screen stays awake. Aim, Patrol, and Record are push keys above the discs; a running one is latched dark and reads Stop patrol or Stop rec. Marks fire on contact so they work with a thumb on the joystick.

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
- Keep the screen on while patrolling, recording, or mapping (`expo-keep-awake`).

## Visual direction: Ceramic

The app looks and behaves like a piece of hardware made for this droid: a **light ceramic housing**, in the spirit of Braun and Teenage Engineering. The user chose this direction over two dark alternatives on 2026-12-09. Apply it to every new screen. It is built only from React Native Views, borders, and shadows (no Skia, SVG, gradients, or blur; ADR-017) and uses no Star Wars/Lucasfilm logos, fonts, or media (`AGENTS.md` rule 8). Tokens: `app/src/ui/theme.ts`.

- **Color does a job.** The housing is warm off-white (`#E8E5DC`) and nearly everything printed on it is ink (`#1D1C19`). Orange (`#E4570B`) marks the robot and the action that reaches it: the selected station, Connect, the ring on the joystick. Red (`#C4161C`) is reserved for **STOP**, errors, and a critical battery. The robot's own light color may appear at full strength on its color control. No neon, glow, or dark cockpit; the one lit thing drawn is the blue dot on the aim dial, because BB-8's back light really is on then.
- **Physical controls.** Discs, a slide switch, a color rail, a recessed joystick well. Shadows only where a part is really raised or sunk. Panels meet at a seam (a shadow line over a lit edge), not in cards.
- **One place per control.** Every screen uses `Faceplate`: a header, a flexible middle, and two discs that never move. Connect (orange) becomes the joystick well; Scan (ink) becomes STOP. Errors, large text, and short phones take space from the middle; the discs stay put above the system bar. While aiming, the joystick well becomes a dial and the middle holds Set forward and Cancel; STOP does not change.
- **Readouts mean something.** The Connect screen is a tuning scale from -100 to -30 dBm, and each robot sits at its real signal strength. Do not add dials, rings, or meters that show no data.
- **Type.** System font, weights 400 and 500 (700 only for STOP), sentence case, tabular numbers for anything measured. Text contrast is at least 4.5:1.
- **Motion.** Short and spatial: a disc melts into the control that replaces it, the switch knob slides, the needle sweeps while scanning. Native driver only, never blocking touch, and off when Android asks for reduced motion. No React state updates per frame.

Recording is the one other use of red: a small dot beside the elapsed time.

See [Screens](#screens) for navigation.
