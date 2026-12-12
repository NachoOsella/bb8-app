# Session 2026-12-12 — UI redesign, the Quiet cockpit (screens and docs)

## Task

The owner asked for a full UI/UX redo: the app felt saturated, cramped and full of buttons. This entry
covers the whole redesign after its foundation; the foundation itself (tokens, primitives, skeleton,
global notices, `PARENT` navigation, the two runtime notices) is in
[`2026-12-12-ui-foundation.md`](2026-12-12-ui-foundation.md) and is not repeated here.
Decision: [ADR-049](../../docs/01-decisions.md). Branch `feat/ui-redesign`.

## Process

1. **Parallel design agents**, each with one job: an inventory of every element on every screen (so
   nothing is lost), a critique with counts (Drive 12–16 targets, Map 17–19, a map of about
   360 × 213 dp, safety notices only inside the Map for 4 s), a new information architecture
   (skeleton, notice priorities, navigation, copy deck, a mapping of every inventory row), and a
   visual system. The visual agent applied Anthropic's public `frontend-design` skill and two
   anti-slop checklists (rand/cc-polymath `anti-slop`, UIZZE `anti-ui-slop`): plan, check the plan
   against generic defaults, revise. An orchestrator wrote the final calls where they disagreed
   (gear beside STOP rejected for mis-tap risk; the dial shrinks under sheets instead of "the deck
   never moves").
2. **Foundation** (previous entry).
3. **Three screen agents** in parallel worktrees: Drive and Connect; Map, Map options and Rooms;
   Menu (with the offline Menu), Personality, Stats and Diagnostics. Each left notes for doc 09.
4. **Independent review** of the merged screens against the design, the density budget and the
   multi-finger rule, then a polish pass (shared Menu button, disabled primary loses its fill, each
   error banner clears only its own error, the top bar's title height).
5. **Docs** (this session): ADR-049, doc 09 rewritten from the code, the manual phone test, and every
   doc that named old controls.

Screenshots came from a web preview harness (react-native-web with a simulated runtime) kept
**outside the repo**. The app itself still does not run in a browser (ADR-015); nothing about the
harness is part of the project.

## Changes (docs)

- `docs/01-decisions.md`: ADR-049 (ADR-047 and ADR-048 went to the Spatial v2 preview and the gamepad, merged first). ADR-022's status says
  its HUD look is superseded (steering stays); ADR-023's says its Aim now cue became the hint + outlined Aim.
- `docs/09-map-ui.md`: Screens table, navigation (tree, `PARENT`, inner Back, robot-only fallback),
  skeleton, global notices table, Drive, Map sheet (HUD card, Follow / Fit / More, pose line, toasts,
  questions, action row table, Map options), Rooms, Menu, multi-finger rule, Interaction, the 13B
  intent line in the HUD card, accessibility, dial face, and **Visual direction: Quiet cockpit**
  (principles, density budget, color table, shape, type scale, spacing, components, motion). The
  foundation's partial update was folded in, not duplicated.
- Doc 02 (`ui/` layout), 06, 08, 10 (Personality sheet), 13 (status note and a redesign section),
  18–23 (Setup → Menu → Experimental and the new switch names), `AGENTS.md` rule 8.
- `docs/manual-tests/ui-redesign.md`: new. Older manual tests reworded for Menu, Map options, Go home,
  Stop recording, the HUD card and the global banners. `phase-1a.md` was left as it was: it is the
  record of a test already passed on the old UI.

## Verification

- Level reached for the redesign: simulator through the web preview harness (screens, states,
  Patrol surviving a sheet open/close). Docs checked against the code in `app/src/ui/` line by line
  for labels, notices, navigation and sizes.
- Tests: none added (UI and notice selection are not critical under doc 12).

## Not verified

- **Nothing on a phone.** STOP's touch-down, vibration and octagon hit area; multi-finger use of
  `Button`, `Segmented`, the marks and map buttons; the dial size change while a thumb drives;
  Android Back order (Map options before the Map); banners on every screen; TalkBack; font scale 1.3;
  a 360 × 700 phone; scrolling over the LED swatches. All in
  [`docs/manual-tests/ui-redesign.md`](../../docs/manual-tests/ui-redesign.md).
- Exo 2 tabular figures and the new contrast on a real screen at night.

## Decisions and questions

- The Map's density is 3 canvas buttons + up to 3 keys, not the visual system's "4": the final calls
  (DECISIONS) chose Follow / Fit / More plus Explore · Patrol · Go home, so the budget is written as built.
- Motion tokens for sheet and notice entrances and the segment slide exist but nothing uses them yet;
  doc 09 says so rather than describing animations that do not run.
- The independent review deleted the unused old components (`Key`, `Rail`, `HeaderLink`, `Hex`,
  `RecordingClock`'s component, `StatusLine`), dropped the word Front from the dial, made each
  banner's Dismiss clear only its own error (`clearError(kind)`), and made Back close a panel inside a
  sheet (Map options, an opened recording) before the sheet.

## Next steps

1. Run the UI redesign phone test, then the older tests that touch the UI (hud-steering, drive-feel,
   phase-9-ml) with their new wording.
2. After a week of use, decide whether Patrol returns to Drive (ADR-049).
3. ~~Wire the gamepad PR into the status cluster's `gamepad` slot.~~ Done when main (with PR 14) was merged in: Drive shows a **Gamepad** chip there.
4. Delete the unused old components and, if wanted, the unused motion tokens or their animations.
