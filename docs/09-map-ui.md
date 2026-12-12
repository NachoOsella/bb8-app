# 09 — UI and live map

> The [experimental autonomy HUD](23-autonomy.md) reports the current intent, target, pending zones and confidence. An estimated arrival does not confirm charging.

The UI communicates only with `Runtime` (doc 02): it reads **snapshots** and sends **intents**. It never imports `protocol/`, `transport/`, or `brain/`.

## Screens

| Screen | Contents | Phase |
|---|---|---|
| **Connect** | Bluetooth and permission status, list of `BB-…` devices with RSSI, connect button, clear errors | 1 |
| **Drive** | Joystick dial, Stop, slim live readout (speed, session distance, mode), compact speed switch (Slow/Med/Fast), contextual Aim cue / Recording marks, and Aim / Patrol / Record / Map keys; compact battery header with Stats, Setup, and Disconnect links | 1–2 |
| **Setup** | Secondary robot controls while connected: Steer from Me / BB-8, Aim shortcut, Follow my phone toggle (Me only), LED color picker, blue tail light toggle, **Predicted walls** research overlay toggle (Phase 9, off by default), and Diagnostics entry | 2, 9 |
| **Map** | Live map, robot, layers, mode buttons (Explore, Go to, Return home, Patrol, Stop), **"I'm at home"** button, confidence, Classic / RL switch (Phase 9) | 4–6, 9 |
| **Stats** | Two-tab sheet: **History** (current-connection live card, all-time distance/time/speeds/collisions/marks/records, recent-drives bar chart) and **Sessions** (per-session list with tap-to-inspect breakdown, share, confirmed delete) | 2 |
| **Rooms** | Saved maps, rename, delete, "start from home" | 7 |
| **Expression** | Test sounds and gestures; volume; current mood | 8 |
| **Diagnostics** | 15 s live speed/shake trace, live sensor readings, last bump, average reply time, error count, **Models** notice (Phase 9: why a model is unavailable or was turned off; hidden while all is well), recent packets (hex) with Hold | 1–2, 9 |
| **Settings** | Parameters (speeds, collision thresholds, particle count), automatic reconnection | ongoing |

Navigation: there are no tabs and no navigation library. The connection state picks the screen (Drive while ready, Connect otherwise), and `AppShell` holds at most one open **sheet**: **Stats** (recordings + per-session/historical stats) or **Diagnostics**, reached from links in the header of Connect, or **Stats**, **Setup** (steering mode, lights, Predicted walls, Diagnostics link), and **Map** on Drive. Stats and Diagnostics survive connecting and losing the connection. Each sheet has a fixed parent (`PARENT` in `sheets/Sheet.tsx`): Rooms → Map, Personality, Stats and Diagnostics → Setup; the others have none. Back (`‹ Parent` in the top bar) and Android's Back go up one level; `×` closes a top-level sheet. When the connection ends, a robot-only sheet gives way to its nearest ancestor that does not need the robot, or closes. With no robot, an open sheet fills the screen, so history and recordings remain accessible with BB-8 off. Over Drive it replaces the top bar and the stage only: **STOP and the joystick stay mounted and live** (the dial shrinks to its compact size, without remounting), which also lets you drive while reading sensors or adjusting Setup. Unmounting the joystick stops the robot and ends Patrol, so never put it behind another screen. **Personality** opens from Setup: switches for sounds, volume, light flashes and gestures after autonomy, and keys that play each sound and gesture (ADR-027). It closes when the connection ends. **Rooms** opens from the Map sheet's **Rooms** chip: it lists the saved rooms (name, when saved, size), saves the live map (**Save** over the current room, **Save as new** with a name), loads a room after the user confirms BB-8 is on that room's home spot (ADR-026), and deletes one after an in-place confirmation. The Map, Rooms, Personality and Setup sheets exist only while connected: they close when the connection ends, and Map keeps the screen awake while open.

