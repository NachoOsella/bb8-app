---
name: map-rendering
description: Render the occupancy map and its layers (robot, particles, trajectory, route, frontiers, collisions) in the Android app with React Native Skia (snapshots with chunks by revision and fullRefresh, zoom, tap-to-go, I'm-at-home button), and in the Linux HTML viewer (tools/viewer). Use when working on app/src/ui/components/MapCanvas, any map visualization, or the viewer.
metadata:
  project: bb8-app
  docs: docs/09-map-ui.md, docs/11-session-recording-replay.md §4
---

# Map rendering

Design is in [`docs/09-map-ui.md`](../../../docs/09-map-ui.md), and the viewer is in doc 11 §4.

## In the app (Phase 4)

1. **Package depends on the phone:** Vulkan → `react-native-skia` 3.x; no Vulkan → `@shopify/react-native-skia` 2.x. Verify and record this in doc 03 before installing.
2. The UI reads only `RuntimeSnapshot`. Chunks arrive as **copies with `revision`**; on `fullRefresh`, discard the entire cache (the source particle changed).
3. One 16 × 16 px RGBA image per chunk, cached by `key` + `revision` and disposed of when replaced (doc 09, "As built"); nearest-neighbor filtering inside a `Group` with the camera transform.
4. No React component per cell. Redraw at snapshot frequency; camera gestures use Reanimated. Buttons that must work while a finger drives use `useTap` or `Contact`, not `Pressable` (doc 09, "Several fingers at once").
5. Tap → screen-to-world using the inverse camera transform → `intent goTo`. "I'm at home" button → `intent reanchor`.
6. Animate pose between snapshots (~300 ms); warn if the jump is > 10 cm.

## Palette (shared with the viewer)

`p = 1 / (1 + e^(−L))`: `|L| ≤ 0.15` medium neutral (`#C2BDB1`); free is light (`#F4F1EA`); occupied is dark (`#1D1C19`); continuous interpolation saturating at `|L| = 2.0` so single-pass free cells (`L = −0.375`) are visibly lighter than unknown. Defined in `app/src/shared/mapPalette.ts` and embedded in `frames.ndjson`.

## In the viewer (`tools/viewer/`)

- Canvas 2D, no framework. Only draw what comes in `frames.ndjson`, the session, and `truth.json`; do not recalculate anything.
- Toggleable layers, timeline, overlaid ground-truth map.

## Validation

No automated tests (doc 12). On the phone: the joystick does not lag while the map updates; tapping a known point sends the robot there (manual test).
