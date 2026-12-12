import type { TextStyle } from 'react-native';

/**
 * Quiet cockpit: the BB-8 visual system (doc 09, Visual direction).
 *
 * Every export of the previous HUD theme is kept (`colors` with all its old keys, `fonts`, `space`,
 * `EDGE`, `touchTarget`, `COMPACT_HEIGHT`) so screens compile while they migrate. Old keys point at the
 * new values and are marked deprecated; new code uses the semantic keys.
 *
 * Contrast figures are WCAG 2.x ratios, computed, not estimated.
 */

// ── Color ─────────────────────────────────────────────────────────────────────

const surface = {
  /** Windows into BB-8's world: the dial well and the map. */
  sunk: '#111013',
  /** The screen. Warm graphite, the color of BB-8's dark head panel. */
  ground: '#19181C',
  /** One layer up: a sheet over Drive, a secondary button, an info notice. 1.10:1 vs ground. */
  raised: '#222126',
  /** Pressed state of anything on ground or raised. */
  raisedHigh: '#2C2B31',
} as const;

const line = {
  /** Dividers in long lists. Decorative only (1.31:1 on ground): never the only cue. */
  hairline: '#2F2E35',
  /** Outlines of pressable things. 3.63:1 on ground, 3.29:1 on raised (WCAG 1.4.11). */
  stroke: '#72707B',
} as const;

const text = {
  /** 15.17:1 on ground, 13.73:1 on raised, 12.05:1 on raisedHigh. */
  textPrimary: '#F2EDE6',
  /** 7.35:1 on ground, 6.65:1 on raised, 5.84:1 on raisedHigh. */
  textSecondary: '#A8A6AF',
  /** Inactive controls only (WCAG-exempt), 3.08:1 on ground. Never for text a person must read to act. */
  textDisabled: '#67656E',
  /** Text on cream: 13.82:1. */
  onCream: '#19181C',
} as const;

/** One meaning each (visual-system.md §4.3). */
const meaning = {
  /** Measured values; selected or on; the primary action's fill. 13.82:1 on ground. */
  cream: '#FCDFBD',
  /** Pressed primary button. Ink on it: 11.40:1. */
  creamPressed: '#E9CBA6',
  /** Healthy link, good status, map walls, the lit part of a live line. 12.74:1. */
  cyan: '#A9E6E6',
  /** Live signal: the push, the speed trace, bumps. Drawing only, never text (4.46:1 on raised). */
  coral: '#F2485B',
  /** STOP and the recording dot, nothing else. White on it: 4.84:1 (the old #E8202F gave 4.49). */
  stop: '#DE1F2D',
  /** Pressed STOP. White on it: 7.62:1. */
  stopPressed: '#A8101C',
  /** BB-8's blue back light, nothing else. */
  tail: '#4DA3FF',
  /** BB-8's body on the dial and the map, never UI chrome. */
  orange: '#FF8A3D',
  ceramic: '#F1ECE2',
  /** Map hypotheses (13B) only: always dashed or dotted, never solid. 8.08:1. */
  guess: '#B8A4F0',
} as const;

const status = {
  /** 12.74:1 on ground. */
  success: '#A9E6E6',
  /** 11.15:1 on ground. */
  warning: '#FFC27A',
  /** 6.84:1 on ground, 6.19:1 on raised. */
  danger: '#FF7585',
} as const;

/** Notice backgrounds. Primary text on each is at least 12.79:1, its accent at least 6.23:1. */
const tint = {
  successTint: '#1A2A2B',
  warningTint: '#2B2419',
  dangerTint: '#2E1C22',
  dangerTintPressed: '#3A1F27',
} as const;

const map = {
  mapUnknown: '#17161A',
  mapFree: '#31545F',
  mapWall: meaning.cyan,
} as const;

