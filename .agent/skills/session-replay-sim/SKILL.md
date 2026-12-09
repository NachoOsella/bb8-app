---
name: session-replay-sim
description: Record NDJSON sessions, replay them on Linux with the replay CLI, calculate metrics, maintain regression snapshots, and use or extend the room and BB-8 simulator (locator drift, collisions). Use when working on app/src/recorder/, app/src/sim/, tools/replay/, tools/sim/, or analyzing a recorded session.
metadata:
  project: bb8-app
  docs: docs/11-session-recording-replay.md
---

# Recording, replay, and simulator

Format and tools are in [`docs/11-session-recording-replay.md`](../../../docs/11-session-recording-replay.md).

## Rules

1. **`rx`/`tx` are the source of truth.** Decoded data (`sample`, `collision`) is a convenience and can be regenerated with `--from-rx`.
2. **Version the format.** A new optional field keeps the same version. An incompatible change requires `version + 1` and a converter in `tools/`.
3. The format type lives in `app/src/recorder/schema.ts` and is shared by the app and tools.
4. **Record with `FileHandle`** (new `expo-file-system` API): `File.write()` replaces the file, it does not append. Write in blocks of ~1 s.
5. **Viewer:** `tools/viewer/` only draws what replay produces (`frames.ndjson`) or the simulator produces (`truth.json`); it does not recalculate anything.
6. **Determinism:** if two replays with the same seed differ, there is a hidden randomness or clock bug.

## Analyzing a session (typical task)

1. `npm run replay -- recordings/<file>.ndjson --from-rx --out out/<file>/`
2. Read `summary.md`: duration, collisions, resampling, maximum spread, events.
3. Open the session and `frames.ndjson` in the viewer (`tools/viewer/`); inspect `map.png` and `trajectory.csv`.
4. Look for anomalies:
   - gaps in `rx` > 500 ms (BLE interruptions);
   - collisions with `speed` ≈ 0 or very close together (false positives);
   - large locator jumps between samples;
   - user `mark` entries and what was happening at that moment.
5. Report findings without changing code, unless the task asks for it.

## Adding a regression session

1. Copy the session to `recordings/regression/` (no personal data in `mark`).
2. Generate and review the snapshot: `npm run replay -- <file> --out recordings/snapshots/<name>/`.
3. Inspect the map and record in the journal why it was approved.

## Extending the simulator

- Add scenarios in JSON (format in doc 11 §3).
- Every simulated locator error must have a parameter and a seed.
- The simulated locator quantizes to 1 cm, bounces after collisions, and uses the same `YAW_SIGN` as the real robot.
- If the collision or error model changes, recalibrate using real measurements from doc 03 (including some Patrol sessions) and record the values.
- A new scenario must include its success criterion (doc 07 §12 or doc 08 §7).
