# Session 2026-12-09: Phase 4 map UI

## Task

Draw the live map on the phone with Skia and add the Map sheet to Drive.

## Changes

- `ui/components/MapCanvas.tsx`, `mapScene.tsx`, `MapNotice.tsx`, `ui/hooks/useMapCamera.ts`, `useMapChunks.ts`, `ui/sheets/Map.tsx`: the map and its controls. Doc 09 "As built" explains the coordinates and image lifetime.
- `DriveKeys`, `Sheet`, `AppShell`, `App.tsx`: the Map key, the sheet, keep-awake, closing on disconnect, and the gesture root.
- **Multi-touch fix.** React Native on Android sends every finger to the first finger's view (`JSTouchDispatcher.kt`, `TouchesHelper.kt`), so by its source STOP and the recording marks could not hear a second finger while the joystick was held, and the joystick could not be grabbed with a finger on the map. The joystick, aim dial, STOP, marks, and map buttons now use gesture-handler (`fingerTracker.ts`, `Contact.tsx`, `useTap.ts`).

## Verification

- Typecheck, lint, the 12 critical tests, and an Android export pass.
- In headless Brave, with the real Skia scene (CanvasKit) and a mock runtime: directions, layers, pan, pinch, Fit, Clear, re-anchor, STOP while the joystick is held, taking the joystick with a finger already on the map, and closing on disconnect. Over 20 map updates Drive and Joystick rendered 0 times. Every chunk image made was freed (27 of 27) across revisions, a missed `seq`, a reset, and closing.

## Not verified

- Anything on a phone. The browser delivers touches per view, so it cannot show the Android multi-touch problem or prove its fix: run step 3 of [the manual test](../../docs/manual-tests/phase-4-map.md) first.

## Next steps

1. Rebuild the development build and run the manual test.
