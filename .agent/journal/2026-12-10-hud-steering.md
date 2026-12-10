# Session 2026-12-10: HUD redesign and steering from BB-8's front

## Task

The user could never tell which way BB-8's front was, asked for a control that rotates with the robot, and for a full Star Wars redesign from a reference image.

## Changes

- `controller/`, `runtime/`: joystick frame (`steering`, `frameDeg`, `headingDeg`, `aligned`), `Set heading 0` at connect, aiming without `Set heading`, and the tail light on by default. One critical test: the frame turns the heading, across north.
- `ui/`: the **HUD** look replaces Ceramic. New `Dial`, `Scope`, `SpeedTrace`, `SteeringSwitch`, `RecordingPanel`, `Hex`, `HexButton`, `Rail`, `Type`; removed `Seam`, `Cap`, `Disc`, `Melt`, `LivePanel`, `Tuner`. Exo 2 in `assets/fonts/`, loaded by `expo-font`.
- `shared/mapPalette.ts` takes its colors as a parameter: the app's map is dark, the replay images and the HTML viewer keep the light one.
- **Old bug fixed:** the map freed chunk images that the camera's UI-thread redraw was still drawing. It threw on every chunk revision in the browser, before and after the redesign.
- ADR-022; docs 03, 04, 06, 09; `docs/manual-tests/hud-steering.md`.

## Verification

- Typecheck, lint, 19 tests, `check:sim` (30/30), and an Android export pass.
- In headless Brave, with the real runtime and controller against `SimTransport`, at 393 × 873 and 360 × 640: all screens; pushes in both steering modes against the `roll` headings actually sent; STOP with a second finger while the joystick is held; aiming sends no `Set heading`; no Skia errors with the map open for 5 s of Patrol.

## Not verified

- Anything on the phone or the robot. In particular step 3 of the manual test: that `Set heading 0` at connect leaves BB-8's **physical** front as heading 0.

## Notes

- To see the app on a PC: copy `app/` to a scratch folder, add `react-native-web` and `react-dom`, make `createRuntime` use `SimTransport`, start it through `LoadSkiaWeb`, and `expo export --platform web`. Not part of the repo (ADR-015).
- Another session was committing Phase 6 to `main` at the same time; stage files by name.