**The skeleton** (`components/Faceplate.tsx`). Every screen is one column: a **top bar** (`TopBar`: title, optional subtitle, the status cluster with recording clock and battery word, one trailing button), the **notice slot**, the **stage** (the screen's content; it takes the room left), an optional **action row** (up to three `Button`s), and the **deck**. While connected the deck holds **STOP**, a 96 dp red octagon (88 below 760 dp) at the same bottom-left place on every screen, and the dial at the right: full size on Drive (`min(240, 0.66 × width, 0.31 × height)`), 168 dp while a sheet is open. The dial is raised above STOP's bottom only as far as keeping 24 dp between the two demands (46 dp on a 360 × 780 phone, none on wider ones; `deck.ts`). Connect has no STOP: its own controls take the deck's place.

**Global notices** (`ui/notices.ts`, `components/NoticeSlot.tsx`). The notice slot under every top bar shows one banner, the highest-priority one not dismissed: reconnecting, lifted (action **I'm at home**), why autonomy or Patrol stopped (including critical battery and the Patrol time limit), `lastError`, a recording problem, lost position, an estimated arrival home, critical battery, low battery (once per connection). A dismissed banner never returns for the same event; a condition's banner returns when its cause clears and comes back; starting a new mode retires the notice about how the last one ended. Toasts that only make sense over the map stay in `MapNotice`.

While recording, `RecordingPanel` appears in the Drive middle with elapsed time, event count, and the Bump, Corner, and Slip marks. The screen stays awake while recording or patrolling. Aim, Patrol, Record, and Map are keys above the dial; a running one is lit and reads Stop patrol or Stop rec. Marks fire on contact so they work with a thumb on the joystick.

**Several fingers at once.** React Native on Android sends every finger to the view the *first* finger touched (`JSTouchDispatcher`), so a `Pressable` or `onTouchStart` never hears a second finger while the first holds the joystick. Anything that must work while driving therefore has its own gesture-handler gesture: the joystick and aim dial (`fingerTracker`), STOP and the marks (`Contact`, on touch), and the map's buttons (`useTap`). Set `cancelsJSResponder: false` on all of them. TalkBack sends no touches, so each also needs an accessibility action or an `onPress`.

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
  predicted: { revision: number; res: number; cells: Int32Array } | null;
      // Phase 9: [i, j] pairs of predicted-wall cells at or above the model's threshold;
      // a separate layer, never merged into the confirmed map
  explorePolicy: 'classic' | 'rl';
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

### Phase 4–6 runtime contract

While connected, `LiveMap` maps during manual driving, Patrol, and autonomous navigation. Per **ADR-021**, `RuntimeOptions.mapper` defaults to `'baseline'` (`BaselineMapper`) until Phase 5 passes its doc 07 §12 exit criterion; passing `mapper: 'slam'` opts into `ParticleFilter`. `RuntimeSnapshot` exposes `pose`, `mapDelta`, `mapPath`, `mapCollisions`, `lastReanchorAtMs`, `mapConfidence`, `mapSpread`, `mapParticles`, `slamLost`, `lastLocalizationEvent`, `mode` (`'manual' | 'patrol' | 'explore' | 'wallFollow' | 'goTo' | 'returnHome' | 'relocalize'`), `plannedRoute`, `frontiers`, `goToTarget`, `lifted`, and `autonomyNotice`. In baseline mode, `mapConfidence`, `mapSpread`, `mapParticles`, and `lastLocalizationEvent` are `null` and `slamLost` is `false`. Map telemetry is published on the existing 250 ms throttle. `mapDelta` holds the latest changed chunks, tagged with a monotonic `seq`; a tick with no chunk changes keeps the same delta. Pose and overlays can update independently of the grid.

Phase 6 autonomy actions on `Runtime`: `startExplore()`, `goTo(x, y, safeRoute?)`, `returnHome()`, `stopAutonomy()`, and `inspectCell(x, y)` (returning `{ state: 'free' | 'occupied' | 'unknown', logOdds, probability }`). Any manual intervention (joystick, STOP, Aim, Patrol, disconnect, map reset) or 500 ms without a fresh sensor sample cancels autonomy and sends `stop`. On `Lifted`, mapping pauses until `reanchorHome()`. On late `GoTo`/`ReturnHome`/`Relocalize` failure, `autonomyNotice` reports why BB-8 stopped.

Phase 9 adds `setPredictedWalls(on)`, `checkExplorePolicy()` and `setExplorePolicy('classic' | 'rl')` to `Runtime`, and `predictedWalls`, `predicted`, `rlAvailable`, `explorePolicy` and `mlNotice` to `RuntimeSnapshot` (`runtime/runtimeMl.ts`). Import `PredictedWalls` and `ExplorePolicy` from `runtime/`.

On mount, call `runtime.getFullMapSnapshot()` to hydrate the cache. Rehydrate if an incremental sequence is skipped. Apply only revisions newer than the cached revision unless `fullRefresh` is set (for example, when SLAM switches `sourceParticleId`), in which case replace the cache. On disconnect the map is cleared and full snapshots are unavailable.

`runtime.reanchorHome()` immediately resets pose to home (preserving occupancy maps in both baseline and SLAM modes, and resuming mapping after a lift) and adds the origin to the path without changing occupancy or collision markers. `runtime.resetMap()` instead clears the grid, path history, and collision markers, advances the SLAM seed, cancels autonomy, and immediately publishes an empty full refresh. Both actions require a ready connection. Import map types and `CHUNK_SIZE` from `runtime/`, not `brain/`.

## Drawing the map with Skia

Installed only in **Phase 4** (ADR-017). Package depends on the phone:

- If it supports **Vulkan**: `react-native-skia` 3.x (current package; its Android backend requires Vulkan).
- If not: `@shopify/react-native-skia` 2.x (OpenGL ES; latest version 2.14).

Check this at the start of Phase 4 and record it in doc 03.

### Strategy: one image per chunk

- Convert each 16 × 16 cell chunk to a **16 × 16 pixel RGBA image** (`Skia.Image.MakeRaster(info, data, bytesPerRow)`).
- Color by log-odds: unknown = medium gray; free = light; occupied = dark (continuous scale by `sigmoid(L)`).
- Cache images by `key` + `revision`, regenerating only chunks arriving in the snapshot (or all of them on `fullRefresh`).
- Draw them scaled with **nearest-neighbor** filtering (crisp pixels) inside a `Group` with the camera transform (zoom and pan).

This makes cost proportional to what changes, not map size.

**As built** (`ui/components/MapCanvas.tsx`, `mapScene.tsx`, `ui/hooks/useMapCamera.ts`, `useMapChunks.ts`):

- **One transform.** Chunks, path, bumps, home, and robot are all drawn in meters with x right and y down, inside one `Group` that moves and scales. World y points up, so `mapScene.tsx` is the only place that negates it: chunk pixel row `15 - ly`, chunk top edge `-(cy + 1) * side`, points `(x, -y)`, robot rotation `-theta`. Line widths and markers divide by the camera scale to keep their size on screen.
- **Image lifetime.** Each chunk is a component inside the `<Canvas>`, keyed by chunk, that makes its `SkImage` and disposes of it one second after its effect cleanup. Not at once: the camera redraws the last recorded scene on the UI thread, and may still be drawing the old image.
- **The grid is drawn over the chunks**, which are opaque, at low opacity.
- **Render cost.** Only `Scene` and the position readout render at 4 Hz. The camera, the robot's glide, and the uncertainty halo radius (`robot radius + 2 × spread.posM`, fading in from 1.0–1.5 cm spread and capped at 50 cm, orange normally and red when `slamLost`) run on the UI thread via Reanimated.
- **Particle cloud (Phase 5).** When `mapParticles` is non-null, `Particles` draws up to three weight-bucketed `<Points>` groups (`< 0.5×` average in `faint`, normal in `muted`, `> 1.5×` in `ink`) underneath the robot with zero native objects to dispose.
- **Frontiers and planned route (Phase 6).** `Frontiers` renders toggleable amber squares with a dark rim; `PlannedRoute` draws a cyan dashed path over a dark edge (disposed via `useOwned`) and a cyan crosshair target ring (grey while confirming an occupied/unknown tap).

### Layers (bottom to top)

1. Background grid (every 50 cm) and scale.
2. Confirmed occupancy map.
3. Predicted walls (Phase 9, ADR-028): cells the map completer predicts at or above its threshold, as a faint fill with diagonal hatching in the wall color, never solid like confirmed walls. Drawn only while Setup → **Predicted walls** is on; a new prediction arrives about every 2 s. Display only: the cells never block a route, and add no route cost while the model's real-room gate is pending.
4. Structure hypotheses (Phase 13B, Phase 10 autonomy only): the walls, doorways and wall gaps Phase 10 *guesses*, in lavender (`colors.guess`, used for nothing else), always at low opacity and never solid like a confirmed wall. Inferred walls are long dashes; a candidate doorway or wall gap is a faint dotted line across the passage; a doorway BB-8 has been through is a thin solid lavender link. Toggled with the **Guesses** chip, shown only while a Phase 10 status exists. Display only: hypotheses never change occupancy or block A* (doc 23). Paths rebuild only when the brain's hypotheses `revision` moves.
5. Frontiers (accent-colored points), toggleable.
6. Traversed trajectory (polyline with decreasing opacity).
7. Planned route (dotted line).
8. Collisions: points; coral = new obstacle, cream = known obstacle.
9. Particle cloud, toggleable and useful for understanding confidence.
10. Robot: true-size circle + heading arrow; halo grows with `spread`.
11. *Home* marker.

### Interaction

In Phases 4–6: pan and pinch; **Tap-to-Go** (single tap converts screen point via the inverse camera transform; free cells start `goTo` immediately, occupied/unknown cells show an in-place **Go anyway** / **Cancel** row over the upper keys without resizing the map or covering STOP); **long-press** inspects a cell's `L` and probability; **Explore**, **Return home**, and **Cancel go-to** keys (latched when active); **I'm at home** (highlighted when lifted); **Follow**, on when the map opens and turned off by panning or Fit; **Fit**, the robot and every mapped chunk; Grid, Path, Bumps, Frontiers, and (when SLAM particles are present) **Cloud** switches, and **Guesses** (Phase 10 structure hypotheses, 13B); **Rooms**, which opens the Rooms sheet (Phase 7, ADR-026); and **Clear**, confirmed in place. The header shows X and Y in meters and heading, prefixed with confidence or red **Lost** when SLAM is active, and a cream badge over the map names the active autonomous mode. `MapNotice` prioritizes lifted alerts (`BB-8 lifted — place at home`), re-anchor, autonomy failures, localization events, jumps over 10 cm, and tap/long-press replies. `AppShell` keeps the screen awake in every autonomous mode and while recording. Phase 9 adds the Classic / RL switch next to **Explore**:

- Pinch to zoom, drag to pan (with `react-native-gesture-handler` + Reanimated).
- "Follow robot" button (center camera on pose).
- **Tap = go to**: convert the screen point to map coordinates and send `intent: { kind: 'goTo', x, y }`. If the point is in an occupied or unknown cell, show a warning before sending.
- Long-press a cell: show its `L` and probability (diagnostic mode).
- **"I'm at home"** button: user confirms they placed the robot at home and SLAM re-anchors (doc 07 §5.5).
- **Classic / RL switch (Phase 9, `PolicySwitch`, ADR-028):** a two-option key next to **Explore**, RL marked **Exp**. Classic is selected by default and the choice is not persisted. About 500 ms after the Map sheet opens, the runtime validates both bundled models once; the switch appears only when both load (trained, matching hash, shapes and versions) and the policy's manifest records `gates.sim: "passed"`, so untrained placeholders and a policy that did not beat classic Explore in the simulator keep it hidden. RL stays an opt-in experiment until the real-session gate. Switching during an Explore restarts it the new way; a return home in progress finishes. The policy only picks high-level actions; the same speed, battery, Stop, and classical behavior protections remain active. If the model fails to load or a decision or prediction fails, exploration falls back to Classic at once and the reason shows in Setup and Diagnostics.

### Phase 13B: the intent line, cues and decision diagnostics

The user should understand why BB-8 stops, where it is going and whether it is sure it arrived (guide §14). Everything below is read from `RuntimeSnapshot.phase10` (`Phase10Status`) and `RuntimeSnapshot.autonomyCue`; the UI computes nothing.

- **Intent line.** The Phase 10 HUD strip on the Map sheet leads with `phase10.intentSummary`, a short line the brain builds from its own state (`formatIntentSummary` in `brain/autonomy/Phase10Explore.ts`): *Exploring zone B*, *Tracing the walls of zone A*, *Crossing doorway*, *Investigating a possible doorway*, *Probing an unknown object*, *Looking for a reference* (low confidence or `RecoverLocalization`), *Returning home — ETA 24 s (saving time to return)*. Zones are lettered from home (A). The ETA is the last decision's conservative upper bound counted down, rounded to whole seconds: it never promises more precision than the planner has. A running recovery adds *· recovering (L2)*. After an arrival, with the wheel back in the user's hands, the line reads *Stopped* next to the arrival support; otherwise the strip leaves the map in manual mode.
- **Cue line.** Under it, for 4 s, the last cue BB-8 actually reacted to (`autonomyCue.text`, from the 13B gate in doc 10): *Entered another zone*, *Recognized a known place*, *I think I'm home*, *Arrived home*. A cue the gate kept quiet shows nothing.
- **Diagnostics → Phase 10 autonomy** adds the intent line, the recovery-ladder level, the **Return plan** (route mode, raw and upper ETA, time left and reserve, return reason) and **Last decision**: the top three kept candidates with score and components — info gain, travel cost (s), home cost (s), return margin (`remainingS − travel − home`, s) and risk (candidate uncertainty) — plus the first dropped candidate and why. Copied once per decision; no per-frame allocation.
- **PC viewer.** `bun tools/ml/phase10/traces.ts --stage 1 --seed 1200 --out decisions.ndjson` writes a simulated mission's `DecisionTrace` lines; opened in `tools/viewer/index.html` (alone or with a recording) they appear as diamonds on the timeline, with **◀ Decision / Decision ▶** (keys `[` `]`), a panel of the chosen action, return reason, ETA, reserve and the scored candidates, and a **Decisions** map layer. The viewer only shows what was recorded. Recorded `phase10-cue` diag lines appear in its event log, marked when the gate kept them quiet.

### Map jumps

When the best particle changes, the map and pose may "jump." This is an SLAM correction, not an error (doc 07 §7.1). In the UI:

- Animate the robot pose to the new position over ~300 ms.
- Show a subtle "position corrected" notice if the jump exceeds 10 cm.

## Optional "3D" visualization

The data is 2D. For more depth, an isometric view could draw each occupied cell as a prism of fixed height, with simple Skia shading. This is purely aesthetic and remains P3.

The UI has no automated tests (doc 12 policy): validate visually on the phone.

## Map debugging on Linux: HTML viewer

The app **does not** run in a browser (ADR-015). To view maps, trajectories, collisions, particles, and the simulator's ground-truth map on a PC, use the **HTML viewer** in `tools/viewer/` (doc 11 §4). It has its own light palette; both blend log-odds into color with `shared/mapPalette.ts`.

## Accessibility and real-world use

- Large **STOP** octagon at the same place on every connected screen and sheet; it buzzes for 20 ms when pressed.
- Connection states shown with text, not color alone.
- Sounds can be disabled.
- Keep the screen on while patrolling, recording, or mapping (`expo-keep-awake`).

## The joystick dial

BB-8 seen from above, in the middle of the dial: put a finger anywhere on the dial and drag the way it should go. Where the finger lands is the center; landing moves nothing. `components/Dial.tsx` draws it and `useFacing` turns it, from `headingDeg` and `frameDeg` ([doc 06](06-controller.md#manual-mode-joystick)).

- **The front is always marked:** the cream arc, arrow, and FRONT, and the eye on BB-8 itself. The **blue dot is BB-8's back light**, where you see it on the robot.
- **The white square at the top is where pushing up goes.** It never moves while driving.
- **Steer from Me** (default, ADR-023): up is always the same way, and the front turns around the dial. Until BB-8 is aimed, up is the way it faced on connecting; a cue above the readings says so and opens Aim. This matches Sphero's own apps. Once aimed, with the optional **Follow my phone** on (off by default, ADR-025), up turns as the driver turns with the phone, so it keeps meaning away from them; the dial's frame turns with it while no finger is down.
- **Steer from BB-8:** the front is up whenever the dial is at rest. While dragging, BB-8 turns under the finger; on release its front turns back up.
- The red hexagon grows with the push.
- **Aim** uses the same dial. It turns BB-8 by as much as the finger goes around, so touching it turns nothing. Only the ring turns: BB-8 is drawn as it should end up, with its blue light toward you.

Everything that moves is a Reanimated shared value; driving renders no React.

## Visual direction: Quiet cockpit

The app is a dark cockpit console, after Star Wars, chosen by the user on 2026-12-10 (ADR-022), redone on 2026-12-12 because every screen read as saturated, cramped and full of buttons. The pinned rails, hexagons, two-pin keys and caps labels are retired; grouping is done by space. No Star Wars/Lucasfilm logos, fonts (Aurebesh included), or media (`AGENTS.md` rule 8). Tokens: `app/src/ui/theme.ts`.

- **One instrument, everything else quiet.** The dial and STOP are the only loud things. A running mode is a status line with its one exit, not a lit key. At most one primary (cream-filled) button per screen; Drive shows at most five targets outside the dial and STOP.
- **Color does one job each.** Cream: measured values, whatever is selected or on, the primary action. Cyan: a good link or status, map walls. Coral: live signal, drawing only. Red (`#DE1F2D`): **STOP** and the recording dot only. Blue: BB-8's back light only. Orange: BB-8 itself. Lavender: map guesses, always dashed. Warning amber and danger pink for notices. Surfaces get lighter as they rise (`sunk`, `ground`, `raised`, `raisedHigh`); no shadows.
- **Shape encodes kind.** Surfaces are square, things you press have a 4 dp radius, physically round things are circles, and STOP alone is an octagon.
- **Type.** Exo 2 only, one family per weight: never set `fontWeight`. Sentence case everywhere except the word STOP. Use the styles in `components/Type.tsx` (`Display`, `Reading`, `Title`, `Heading`, `Body`, `Label`, `Small`, `Caption`); labels sit under their values. Changing numbers use tabular figures. Text contrast is at least 4.5:1; `textDisabled` is for inactive controls only.
- **Readouts mean something.** Do not add dials, meters, or codes that show no data. Internal numbers (speed caps, log-odds, coordinates) belong in Diagnostics or a long-press.
- **Motion.** Short and spatial, on the UI thread, never blocking touch, and off when Android asks for reduced motion.

See [Screens](#screens) for navigation.
