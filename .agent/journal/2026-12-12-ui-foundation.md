# Session 2026-12-12 — UI redesign foundation

## Task

The foundation of the "Quiet cockpit" UI redesign (branch `feat/ui-redesign`): tokens, primitives,
the shared screen skeleton, global notices and sheet navigation. Each screen is redone afterwards on
top of it; every existing screen was only moved onto the new API.

## Changes

- `ui/theme.ts`: new tokens (surfaces, lines, text, meaning colors, notice tints, type scale, spacing,
  control and deck sizes, radius, motion). Old keys kept, pointing at the new values.
- `components/Type.tsx`: Display, Reading, Title, Heading, Body, Label (sentence case now), Small, Caption.
- New primitives: `Button`, `Segmented`, `ToggleRow` (+ `Switch`), `ListRow`, `SectionHeading`,
  `Notice`, `StatusChip` / `StatusLine`, `EmptyState`, `StopButton` (Skia octagon, Contact, 20 ms buzz),
  `TopBar` (+ `CloseButton`, `BackButton`), `StatusCluster` (with a `gamepad` slot for the open gamepad PR).
- `components/Faceplate.tsx`: top bar → notice slot → stage → action row → deck. `ui/deck.ts` places STOP
  and the dial (full or 168 dp compact) with 24 dp between them.
- Joystick and aim dial read their size from a ref: a new size no longer rebuilds the gesture, whose
  cleanup released the joystick and so ended Patrol or autonomy. Checked in the web preview: Patrol
  survives opening and closing the Map.
- `ui/notices.ts` + `components/NoticeSlot.tsx`: one global banner by priority, dismissals kept in
  `NoticeProvider` (AppShell). `MapNotice` no longer repeats what is now global.
- Runtime: `AUTONOMY_NOTICE` (every notice text, exported); notices for a critical-battery stop and
  for Patrol's time limit (ADR-031: no silent stop).
- `AppShell`: `PARENT` table for Back, robot-only sheets fall back to their nearest surviving ancestor.
- Removed `ErrorBanner` and `HexButton`. Docs: doc 09 (skeleton, notices, navigation, visual direction).

## Verification

- Level 3 (simulator via the web preview harness, outside the repo): Drive idle, recording, Patrol,
  Map, Setup, Personality, Connect scanning and reconnecting, lifted and low-battery banners.
- typecheck, lint, 69 critical tests (~1 s, none added: UI and notice selection are not critical
  under doc 12), check:sim.

## Not verified

- Nothing on a phone: STOP's touch-down and vibration, the octagon's hit area, multi-finger use of
  `Button` and `Segmented` while driving, TalkBack on the new controls.

## Decisions and questions

- At 360 dp the full dial (238) and STOP (96) do not fit side by side with 24 dp between them, so the
  dial is raised above STOP's bottom by the least amount that keeps the gap (46 dp at 360 × 780).
  STOP's place never changes. The design asked for bottom alignment; it holds from about 384 dp wide.
- Autonomy stop banners say "BB-8 stopped driving itself: …" rather than naming the mode, which is
  already manual when the notice arrives.
- An ADR amending ADR-022 for the new visual direction and IA is still to be written with the screens.

## Next steps

1. Redo each screen on the skeleton (Drive, Map, Menu, Connect, sheets), then delete `Key`, `Rail`,
   `HeaderLink`, `SpeedSwitch`, `DriveKeys`, `AimCue`, `Hex` when unused.
2. Manual phone test for STOP, the compact dial and multi-finger buttons.