export const colors = {
  ...surface,
  ...line,
  ...text,
  ...meaning,
  ...status,
  ...tint,
  ...map,

  // ── Kept for the migration: old names, new values. Prefer the semantic keys above. ──
  /** @deprecated use `ground` */
  space: surface.ground,
  /** @deprecated use `sunk` */
  well: surface.sunk,
  /** @deprecated use `raised` */
  panel: surface.raised,
  /** @deprecated use `raisedHigh` */
  pressed: surface.raisedHigh,
  /** @deprecated use `stroke` (was slate #46525F, whose blue cast competed with the back light) */
  line: line.stroke,
  /** @deprecated use `hairline` */
  lineDim: line.hairline,
  /** Headline white for the few places that want pure light on dark (STOP label uses #FFFFFF). */
  white: '#F7F2EB',
  /** @deprecated use `textPrimary` */
  text: text.textPrimary,
  /** @deprecated use `textSecondary` */
  muted: text.textSecondary,
  /** @deprecated drawing only; use `textDisabled` for inactive text */
  faint: text.textDisabled,
  /** @deprecated use `onCream` */
  inkOnCream: text.onCream,
  /** Dial and trace shades of coral (drawing only). */
  coralDim: '#8A3542',
  coralDeep: '#4A252D',
  /** @deprecated use `stop`; STOP and the recording dot only */
  red: meaning.stop,
  /** @deprecated use `stopPressed` */
  redPressed: meaning.stopPressed,
} as const;

// ── Type ──────────────────────────────────────────────────────────────────────

/** One family per weight: Android picks a weight of a custom font by its name. Never set fontWeight. */
export const fonts = { regular: 'Exo2-Regular', medium: 'Exo2-Medium', bold: 'Exo2-SemiBold' } as const;

const tabular: TextStyle['fontVariant'] = ['tabular-nums']; // Exo 2 has `tnum`

/**
 * The type scale: 12, 13, 15, 17, 22, 28, 40. Sentence case everywhere; caps only for STOP.
 * Pair each with its `maxFontSize` below.
 */
export const type = {
  /** The one main reading on Drive. */
  display: { fontFamily: fonts.regular, fontSize: 40, lineHeight: 44, letterSpacing: -0.5, fontVariant: tabular, includeFontPadding: false },
  /** Secondary readings, stats. */
  reading: { fontFamily: fonts.regular, fontSize: 28, lineHeight: 32, letterSpacing: -0.25, fontVariant: tabular, includeFontPadding: false },
  /** Sheet and screen titles. */
  title: { fontFamily: fonts.medium, fontSize: 22, lineHeight: 28 },
  /** Section headings, empty-state headings, the robot's name in the Drive header. */
  heading: { fontFamily: fonts.medium, fontSize: 17, lineHeight: 24 },
  /** Sentences, row titles, notice text. */
  body: { fontFamily: fonts.regular, fontSize: 15, lineHeight: 22 },
  /** Button and segment labels. */
  button: { fontFamily: fonts.medium, fontSize: 15, lineHeight: 20, letterSpacing: 0.1 },
  /** The name of a value, under it. Sentence case. */
  label: { fontFamily: fonts.medium, fontSize: 13, lineHeight: 18, letterSpacing: 0.1 },
  /** Row descriptions, meta lines. */
  small: { fontFamily: fonts.regular, fontSize: 13, lineHeight: 18 },
  /** Units, timestamps. Nothing smaller exists. */
  caption: { fontFamily: fonts.regular, fontSize: 12, lineHeight: 16, letterSpacing: 0.2 },
  /** The word STOP. */
  stop: { fontFamily: fonts.bold, fontSize: 20, lineHeight: 24, letterSpacing: 1.5, textTransform: 'uppercase' },
} as const satisfies Record<string, TextStyle>;

/** maxFontSizeMultiplier per role: layouts must survive these at the system's largest font scale. */
export const maxFontSize = {
  body: 1.3, small: 1.3, label: 1.2, button: 1.2, title: 1.2, heading: 1.2, display: 1.15, reading: 1.15, caption: 1.2, stop: 1.2,
} as const;

// ── Space and layout ──────────────────────────────────────────────────────────

/** 4 dp base. 8 inside a group, 24 between groups, 32 between zones. */
export const space = { xxs: 2, xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 48 } as const;

