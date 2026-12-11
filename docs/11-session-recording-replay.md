# 11 — Recording, replay, and simulator

Testing with the robot is slow and there is no known "ground truth." The project therefore relies on three offline tools (ADR-010):

1. **Record** every real session on the phone.
2. **Replay** those sessions on Linux against the current brain code.
3. Use a **simulator** to generate synthetic sessions with a known ground-truth map.

## 1. Session format (NDJSON, version 1)

One file per session: `recordings/<YYYYMMDD-HHMMSS>-<roomId|manual>.ndjson`. One line = one JSON object. Every line has `t` (ms since recording start, monotonic phone clock) and `k` (type). The header may include the wall-clock `startedAtMs` and a user `label`. Room and unavailable metadata can be null in manual sessions.

### Header (first line)

```json
{"t":0,"k":"header","format":"bb8-session","version":1,
 "app":{"version":"0.1.0","commit":"abc123"},
 "device":{"name":"BB-1A2B","firmware":{"…":"get versions response"},
           "batteryStart":{"state":2,"voltageRaw":0}},
 "phone":{"model":"…","android":"…"},
 "room":{"id":"living","startedAtHome":true},
 "config":{"streaming":{"N":40,"M":1,"mask":"0x0001E000","mask2":"0x0D800000"},
           "collision":{"meth":1,"xt":50,"xspd":70,"yt":50,"yspd":70,"dead":30},
           "brainParams":{"…":"…"}},
 "ml":{"mapCompleter":{"modelId":null,"modelVersion":null,"weightsSha256":null},
       "exploration":{"policy":"classic","modelId":null,"modelVersion":null,"weightsSha256":null}},
 "seed":12345}
```

`ml` (Phase 9) is filled at recording start: `mapCompleter` names the map completer when the Predicted walls overlay is on or RL is selected; `exploration.policy` is `classic` or `rl`, with the policy's model fields when RL is selected. A model is loaded only when first used, so a recording that starts before that has nulls and an `ml` `loaded` line later.

### Line types

