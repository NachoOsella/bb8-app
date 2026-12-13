# 09 — UI and live map

> The [experimental autonomy HUD card](23-autonomy.md) reports the current intent, target, pending zones and confidence. An estimated arrival does not confirm charging.

The UI communicates only with `Runtime` (doc 02): it reads **snapshots** and sends **intents**. It never imports `protocol/`, `transport/`, or `brain/`. The look and structure are the **Quiet cockpit** (ADR-049): one skeleton for every screen, global safety notices, at most three keys in the action row, and the rules in [Visual direction](#visual-direction-quiet-cockpit).

## Screens

| Screen | Contents | Phase |
|---|---|---|
| **Connect** | Title *Find your BB-8*, **Menu** (offline: Stats, Diagnostics), one status line, the signal scope (closer to the middle = stronger signal) and the list of `BB-…` robots (name, id, dBm, selected mark; tap to choose). In the deck's place: **Scan** / **Stop scan** and **Connect {name}** (**Cancel** while connecting). With nothing found, Scan is the one primary button. Bluetooth off, permissions and reconnecting are banners in the notice slot | 1 |
| **Drive** | Top bar with the robot's name, the status cluster and **Menu**. Stage: speed and this drive's distance (or, while BB-8 drives itself, the task card), the recording marks while recording, and **Top speed: Slow / Medium / Fast**. Action row: **Map**, **Aim**, **Record** (**Stop recording** while it runs). Deck: STOP and the joystick dial | 1–2 |
| **Map** | Live map as the stage (the canvas fills everything between the top bar and the action row: about 360 × 380 dp at 360 × 780). On the canvas: the HUD card top left (while BB-8 drives itself, or for 10 s after it arrives home), Follow / Fit / More top right, map toasts and the pose line at the bottom. Action row: **Explore · Patrol · Go home**. More opens Map options (Rooms, I'm at home, Tour, layers, Explore with Classic / RL, Clear map) | 4–6, 9, 13B |
| **Rooms** | Saved rooms (name, size, when saved, *Current* on the loaded one); **Save** / **Save as new** in the action row; a row tap opens Load, Rename, Delete under it; Load and Delete confirm in place with the answers in the action row | 7 |
| **Menu** (sheet key `setup`) | Context line (robot name, battery voltage). **Driving**: Steer from Me / BB-8 with one line on what up means, Aim / Re-aim BB-8 (closes the Menu and starts aiming), Follow my phone (Me only). **Lights**: LED color (round swatches, tap or slide), Blue tail light. Rows to **Personality** (mood), **Stats** (recording count), **Diagnostics** (error count when > 0). **Experimental**, folded, says how many are on and turns warning-colored when a notice is up: Predicted walls (+ `mlNotice`), Assisted driving (+ `assistNotice`), Better return home (doc 21), Smarter exploring (Phase 10, doc 23). **Disconnect BB-8** at the bottom. Without a robot (from Connect) only Stats and Diagnostics, with a line that the rest appears once BB-8 is connected | 2, 9–10 |
| **Personality** | Context line *BB-8 feels calm*. **Reactions**: Sounds, Volume (− / + in 10 % steps, only while sounds can play), Light flashes, Gestures after autonomy. **Try a sound** and **Try a gesture**: quiet chips; a gesture's chip is cream while it plays and a second tap stops it; sound chips are disabled without audio | 8 |
| **Stats** | Segmented **History / Sessions (n)** pinned above the scroll. History: This connection (distance, driving, connected as large readings + one sentence: top speed, bumps and marks), All time (eight figures in two columns, no boxes), Recent drives (last 8 as cream bars on a baseline; a bar opens that recording), storage as a footnote. Sessions: list rows (label or date; duration, distance, bumps, marks, zeros omitted). A recording opens in place (`‹ Sessions` in the top bar): three readings, fact rows, Recording details folded (samples, BLE gaps, events, size, file name); **Share** (primary) and **Delete…**, confirmed in place | 2 |
| **Diagnostics** | **Link**: connection, signal (dBm), average reply, errors, battery voltage and state, top speed with the raw caps Slow 50 / Medium 85 / Fast 140 of 255. **Live** (connected): 15 s speed and shake trace with bump pins and who is driving, the X/Y/Z sensor table, last bump. **Models** only with `mlNotice`. **Assisted driving** when on or with a notice. **Localization** when Better return home is on. **Smarter exploring (Phase 10)** when on or with a status: stage and intent, summary, confidence, recovery, budget, zones, arrival, loop recoveries, walls/corners/openings, return plan, last decision. **Packets (n)** newest first with Hold / Resume | 1–2, 9–10 |
| **Settings** | Parameters (speeds, collision thresholds, particle count), automatic reconnection: not built; today's settings live in the Menu | ongoing |

### Navigation

There are no tabs and no navigation library (ADR-049). The connection state picks the screen (Drive while ready, Connect otherwise), and `AppShell` holds at most one open **sheet**. Each sheet has a fixed parent (`PARENT` in `sheets/Sheet.tsx`):

```text
 Connect (no robot)                          Drive (robot ready)
   top bar: Find your BB-8 · Menu              top bar: name · status · Menu
   └─ Menu (offline) ─┬─ Stats                 ├─ Map ───────── Rooms
                      └─ Diagnostics           │   └─ Map options (a panel, not a sheet)
                                               └─ Menu ─┬─ Personality
                                                        ├─ Stats
                                                        └─ Diagnostics
```

- Back (`‹ Parent` in the top bar) and Android's Back go up one level: Rooms → Map; Personality, Stats and Diagnostics → Menu. `×` closes a top-level sheet (Map, Menu).
- A sheet's body can own one inner Back level (`sheets/innerBack.ts`, `useProvideInnerBack`): Stats uses it for an opened recording, so the top bar reads `‹ Sessions` and Android's Back closes the recording first. Map options does the same on the Map: Back closes the panel before the sheet.
- **Robot-only sheets** (`ROBOT_ONLY` = Map, Rooms, Personality): when the connection ends, a sheet gives way to its nearest ancestor that does not need the robot, or closes. The Menu is not robot-only: without a robot it shows only Stats and Diagnostics, so Personality falls back to it. Disconnect closes the Menu first, so the driver lands on Connect, not on the offline Menu.
- With no robot, an open sheet fills the screen, so history and recordings stay reachable with BB-8 off. Over Drive a sheet replaces the top bar and the stage only: **STOP and the dial stay mounted and live**, and the dial shrinks to its compact size without remounting, so BB-8 keeps driving (or patrolling) while you read sensors or change a setting. Unmounting the joystick stops the robot and ends Patrol, so never put it behind another screen.
- Questions in sheets (Disconnect, Delete recording, Load or Delete a room, Clear map, Go anyway) are asked in place, in the action row or under the list, never as a dialog over STOP.
- `AppShell` keeps the screen awake while the Map is open, in every autonomous mode and while recording.

### The skeleton

Every screen is one column (`components/Faceplate.tsx`):

| Zone | Content |
|---|---|
| **Top bar** (`TopBar`) | Title (truncates first), the **status cluster** and one trailing button (Menu on Drive and Connect, `×` on a top sheet, `‹ Parent` on a child sheet, nothing while aiming). The cluster is information only: recording dot and clock, battery dot and word (Charging, OK, Low, Critical; never color alone), and, on Drive, **Gamepad** while a Bluetooth gamepad is connected (ADR-048; TalkBack reads its name). The voltage is in the Menu's context line and Diagnostics. |
| **Notice slot** | One global banner, else the screen's own hint (Drive's Aim hint), else nothing (it then takes no room). |
| **Stage** | The screen's content. It takes the room left, gives it up to banners, large text and short phones, and clips; the deck never gives up room. |
| **Action row** | Up to three `Button`s, at most one primary. A question borrows it for its two answers. |
| **Deck** | While connected: **STOP**, a 96 dp red octagon (88 below 760 dp) at the same bottom-left place on every screen and sheet, and the dial at the right, full size on Drive (`min(240, 0.66 × width, 0.31 × height)`) and 168 dp while a sheet is open. The dial is raised above STOP's bottom only as far as keeping 24 dp between the two demands (46 dp on a 360 × 780 phone, none from about 384 dp wide; `deck.ts`). On Connect the deck's place holds Scan and Connect instead. |

STOP fires on touch-down (`Contact`), answers TalkBack's activate, and buzzes for 20 ms (`Vibration`, also under reduced motion). The `main(size)` render prop returns the Joystick or AimDial for both sizes at the same tree position; both read their size from a ref, so a new size never rebuilds the gesture or ends the drag.

### Global notices

`ui/notices.ts` picks, from the snapshot alone, the one banner every screen shows under its top bar (`components/NoticeSlot.tsx`), highest priority first:

| # | When | Text (short) | Action | Severity |
|---|---|---|---|---|
| 1 | Reconnecting after a drop (ADR-024) | Connection lost. Reconnecting to BB-8… | Stop trying (disconnects) | warning |
| 2 | `lifted` (or reconnected with the map kept) | BB-8 was lifted. Put it on its home spot, facing the way it started. | **I'm at home** | danger |
| 3 | Autonomy ended by a failure or the brain loop (ADR-031) | BB-8 stopped driving itself: the phone fell behind. / Couldn't reach that spot. / Couldn't return home. | Dismiss | danger |
| 3b | Critical battery stopped autonomy or Patrol (new runtime notice) | Battery critical. BB-8 stopped driving itself. Charge it before the next run. | Dismiss | danger |
| 3c | Patrol reached its time limit (new runtime notice) | Patrol ended after its time limit. | Dismiss | warning |
| 4 | `lastError` (Bluetooth off, permissions, protocol errors; `format.ts`) | The error's message | Dismiss | danger |
| 5 | `sessionError` | Recording problem: … | Dismiss | warning |
| 6 | Localization `Lost` and not re-anchored since | BB-8 isn't sure where it is. Bring it home and tap I'm at home. | Dismiss | warning |
| 7 | Arrived home, spot estimated | Arrived home, but the spot is estimated. Check BB-8 is on it. | OK | success |
| 8 | Battery critical with nothing running | Battery critical. BB-8 won't drive itself until it's charged. | Dismiss | danger |
| 9 | Battery low, once per connection | Battery low. Charge BB-8 soon. | Dismiss | warning |

Dismissing an error banner clears only that error (`lastError` and `sessionError` have separate clears), so one banner never erases another unseen. Banners are sticky: a dismissed event never returns, a condition's banner returns when its cause clears and comes back, and starting a new mode retires the notice about how the last one ended. Dismissals live in `NoticeProvider` above every screen, so a banner dismissed on the Map stays dismissed on Drive. Danger and warning banners are assertive live regions. Screens never repeat these banners; toasts that only make sense over the map stay in `MapNotice`. The runtime holds every notice text in `AUTONOMY_NOTICE`.

### Drive

The Drive stage has fixed slots, so nothing shifts when something appears: the readings at the top (speed in the display size, this drive's distance beside it, each named under its value), the recording marks (**Bump**, **Corner**, **Slip**; they fire on contact) while recording, with the event count or "Corner marked" above them, and the **Top speed** segmented control (Slow 50, Medium 85, Fast 140; the numbers are not shown) just above the action row. When room runs short (a banner, a short window) the spacing, the "Top speed" name and the marks' line give way first; then the readings drop their names, then the values (`DriveScreen.tsx` `FITS`). The recording clock is in the status cluster. The action row is **Map**, **Aim** and **Record**; Record reads **Stop recording** while it runs. The three keys keep fixed widths (1 : 1 : 2), so no key moves when Record's label changes. Until BB-8 is aimed (Steer from Me), the notice slot shows the Aim hint "Up is the way BB-8 first faced. Aim it so up is away from you." and the Aim key has a cream outline. "Manual" is never shown. There is no speed trace on Drive: it is in Diagnostics.

**While BB-8 drives itself** the readings give their slot to a task card (`components/TaskCard.tsx`): the running mode (Patrolling, Exploring, Finding its place, Going to a spot, Returning home), one stop key named by what it does (Stop patrol, Stop exploring, Stop, Cancel, Stop going home), Phase 10's intent line (or a plain line per mode), the last autonomy cue for 4 s in cyan, and "Touch the dial to take over." Patrol starts from the Map; its stop key is on Drive too.

**Aiming**: the top bar reads "Aim BB-8" with no trailing button, the stage shows the instruction (its second line only with room) and the heading, the action row holds **Cancel** and **Set forward** (primary), and the top speed control hides. STOP stays.

### Map sheet

**Top bar.** "Map", the status cluster and `×`. No subtitle: the pose is on the canvas, and a lost position is a global banner.

**Stage = the canvas.** Pan, pinch, tap-to-go and long-press (see [Interaction](#interaction)). Over it, 12 dp in from its edges:

- **HUD card** (top left, `components/MapHud.tsx`), shown while `mode !== 'manual'`, and for 10 s after an arrival home with Phase 10. Lines: a status label with a cream running square (Exploring, Patrolling, Going to a spot, Returning home, Finding its place; after an arrival *Arrived home* with a cyan dot for evidence, amber for estimated); the intent line (`phase10.intentSummary`, else a plain sentence per mode: "Mapping the room by itself.", "Wandering and turning away from bumps.", "Heading to the spot you tapped.", …); the cue line in cyan for 4 s (`autonomyCue.text`); and, below 48 % confidence, "Unsure of its position (41%)" in the warning color. With Phase 10 the card is a button (`useTap`; `+` / `−` at the label's end): a tap unfolds "Position 74% sure", "2 zones left to see", "Next stop 0.86, 2.00 m", "Route home: direct / back along its trail" and "Home spot confirmed / estimated", and folds again. At most 216 dp wide.
- **Follow / Fit / More** (top right, `components/MapButtons.tsx`): one 72 dp column of three 48 dp gesture-handler taps. Follow is lit (cream) while following, on when the map opens; panning or Fit turns it off. Fit frames the robot and every mapped chunk inside the room the overlays leave (`MapCanvas fitInsets`), so nothing it fits sits under the buttons or the pose line.
- **Pose line** (bottom left, caption size, secondary): "84% sure · 1.20, −0.35 m · 92°". Confidence only when the mapper scores it; *Lost* in the danger color when SLAM is lost.
- **Map toasts** (`MapNotice`, a compact `Notice`, above the pose line, 2–3 s, never safety): Position set to home / recovered / corrected (> 10 cm jump), Arrived home, replies to taps ("BB-8 is already there", "No way to that spot", "Can't explore right now", "Can't patrol right now", "No way home", "Battery critical: charge BB-8 first", the last ones in warning), the long-press readout ("Wall: 77% chance of a wall, L +1.20"), and once per open on an empty map "Drive or tap Explore to start a map".
- **Questions** (Go anyway for an occupied or unexplored spot; Clear map) show as an info notice over the canvas bottom, in place of the toast and pose line, and their two answers borrow the action row (Cancel / Go anyway; Keep map / Clear map in the danger style). A lifted BB-8 drops a pending Go-anyway question; a tap off the Clear question is a no.

**Action row** (`components/StageActions.tsx`, the same place and spacing as Faceplate's row):

| State | Keys |
|---|---|
| Manual | **Explore** (primary) · **Patrol** · **Go home** |
| Exploring, following a wall, finding its place | **Stop exploring** (lit) · Go home |
| Patrolling | **Stop patrol** (lit) · Go home |
| Going to a spot | **Stop going there** (lit) · Go home |
| Returning home | **Stop going home** (lit) |
| A question | its two answers |

A key that cannot start (critical battery, no route) stays enabled and answers with a toast. Patrol starts here (runtime `startPatrol` / `stopPatrol`, unchanged).

**Map options** (More, `components/MapOptions.tsx`): a panel over the canvas only (top bar, action row and deck stay), closed by **Done** or Android's Back. *Room*: **Rooms ›** ("This map: Living room" / "This map is not saved") and **I'm at home** (re-anchor; also the lifted banner's action). *Drive* (only while BB-8 is not driving itself): **Tour** ("Drives around the floor it already mapped, then goes home."; ADR-050), which closes the panel and starts the tour, or says "Map some floor first, then tour" with nothing mapped; while it runs the HUD reads *Touring* and the lit key **Stop tour**, and **Go home** ends it by going home. *Show*: layer chips Path, Bumps, Grid, Frontiers, Cloud (only with SLAM particles), Guesses (only with Phase 10 hypotheses); all on when the sheet opens, not persisted. *Explore with*: Classic / RL (`PolicySwitch`, only when `rlAvailable`). **Clear map** (danger) asks in the action row. Predicted walls is a switch in Menu → Experimental (a runtime setting, not a map toggle).

### Rooms

Opened from Map options → Rooms; `‹ Map` and Android's Back return to the Map. Top bar subtitle "This map: {name}" / "This map is not saved". Rows: name, "4.8 × 5.6 m, saved Dec 12, 11:05 PM", and a cream *Current* mark on the room the live map belongs to. A row tap opens **Load · Rename · Delete** under it (the row turns raised); a second tap closes it. Action row: **Save** (primary, over the current room) with **Save as new**, or **Save room** when the map is not saved; a name field ("Name this room", placeholder "Room N", 40 characters) takes the stage top with Cancel / Save. **Rename** uses the same field with Cancel / Rename (`Runtime.renameRoom`: only the saved name changes, ADR-026). **Load** asks in place ("Load Kitchen?" + "Put BB-8 on Kitchen's home spot, facing the way it faced there. Its map replaces this one.") with Cancel / **BB-8 is at home**, and returns to the Map once loaded (ADR-026). **Delete** asks in place ("Delete Kitchen?" + "The map you see now stays.") with Cancel / Delete (danger). A save shows "Saved {name}" (success) for 3 s and `roomError` a warning, both at the top of the list. While `roomBusy` the action row's keys are disabled. Empty: "No saved rooms yet. Map a room, then save it here. …"

### Menu

**Disconnect asks in place** (a question under the list with Stay connected / Disconnect) only when something would be lost: while recording, or when the live map has a path and is not saved to a room (`room === null && mapPath.length > 0`). A saved room edited since is not detected (no runtime flag). Scrolling sheets use Pressables (`ListRow`, `ToggleRow`, `ChoiceTrack`, chips) so a scroll never fires them; `Segmented` (gesture-handler) is used only outside a scroll (Top speed, the Stats tabs). Firmware version is not shown: it is not in the runtime snapshot.

### Several fingers at once

React Native on Android sends every finger to the view the *first* finger touched (`JSTouchDispatcher`), so a `Pressable` or `onTouchStart` never hears a second finger while the first holds the joystick. Anything that must work while driving therefore has its own gesture-handler gesture: the joystick and aim dial (`fingerTracker`), STOP and the recording marks (`Contact`, on touch), and every `Button` and `Segmented` segment, the map buttons and the HUD card (`useTap`). Set `cancelsJSResponder: false` on all of them. TalkBack sends no touches, so each also needs an accessibility action (`activate`) or an `onPress`. A `Button` does not belong inside a long `ScrollView` (scrolling does not cancel it): use `ListRow` / `ToggleRow` there. The Connect list rows stay `Pressable` (they are in a scroll view).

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
3. Predicted walls (Phase 9, ADR-028): cells the map completer predicts at or above its threshold, as a faint fill with diagonal hatching in the wall color, never solid like confirmed walls. Drawn only while Menu → Experimental → **Predicted walls** is on; a new prediction arrives about every 2 s. Display only: the cells never block a route, and add no route cost while the model's real-room gate is pending.
4. Structure hypotheses (Phase 13B, Phase 10 autonomy only): the walls, doorways and wall gaps Phase 10 *guesses*, in lavender (`colors.guess`, used for nothing else), always at low opacity and never solid like a confirmed wall. Inferred walls are long dashes; a candidate doorway or wall gap is a faint dotted line across the passage; a doorway BB-8 has been through is a thin solid lavender link. Toggled with the **Guesses** chip in Map options, shown only while a Phase 10 status exists. Display only: hypotheses never change occupancy or block A* (doc 23). Paths rebuild only when the brain's hypotheses `revision` moves.
5. Frontiers (accent-colored points), toggleable.
6. Traversed trajectory (polyline with decreasing opacity).
7. Planned route (dotted line).
8. Collisions: points; coral = new obstacle, cream = known obstacle.
9. Particle cloud, toggleable and useful for understanding confidence.
10. Robot: true-size circle + heading arrow; halo grows with `spread`.
11. *Home* marker.

### Interaction

The controls around the canvas are in [Map sheet](#map-sheet). On the canvas itself:

- **Pan and pinch** (`react-native-gesture-handler` + Reanimated, `useMapCamera`). Panning turns **Follow** off.
- **Tap = go to.** A single tap converts the screen point through the inverse camera transform. A free cell starts `goTo` at once (or answers "BB-8 is already there" within 15 cm). An occupied or unexplored cell asks **Go anyway?** over the canvas bottom, with Cancel / Go anyway in the action row, without resizing the map or covering STOP. While lifted, a tap goes nowhere: the lifted banner already says what to do.
- **Long-press** a cell: a toast with its state, wall probability and log-odds (`L`), for diagnosis.
- **I'm at home** (Map options, or the lifted banner's action): the user confirms BB-8 is at home and the map re-anchors (doc 07 §5.5).
- **Classic / RL (Phase 9, `PolicySwitch`, ADR-028):** under *Explore with* in Map options, RL marked experimental. Classic is selected by default and the choice is not persisted. About 500 ms after the Map sheet opens, the runtime validates both bundled models once; the choice appears only when both load (trained, matching hash, shapes and versions) and the policy's manifest records `gates.sim: "passed"`, so untrained placeholders and a policy that did not beat classic Explore in the simulator keep it hidden (it is hidden in this release). RL stays an opt-in experiment until the real-session gate. Switching during an Explore restarts it the new way; a return home in progress finishes. The policy only picks high-level actions; the same speed, battery, Stop, and classical behavior protections remain active. If the model fails to load or a decision or prediction fails, exploration falls back to Classic at once and the reason shows in Menu → Experimental and Diagnostics.

### Phase 13B: the intent line, cues and decision diagnostics

The user should understand why BB-8 stops, where it is going and whether it is sure it arrived (guide §14). Everything below is read from `RuntimeSnapshot.phase10` (`Phase10Status`) and `RuntimeSnapshot.autonomyCue`; the UI computes nothing.

- **Intent line.** The Map's HUD card (and Drive's task card) leads with `phase10.intentSummary`, a short line the brain builds from its own state (`formatIntentSummary` in `brain/autonomy/Phase10Explore.ts`): *Exploring zone B*, *Tracing the walls of zone A*, *Crossing doorway*, *Investigating a possible doorway*, *Probing an unknown object*, *Looking for a reference* (low confidence or `RecoverLocalization`), *Returning home — ETA 24 s (saving time to return)*. Zones are lettered from home (A). The ETA is the last decision's conservative upper bound counted down, rounded to whole seconds: it never promises more precision than the planner has. A running recovery adds *· recovering (L2)*. After an arrival, with the wheel back in the user's hands, the card reads *Arrived home* for 10 s with its support (cyan dot: found by the walls; amber: estimated); otherwise it leaves the map in manual mode.
- **Cue line.** Under it, in cyan, for 4 s, the last cue BB-8 actually reacted to (`autonomyCue.text`, from the 13B gate in doc 10): *Entered another zone*, *Recognized a known place*, *I think I'm home*, *Arrived home*. A cue the gate kept quiet shows nothing.
- **Diagnostics → Smarter exploring (Phase 10)** adds the intent line, the recovery-ladder level, the **Return plan** (route mode, raw and upper ETA, time left and reserve, return reason) and **Last decision**: the top three kept candidates with score and components — info gain, travel cost (s), home cost (s), return margin (`remainingS − travel − home`, s) and risk (candidate uncertainty) — plus the first dropped candidate and why. Copied once per decision; no per-frame allocation.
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

- Large **STOP** octagon at the same place on every connected screen and sheet; it fires on touch-down, buzzes for 20 ms, and TalkBack reads it as "Stop BB-8".
- Safety notices are global: the same banner on Drive, the Map and every sheet, assertive for TalkBack when it is a warning or danger.
- Connection, battery and switch states shown with a word or a position, not color alone.
- Every control has an accessibility label in words; segments are radios, switches are switches, folded rows report expanded.
- Layouts survive font scale 1.3 and a 360 × 700 dp phone: the stage gives up room, never the action row or the deck.
- Sounds can be disabled.
- Keep the screen on while patrolling, recording, or mapping (`expo-keep-awake`).

## The joystick dial

BB-8 seen from above, in the middle of the dial: put a finger anywhere on the dial and drag the way it should go. Where the finger lands is the center; landing moves nothing. `components/Dial.tsx` draws it and `useFacing` turns it, from `headingDeg` and `frameDeg` ([doc 06](06-controller.md#manual-mode-joystick)).

- **The front is always marked:** the cream arc and nose, and the eye on BB-8 itself. The **blue dot is BB-8's back light**, where you see it on the robot.
- **The white square at the top is where pushing up goes.** It never moves while driving.
- **Steer from Me** (default, ADR-023): up is always the same way, and the front turns around the dial. Until BB-8 is aimed, up is the way it faced on connecting; the notice slot says so and the Aim key is outlined. This matches Sphero's own apps. Once aimed, with the optional **Follow my phone** on (off by default, ADR-025), up turns as the driver turns with the phone, so it keeps meaning away from them; the dial's frame turns with it while no finger is down.
- **Steer from BB-8:** the front is up whenever the dial is at rest. While dragging, BB-8 turns under the finger; on release its front turns back up.
- A coral disc behind BB-8 grows with the push.
- The face keeps only marks that mean something: the twelve 30° ticks and the white square at the top (both turn with the ring while aiming), the front arc and nose, BB-8's eye and its blue back light. The well is a flat `sunk` circle with a hairline rim; the decorative hexagons, the line to the nose and the 5° ticks are gone. The nose sits below the up square, so the two never touch when the front is up.
- The dial has two sizes, full on Drive and 168 dp under a sheet; a size change re-measures it without remounting, so a drag in progress and Patrol go on.
- **Aim** uses the same dial. It turns BB-8 by as much as the finger goes around, so touching it turns nothing. Only the ring turns: BB-8 is drawn as it should end up, with its blue light toward you.

Everything that moves is a Reanimated shared value; driving renders no React.

## Gamepad

A Bluetooth gamepad paired with the phone, such as a PS4 DualShock 4, drives BB-8 from the Drive screen (ADR-048). Pair it in Android's Bluetooth settings (hold **Share** and **PS** until the light bar flashes); Drive then shows **Gamepad** in the top bar, next to the battery status, and TalkBack reads the pad's name. The pad also drives while a sheet is open. Buttons use Android's standard positions, which a DualShock 4 matches on Android 10+.

| Control | Action |
|---|---|
| Left stick | Drive, like the dial: tilt sets the speed up to the Top speed. Release to stop. Touching it during Patrol or autonomy takes over, as the dial does. |
| Circle (red) | STOP, and cancels Patrol or autonomy. While aiming: Cancel. |
| Cross | Aim. While aiming: Set forward. The left stick turns BB-8 while aiming. |
| Triangle | Go home. |
| Square | Patrol on or off. |
| D-pad up / down | Next or previous Top speed (Slow, Medium, Fast). |

After Circle, Cross, Triangle or starting Patrol, let the stick come back to center before driving again, so a pushed stick cannot undo a STOP or take over the moment autonomy starts. BB-8 also stops when the pad disconnects, the app leaves the foreground, the Drive screen closes, or a pushed stick sends nothing for 5 s. The native side is the local module `app/modules/bb8-gamepad`; `runtime/gamepad.ts` holds the mapping and `ui/hooks/useGamepad.ts` connects them. An APK built without the module has no gamepad and nothing else changes.

## Visual direction: Quiet cockpit

The app is a dark cockpit console, after Star Wars, chosen by the user on 2026-12-10 (ADR-022) and redone on 2026-12-12 as the **Quiet cockpit** (ADR-049) because every screen read as saturated, cramped and full of buttons. The pinned rails, white pins, hexagons, two-pin keys and caps labels are retired; grouping is done by space. No Star Wars/Lucasfilm logos, fonts (Aurebesh included), or media (`AGENTS.md` rule 8). Tokens: `app/src/ui/theme.ts`; components: `app/src/ui/components/`. The design was checked against Anthropic's public `frontend-design` skill and two anti-slop checklists (rand/cc-polymath `anti-slop`, UIZZE `anti-ui-slop`): spend boldness in one place, structure must carry information, no invented controls or data.

**Principles.**

1. **One instrument, everything else quiet.** The dial and STOP are the only loud things on a screen.
2. **Read in a glance.** At most two numbers on Drive; words for state ("Patrolling"), not codes or pills. The default is not shown ("Manual" never is).
3. **State, not buttons.** A running mode says what is happening, with one way to end it. Rare actions live one tap away, in a sheet or Map options.
4. **Space groups; lines don't.** No boxes around groups, no cards in cards.
5. **Color is a signal.** If a color means nothing on an element, the element is neutral.

**Density budget** (a rule; if a design breaks it, something moves to a sheet):

| Surface | Max tap targets outside the dial and STOP |
|---|---|
| Drive at rest | 5 (Menu, Top speed as 1, Map, Aim, Record) |
| Drive while BB-8 drives itself | 6 (the task card's stop key) |
| Map | 6: Follow, Fit, More on the canvas and up to 3 keys in the action row, + the map itself (the menu of rarer things is Map options) |
| A sheet's first screen | 1 primary + as many rows as the content has; no button bars |

**Color: one meaning each.**

| Token | Hex | Means, and nothing else |
|---|---|---|
| `cream` | `#FCDFBD` | Measured values; whatever is selected, on or running; the primary action's fill |
| `cyan` | `#A9E6E6` | A good link or status; map walls |
| `coral` | `#F2485B` | Live signal (the push on the dial, the speed trace, bumps); drawing only, never text |
| `stop` (red) | `#DE1F2D` | STOP and the recording dot (white on it 4.84:1) |
| `tail` (blue) | `#4DA3FF` | BB-8's back light |
| `orange` | `#FF8A3D` | BB-8 itself, on the dial and the map |
| `guess` (lavender) | `#B8A4F0` | Map guesses (13B), never drawn like a confirmed wall |
| `warning` / `danger` | `#FFC27A` / `#FF7585` | Needs attention soon / failed or unsafe (notices, text) |

Surfaces get lighter as they rise: `sunk` `#111013` (the dial well, the map), `ground` `#19181C` (the screen), `raised` `#222126`, `raisedHigh` `#2C2B31` (pressed). No shadows, no gradients on UI surfaces; only lights glow (BB-8's LED and back light on the dial). Text is `textPrimary` (15.2:1 on ground) and `textSecondary` (7.4:1); `textDisabled` is for inactive controls only. Outlines use `stroke` (3.6:1, enough for a component boundary); `hairline` only divides long lists. Never color alone: a battery, a switch or a connection always also has a word or a position.

**Shape encodes kind.** Surfaces, sheets, notices and list rows are square; things you press have a 4 dp radius (a selected segment 2 dp); physically round things (the dial well, BB-8, status dots) are circles; STOP alone is an octagon. A rounded corner says "this can be pressed". Strokes are 1 dp; 2 dp only for a selected or suggested outline (the cream outline on a suggested key) and focus.

**Type.** Exo 2 only, one family name per weight (400, 500, 600): never set `fontWeight`. Sentence case everywhere; caps only for the word STOP. Left-aligned, centered only inside a control and the dial. Labels sit **under** their values. Changing numbers use tabular figures (`fontVariant: ['tabular-nums']`), never a monospace face. Exo 2 has no `← → ✓ ●`: use `‹ › × − +` or a drawn mark. Styles (`components/Type.tsx`, `type` in `theme.ts`):

| Style | Size / line (sp) | Use |
|---|---|---|
| `Display` | 40 / 44 | Drive's speed |
| `Reading` | 28 / 32 | Secondary readings, Stats figures |
| `Title` | 22 / 28 | Screen and sheet titles |
| `Heading` | 17 / 24 | Section headings, the Drive top bar's name |
| `Body` | 15 / 22 | Sentences, row titles, notices (button labels 15 / 20 medium) |
| `Label` | 13 / 18 medium | The name of a value, under it |
| `Small` | 13 / 18 | Row descriptions, meta lines |
| `Caption` | 12 / 16 | Units, the pose line; nothing smaller exists |

Large text: `maxFontSizeMultiplier` 1.3 for body and small, 1.2 for labels, buttons and headings, 1.15 for readings; the stage gives up room at 1.3×, the action row and the deck never do.

**Spacing.** A 4 dp base: `xxs` 2 (value to unit), `xs` 4 (label to value), `sm` 8 (related items, keys in a row), `md` 16 (inside a group), `lg` 24 (between groups), `xl` 32 (between zones), `xxl` 48 (top of an empty state). `EDGE` = 20 dp margins, a 320 dp column on a 360 dp phone; wider than 480 dp is centered. Targets are at least 48 × 48 dp, 8 dp apart, with 24 dp between anything and STOP.

**Components.** `Button` (primary cream fill, at most one per screen; secondary outlined; quiet; danger only to confirm a destructive question), `Segmented`, `ToggleRow`, `ListRow`, `SectionHeading`, `Notice` (severity tint, 3 dp left bar, words, one action), `StatusChip`, `EmptyState` (what is empty and how to fill it, left-aligned), `TopBar`, `StopButton`. Errors say what happened and what to do, with no apology; an action keeps one name everywhere (**Go home** on the key, *Returning home* while it runs).

**Readouts mean something.** Do not add dials, meters, codes or "tips" that show no data. Internal numbers (speed caps, log-odds, voltages, coordinates to two decimals) belong in Diagnostics, Map options or a long-press.

**Motion.** Only in answer to a person, short, on the UI thread, never blocking touch, and 0 ms when Android asks for reduced motion (`hooks/reducedMotion.ts`). Today: STOP's press scale (0.96 in 90 ms) and the dial's turn (250 ms; instant under reduced motion, it is information). The only motion nobody triggered is the Connect scope's sweep while scanning (2 s a turn; none under reduced motion, the status line says "Scanning nearby…"). Tokens for sheet and notice entrances and the segment slide exist (`motion` in `theme.ts`) but are not used yet. No entrance choreography, staggered lists, bounces or blinking (the recording dot does not blink). STOP's vibration is feedback, not motion, and stays on.

See [Screens](#screens) for navigation.