/** Every panel starts and ends on this margin: a 320 dp column on a 360 dp phone. */
export const EDGE = 20;

/** The content grid for a 360 dp portrait phone. Wider windows center a column of at most `maxWidth`. */
export const grid = {
  columns: 4,
  /** 4 × 68 + 3 × 16 = 320; also 3 × 96 or 2 × 152 on the same gutter. */
  column: 68,
  gutter: 16,
  maxWidth: 480,
} as const;

export const touchTarget = 48;

/** Below this window height, Drive tightens its spacing and STOP shrinks to `stop.compactSize`. */
export const COMPACT_HEIGHT = 760;

/** Sizes of the pieces that every screen shares. */
export const control = {
  /** Buttons, segmented controls, status lines. */
  height: 48,
  heightLarge: 56,
  paddingX: 16,
  minWidth: 88,
  minWidthInRow: 64,
  /** Gap between adjacent targets; between anything and STOP use `stopClearance`. */
  gap: 8,
  stopClearance: 24,
  rowHeight: 56,
  rowHeightTwoLine: 72,
  sheetHeaderHeight: 56,
  switchWidth: 44,
  switchHeight: 24,
  switchKnob: 16,
  statusMark: 8,
  noticeBar: 3,
} as const;

/** The fixed control zone: the dial on the right, STOP on the left, bottom-aligned. */
export const controls = {
  dialMax: 240,
  dialWidthShare: 0.66,
  dialHeightShare: 0.31,
  stopSize: 96,
  stopCompactSize: 88,
  /** Above the zone, to whatever is in the middle; below it, to the bottom inset. */
  above: 24,
  below: 16,
} as const;

export function dialSize(width: number, height: number) {
  return Math.round(Math.min(controls.dialMax, width * controls.dialWidthShare, height * controls.dialHeightShare));
}

// ── Shape ─────────────────────────────────────────────────────────────────────

/**
 * Radius encodes kind: surfaces are square, things you press are milled (4), physically round things
 * (dial well, BB-8, status dots) are circles. STOP alone is an octagon.
 */
export const radius = { surface: 0, control: 4, controlInner: 2, round: 9999 } as const;

/** 1 dp outlines and dividers; 2 dp only for focus/selected outlines; the dial's front arc is 3. */
export const stroke = { hairline: 1, focus: 2, frontArc: 3 } as const;

// ── Motion ────────────────────────────────────────────────────────────────────

/**
 * Durations in ms. Run on the UI thread (Reanimated); read `prefersReducedMotion()` when an animation
 * starts and use 0 when it is on. Easing as cubic-bezier control points, for `Easing.bezier(...)`.
 */
export const motion = {
  press: 90,
  quick: 150,
  standard: 220,
  exit: 160,
  /** The dial's turn (Dial.tsx TURN). */
  turn: 250,
  /** Content rises this far when a sheet or notice comes in. */
  riseSheet: 16,
  riseNotice: 8,
  stopPressScale: 0.96,
  /** The Connect scope's sweep while scanning, the only motion nobody triggered. */
  scanTurn: 2000,
  easeOut: [0.33, 1, 0.68, 1] as const, // out-cubic
  easeIn: [0.32, 0, 0.67, 0] as const, // in-cubic
  /** Notices: info and success hide after this; one that asks for something stays longer. */
  noticeShown: 3000,
  noticeAskShown: 4000,
  /** STOP's confirmation buzz (React Native's Vibration, no new dependency). */
  stopVibrate: 20,
} as const;

// ── Severity ─────────────────────────────────────────────────────────────────

export type Severity = 'info' | 'success' | 'warning' | 'danger';

/** Notice colors by severity: background, left bar, action label. */
export const severity: Record<Severity, { background: string; bar: string; action: string }> = {
  info: { background: colors.raised, bar: colors.stroke, action: colors.textPrimary },
  success: { background: colors.successTint, bar: colors.cyan, action: colors.cyan },
  warning: { background: colors.warningTint, bar: colors.warning, action: colors.warning },
  danger: { background: colors.dangerTint, bar: colors.danger, action: colors.danger },
};
