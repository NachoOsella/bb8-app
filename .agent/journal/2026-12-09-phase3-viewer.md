# Session 2026-12-09: HTML map and replay viewer

## Task

Build the static map and replay viewer in `tools/viewer/` (doc 11 §4, ADR-015).

## Changes

- `tools/viewer/index.html`: one offline file in the Ceramic style. It draws `frames.ndjson`, `truth.json`, `metrics.json`, or a session alone, and computes no map, pose, or score.
- Backward seeking starts from a checkpoint every 100 frames. A checkpoint copies chunk references, so it costs almost nothing.
- Doc 11 §4 lists the inputs and controls.

## Verification

Throwaway checks in headless Brave over `file://`, on box-center (seed 1) and l-shape (seed 2, 90 s; its room is rotated and asymmetric, so a flipped axis shows):

- Every map cell's pixel matched `snapshot.json` and `map.png` at three zooms. Every truth cell matched the drawn grid and the room outline.
- Map contents at every frame, going backward and at random, matched an independent pass over the file, and 60 frames matched pixel for pixel.
- Mouse, wheel, keyboard, timeline, reload, drop, broken files, and synthetic particles, marks, and full refreshes worked with no page errors.

## Not verified

- Firefox, and recordings from the real robot.

## Next steps

1. Palette deadband lowered from `|L| ≤ 0.5` to `|L| ≤ 0.15` (saturating at `|L| = 2.0`) in `app/src/shared/mapPalette.ts` and the viewer fallback so single-pass free cells (`L = -0.375`) are visibly lighter than unknown.
2. Validate with real Phase 2 BB-8 recordings once captured on phone.
