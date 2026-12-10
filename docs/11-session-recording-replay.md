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
           "collision":{"meth":1,"xt":90,"xspd":130,"yt":90,"yspd":130,"dead":30},
           "brainParams":{"…":"…"}},
 "ml":{"mapCompleter":{"modelId":null,"modelVersion":null,"weightsSha256":null},
       "exploration":{"policy":"classic","modelId":null,"modelVersion":null,"weightsSha256":null}},
 "seed":12345}
```

### Line types

| `k` | Fields | Source |
|---|---|---|
| `rx` | `hex` (BLE notification bytes exactly as received) | transport |
| `tx` | `hex` (complete packet sent) | controller |
| `sample` | `x`, `y` (cm), `vx`, `vy` (mm/s), `yaw` (°), `ax`, `ay`, `az` (g) | controller (decoded) |
| `collision` | `ax`, `ay`, `az`, `axis`, `magX`, `magY`, `speed`, `robotTs` | controller |
| `cmd` | `kind`, `speed`, `heading`, `source` (`joystick`/`brain`/`animation`) | runtime |
| `intent` | `kind`, … (`goTo`, `explore`, `stop`) | UI |
| `brain` | `pose`, `spread`, `mode`, `events` (subsampled to 2 Hz) | runtime |
| `power` | `state`, `voltage` | controller |
| `diag` | `what`, `detail` | any layer |
| `mark` | `label` (user's manual marks, e.g. "hit the chair") | UI |
| `reanchor` | `source` (`button`/`returnHome`) | UI / runtime |
| `behavior` | `name` (active behavior change; indicates which collisions happened during wall following or an animation) | runtime |
| `ml` | `modelId`, `modelVersion`, `weightsSha256`, `featureVersion`, `actionSetVersion`, selected `policy`/`action` | brain / runtime (Phase 9) |
| `footer` | `reason` (`user`, `disconnect`, `error`), optional `eventCount` (excludes header/footer) | runtime |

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

- **Share** on the Sessions screen (using `expo-sharing`): normal option.
- With a development build (debuggable), over USB:
  ```bash
  adb exec-out run-as <package> tar -cf - files/recordings | tar -xf - -C ./
  ```
  Verify the exact path in Phase 2 and correct this doc if needed (Q14).

## 2. Replay

Command-line tool in `tools/replay/` (Bun + TypeScript, runs the same code from `app/src/`).

```
bun run replay -- recordings/20261215-1830-living.ndjson \
  [--from-rx] [--seed 12345] [--params params.json] \
  [--out out/] [--metrics] [--snapshot-check]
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

`bun run check:replay` replays every session in `recordings/regression/` with `--snapshot-check`.

To view an animated replay, use the HTML viewer (§4).

**Determinism:** same session + same seed + same parameters = bit-for-bit same result. This is a requirement; if it fails, there is a hidden `Math.random()` or `Date.now()` in pure code.

## 3. Simulator

Code in `app/src/sim/` (pure, used by `SimTransport` and tools) with CLI in `tools/sim/`. `bun run check:sim` runs scenarios with multiple seeds and compares against criteria in docs 07 §12 and 08 §7.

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

- **Input:** drag in files: an `.ndjson` session, a replay `frames.ndjson` and, if from the simulator, `truth.json`.
- **Drawing** in 2D `<canvas>`: map (same palette as the app), raw locator trajectory, estimated trajectory, collisions (new/known), wall segments, particle cloud, overlaid ground-truth map with transparency.
- **Controls:** play/pause, timeline, speed, toggleable layers, zoom and pan, click a cell to view its L.
- **No logic of its own:** it only draws what replay or simulator produced. If the viewer needs data, add it to `frames.ndjson`; do not recalculate it in the viewer.
- It can be bundled into one file with `bun build` if reusing types from `app/src/recorder/schema.ts` is useful.

## 5. Synthetic ML datasets and evaluation (Phase 9)

- Generate 9A training pairs offline under `tools/ml/map-completion/` using the TypeScript simulator (`app/src/sim/`) and project SLAM: sparse/noisy map crops plus simulator ground-truth occupancy crops. Training data is synthetic only. Split by room geometry/layout before generating train, validation, and held-out test episodes; do not leak the same base layout across splits. Exact shapes, channels, and labels are in doc 18.
- Store dataset manifests with schema/feature versions, room-layout ID, simulator/SLAM revisions, noise parameters, split, and deterministic seed. Keep large generated datasets out of the app package and do not check them into recordings or the default regression fixture set.
- Use simulator `truth.json` and `bun run check:sim` to evaluate 9A precision, recall, and invented-wall false positives, and 9B wall coverage per minute/collision and ATE against Classic `Explore`. Use the full SLAM (N = 150) for final policy evaluation; lower particle counts are only for PPO training rollouts.
- Record model ID/version/hash and policy in the session header and `ml` lines so replays identify the exact inference artifact and decisions. Replay recorded real sessions for regression and compare alternating Classic/RL runs; real sessions are evaluation only for the 9A model, not training data. Ground-truth comparison in a real room requires a manually surveyed reference map (doc 18).
- A model that does not beat its classical alternative on held-out simulation and real-session evaluation remains disabled. See the quantitative gates in doc 18.