| `k` | Fields | Source |
|---|---|---|
| `rx` | `hex` (BLE notification bytes exactly as received) | transport |
| `tx` | `hex` (complete packet sent) | controller |
| `sample` | `x`, `y` (cm), `vx`, `vy` (mm/s), `yaw` (°), `ax`, `ay`, `az` (g) | controller (decoded) |
| `collision` | `ax`, `ay`, `az`, `axis`, `magX`, `magY`, `speed`, `robotTs` | controller |
| `cmd` | `kind`, `speed`, `heading`, `source` (`joystick`/`brain`/`animation`) | runtime |
| `intent` | `kind`, … (`goTo`, `explore`, `stop`, `saveRoom`, `loadRoom`, `deleteRoom`, `setExpression`, `playSound`, `playGesture`, `cancelGesture`; Phase 9: `setPredictedWalls` with `on`, `setExplorePolicy` with `policy`, and `startExplore` with the `policy` it ran, `classic` or `rl`) | UI |
| `brain` | `pose`, `spread`, `mode`, `events` (2 Hz for samples; immediate on collision or re-anchor. Baseline spread is 0.) | runtime |
| `power` | `state`, `voltage` | controller |
| `diag` | `what`, `detail` (`room-loaded` names the room a map was loaded from; `sound`, `audio-error` and `animation-canceled` come from personality; Phase 9: `ml-unavailable` with the model and error, `ml-predictions-off` and `rl-fallback` with the reason) | any layer |
| `mark` | `label` (user's manual marks, e.g. "hit the chair") | UI |
| `reanchor` | `source` (`button`/`returnHome`) | UI / runtime |
| `behavior` | `name` (active behavior change; indicates which collisions happened during wall following or an animation, named `animation:<gesture>` or `animation:<gesture>:still`) | runtime |
| `ml` | `event` (`loaded`: a model loaded and validated, the first time it is used in this app run; `decision`: one RL Explore decision), `modelId`, `modelVersion`, `weightsSha256`, `featureVersion`; `actionSetVersion` (`"1"` for the policy, else `null`), `policy` (`rl` on decisions, else `null`), `action` (action name on decisions, else `null`) | runtime (Phase 9) |
| `footer` | `reason` (`user`, `disconnect`, `error`), optional `eventCount` (excludes header/footer), optional `stats` (`SessionStats`: duration, active drive time, distance, speeds, area, collisions, marks, modes, battery, samples, BLE gaps) | runtime |

**Rule:** `rx` and `tx` are the source of truth. `sample` and `collision` are conveniences: they can always be regenerated from `rx` using the current `protocol/`. If the parser changes, replay uses `rx`.

### Versioning

- Compatible changes (new optional fields): keep the same version.
- Incompatible changes: increment `version` and add a converter in `tools/` for old sessions.
- The TypeScript type for the format lives in `app/src/recorder/schema.ts` and is shared by the app and tools.

### Expected size

~10 `rx` lines per second × ~80 bytes per line ≈ 1 KB/s ≈ 3.6 MB per hour. Acceptable. Files can be compressed when exported.

### Writing on the phone

- Use the object-oriented `expo-file-system` API (current since Expo SDK 54; do not use `expo-file-system/legacy`): `new File(Paths.document, 'recordings', name)`.
- `File.write()` replaces the entire file. The runtime opens a `FileHandle` on a new file using `file.open(FileMode.WriteOnly)`. It flushes about once a second through the injected writer. In SDK 58, `writeBytes` is asynchronous, so the recorder serializes writes to keep the handle's advancing offset in order. At stop, it awaits the final block containing the `footer` before closing the handle.
- If the app dies, at most the last second is lost; the file has no `footer`, which replay accepts.

### Retrieving sessions from the phone

`Paths.document` is app-private storage (`/data/user/0/<package>/files/`); direct `adb pull` fails without root.

- Older recordings without `footer.stats` (or cut short without a footer) are summarized once on demand by `SessionStorage` using `parseSessionStats` and cached in `recordings/stats-cache.json` (keyed by filename and byte size) so historical and per-session stats load quickly without re-parsing every NDJSON file.
- **Share** on the Stats → Sessions screen (using `expo-sharing`): normal option.
- With a development build (debuggable), over USB:
  ```bash
  adb exec-out run-as <package> tar -cf - files/recordings | tar -xf - -C ./
  ```
  Verify the exact path in Phase 2 and correct this doc if needed (Q14).

## 2. Replay

Command-line tool in `tools/replay/` (Bun + TypeScript, runs the same code from `app/src/`).

```
bun run replay -- recordings/20261215-1830-living.ndjson \
  [--mapper slam|baseline] [--from-rx] [--seed 12345] [--params params.json] \
  [--out out/] [--metrics] [--truth path] [--snapshot-check]
```

It:

1. Reads the file; with `--from-rx`, decodes everything again from the raw bytes.
2. Feeds events to `Brain` in order and at their simulated times (without waiting).
3. Writes to `out/`:
   - `map.png` (final map from the best particle),
   - `trajectory.csv`,
   - `summary.md` (duration, collisions, resampling, maximum spread, events),
   - `frames.ndjson` (subsampled brain state: pose, particles, changed chunks) for the viewer,
   - when using the simulator, `metrics.json` (ATE, precision/recall, calibration; always also for the baseline, doc 07 §12–13).
4. With `--snapshot-check`, compares the map to the approved one in `recordings/snapshots/` and fails if they differ.

Phase 5 replay defaults to `--mapper slam` (`ParticleFilter`), with `--mapper baseline` available for `BaselineMapper`. It writes `snapshot.json` as a deterministic full-map export; to approve a baseline regression snapshot, copy it to `recordings/snapshots/<session-stem>.json`. `bun run check:replay` checks every `recordings/regression/*.ndjson` against baseline snapshots; it reports and succeeds when that directory has no sessions. Replay loads a sibling `truth.json` automatically (override with `--truth <path>`). With truth, `metrics.json` always includes **both** `baseline` and `slam`: ATE RMSE in meters in the fixed home frame (`ateRmseM`, plus posterior-mean `meanAteRmseM` for SLAM), occupancy precision/recall on confident cells (`|L| > 1`) against the truth grid dilated by one cell, and SLAM `calibration` (fraction of matched samples with position error `< 2 × spread.posM`), `meanSpreadPosM`, and `maxSpreadPosM`. A null score means there were no eligible samples or cells.

### Viewer inputs (`frames.ndjson` and `truth.json`)

`frames.ndjson` starts with a `meta` row (`version: 1`, `seed`, `roomId`, `res`, `chunkSize`, `intervalMs`, `palette`). The palette is an RGBA lookup table indexed by `q - palette.minQ`. Each `frame` row has `t` in ms, `pose` and `rawPose` as `{x,y,theta}` in m/rad, `mode`, and `fullRefresh`. Clear the chunk cache on `fullRefresh`; otherwise merge `chunks` by `(cx,cy)` and `rev`. Each chunk's `q` is a row-major 16 × 16 array with `L = q / 16`. `collisions`, `events` and `marks` contain only the items since the preceding frame. For SLAM replays, each frame also carries interleaved `particles` (`x,y,w` triples), `spread: { posM, angRad }`, and `confidence` (`0..1`), which are omitted by the baseline. Phase 6 autonomy replays also carry optional `plannedRoute` (`[x,y][]`) and `frontiers` (`[x,y][]`) when present. `rawPose` does not reset at re-anchor.

`truth.json` v1 has `world`, `seed`, `home`, `bounds`, `obstacles`, `grid`, and `trajectory`. Geometry and `{t,x,y,theta}` trajectory points are already in the map frame, with home `(0, 0, π/2)`. `bounds` is an array of `[x,y]` pairs; rotated rectangles are exported as polygons. `grid` provides `res`, `minI`, `minJ`, `width`, `height`, and row-major `cells` (`0` free, `1` solid; Y increases with row index).

To view an animated replay, use the HTML viewer (§4).

**Determinism:** same session + same seed + same parameters = bit-for-bit same result. This is a requirement; if it fails, there is a hidden `Math.random()` or `Date.now()` in pure code.

## 3. Simulator

Code in `app/src/sim/` (pure, used by `SimTransport` and tools) with CLI in `tools/sim/`.

```sh
bun run sim -- --world box-center --seed 1 --duration 45 --out out/box-center
bun run replay -- out/box-center/box-center.ndjson --from-rx --out out/box-center/replay
```

Phase 3–6 simulator defaults to Patrol (`--behavior patrol|explore|goto`, with `--target x,y` for `goto`). It logs raw RX by default (use `--no-rx` for decoded events only). `bun run check:sim` runs all six Patrol worlds with seeds 1 through 5 (verifying simulator/mapper determinism and decoded-vs-RX parity for both baseline and SLAM) plus a Phase 6 autonomy smoke check (chair-leg exit, `GoTo` arrival, navigation overlays, decoded/RX parity). `bun tools/checkSim.ts --exit-check` runs the doc 07 §12 SLAM exit suite (`box-center`, `l-shape`, `cluttered`, 20 seeds each), and `bun tools/checkSim.ts --autonomy` runs the full doc 08 §7 autonomy benchmark (`Explore` across 5 rooms, 100-seed `GoTo`, chair-leg `WallFollow`, and known-obstacle contact counts).

### World

- Room defined in JSON: outer polygon + obstacles (rectangles, circles, polygons).
- Included test scenarios: `empty-3x3`, `box-center`, `l-shape`, `corridor`, `symmetric-square`, `cluttered`.

```json
{"name":"box-center","bounds":[[0,0],[3,0],[3,3],[0,3]],
 "obstacles":[{"type":"rect","x":1.3,"y":1.3,"w":0.4,"h":0.4}],
 "home":{"x":0.1,"y":0.1,"headingDeg":0}}
```

### Simulated robot

- Disc of radius `r_robot`, unicycle kinematics: velocity ← `speed` × `k_speed` (with limited acceleration), heading ← `heading` with limited turn rate.
- **Collisions:** disc–obstacle intersection; on collision, the robot stops against the surface, and a `collision` is emitted with acceleration in the normal direction (using the sign confirmed when resolving Q5 in doc 15) and `dead time`.
- **Simulated locator with error:** integrates movement with scale `(1 + e_s)`, turn bias `e_ω`, Gaussian noise, extra **slip** when pushing against a wall (locator continues to advance slightly even if the robot does not move), short **bounce** after a collision, and **1 cm quantization** (integers, like the real robot).
- **Simulated yaw** uses the same `YAW_SIGN` as confirmed on the real robot (doc 07 §2.1).
- **Head (optional):** mild false collisions at a configurable rate, to test robustness (doc 03).
- **Streaming:** emits `sample` at the configured frequency; can optionally generate real `rx` packets using `protocol/` to test the parser too.
- Seed all randomness.

### Integration

- `SimTransport` (doc 05) connects the real controller to the simulator for controller tests and running the full runtime in Bun without a robot.
- The CLI can run complete behaviors (`Explore`, `GoTo`) in accelerated time and produce NDJSON sessions with the same format as real sessions, plus a `truth.json` file with the ground-truth trajectory and map.

### Calibrating the simulator with real data

In Phase 2, measure real drift (doc 03), including some `Patrol` sessions. Use those numbers as simulator error parameters so its sessions resemble real ones. Repeat if the floor changes.

## 4. HTML viewer (`tools/viewer/`)

Replaces the web UI (ADR-015). A static page, with no framework or heavy dependencies, that opens in any Linux browser.

- **Use:** open `tools/viewer/index.html` from disk; it needs no server, build, or network.
- **Input:** drag in or open any of: a replay's `frames.ndjson` and `metrics.json`, the simulator's `truth.json`, and an `.ndjson` session. It recognizes each by its contents, not its name. A session alone shows the locator path and collisions but no map. After running replay again, **Reload** keeps the time and the view.
- **Drawing** in 2D `<canvas>`: map (the palette in `frames.ndjson`), raw locator trajectory, estimated trajectory, planned route (`R`, violet dashed line + target crosshair), frontiers (`T`, violet squares), collisions (new/known), marks, weight-scaled particle cloud, robot uncertainty halo (`2 × spread.posM`, toggled with layer 9), overlaid ground-truth room and path, side-by-side Baseline vs SLAM `metrics.json` table (ATE, Mean ATE, precision, recall, calibration, mean/max spread), and sidebar spread/confidence readouts. Wall segments are not in `frames.ndjson` yet.
- **Controls:** play/pause (Space), one frame (←/→, ten with Shift), start and end (Home/End), timeline, speed, layers (1–9), zoom (wheel, +/−), pan (drag), fit (0), follow the robot (F), click a cell to view its L, click an event to jump to it.
- **No logic of its own:** it only draws what replay or simulator produced. If the viewer needs data, add it to `frames.ndjson`; do not recalculate it in the viewer.
- It can be bundled into one file with `bun build` if reusing types from `app/src/recorder/schema.ts` is useful.

## 5. Synthetic ML datasets and evaluation (Phase 9)

- 9A training data is generated offline by `tools/ml/map-completion/generate.ts` with the TypeScript simulator (`app/src/sim/`), procedural rooms (`tools/ml/common/rooms.ts`) and the live `BaselineMapper` (ADR-028): robot-centered 64 × 64 map crops, simulator truth targets and a scored-cell mask, in `bb8-ml-mapcomp-dataset` v1 shards under `tools/ml/data/` (git-ignored). Train, validation and test are split by layout seed, so no room geometry crosses splits. Exact shapes, channels and labels are in doc 18.
- Each shard header records the format and feature versions, split, sampler parameters, and per sample the layout seed, category, episode seed and time. Large generated datasets stay out of the app package, recordings and the regression fixtures.
- 9A is evaluated with `tools/ml/map-completion/evaluate.ts` (precision, recall and invented-wall rate with one-cell tolerance against the line extrapolator); 9B with `tools/ml/rl/evaluate.ts` (wall coverage per minute and per collision, ATE, final coverage and return home against classic `Explore`), both on `BaselineMapper`. `bun run check:sim` does not evaluate models.
- Model ID/version/hash and policy go in the session header and `ml` lines, so a replay identifies the exact artifact and every RL decision. Replay recorded real sessions for regression and to compare alternating Classic/RL runs; real sessions are evaluation only, never training data. Ground truth in a real room needs a manually surveyed reference map (doc 18).
- A model that does not beat its classical alternative on held-out simulation and real-session evaluation stays inactive. See the gates in doc 18.
