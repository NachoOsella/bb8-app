# Session 2026-12-09 — Ceramic UI

## Task

Replace the dark Phase 1A UI with **Ceramic**, the direction the user chose from three mockups, and document it.

## Changes

- `app/src/ui/`: rebuilt as a light hardware housing. New `Faceplate` (header, flexible middle, two fixed discs), `Disc`, `Melt`, `Tuner` (dBm scale), `SpeedSwitch`, `Seam`, `ErrorBanner`, `hooks/reducedMotion.ts`. Removed `Button.tsx` and the tabs: Drive shows while the connection is `ready`, Connect otherwise.
- `Joystick`: drag, heartbeat, and stop logic unchanged; new look. The `disabled` prop went away because Drive only mounts while ready.
- `ColorPicker`: now a slide rail. It sends one LED command when the finger lifts, so sliding does not flood the command queue.
- `app/App.tsx`: dark status bar icons.
- `docs/09-map-ui.md`, `AGENTS.md` rule 8, `docs/manual-tests/phase-1a.md`: match Ceramic.

## Verification

- Verification level reached (docs/14-agent-workflow.md §2.5): Level 1 + Android JS bundle export.
- Tests: none added (doc 12); typecheck, lint, and the existing 8 tests pass.
- Layout and gestures checked in a throwaway react-native-web harness (not in the repo) at 320×568 to 412×915 with a mock runtime: error banner, seven robots, every battery state, connecting phases.

## Not verified

- Everything on a phone: fonts, inset shadow, multi-touch STOP, status bar and bottom inset ([manual test](../../docs/manual-tests/phase-1a.md)).

## Decisions and questions

- System font instead of the mockup's Hanken Grotesk: bundling a font would add a dependency or native asset.
- Orientation is still unlocked; Ceramic is designed for portrait. Locking it in `app/app.json` is the user's call.
- The Map screen will need an entry point, since there are no tabs.

## Next steps

1. Run the Phase 1A manual test on the phone.
