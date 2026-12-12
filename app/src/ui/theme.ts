export const colors = {
  // Space: the panel everything is projected on
  space: '#1B1A1E',
  well: '#131216',
  panel: '#232227',
  pressed: '#34323A',
  // Lines
  line: '#46525F',
  lineDim: '#2E343C',
  cyan: '#A9E6E6',
  // Text
  white: '#F7F2EB',
  text: '#E4DFD8',
  muted: '#A5A4AE',
  faint: '#70757F',
  cream: '#FCDFBD', // anything measured, and whatever is switched on
  inkOnCream: '#1B1A1E',
  // BB-8
  orange: '#FF8A3D',
  ceramic: '#F1ECE2',
  tail: '#4DA3FF', // its blue back light
  // Live signal
  coral: '#F2485B',
  coralDim: '#8A3542',
  coralDeep: '#4A252D',
  // The map: walls lit like a hologram
  mapUnknown: '#17161A',
  mapFree: '#31545F',
  mapWall: '#A9E6E6',
  // A guess: structure hypotheses (13B) only, always dashed, never like a confirmed wall
  guess: '#B8A4F0',
  // STOP, and nothing else
  red: '#E8202F',
  redPressed: '#A8101C',
  // Status text, all at least 4.5:1 on space
  success: '#A9E6E6',
  warning: '#FFC27A',
  danger: '#FF7585',
} as const;

/** One family per weight: Android picks a weight of a custom font by its name. See App.tsx. */
export const fonts = { regular: 'Exo2-Regular', medium: 'Exo2-Medium', bold: 'Exo2-SemiBold' } as const;

export const space = { xs: 4, sm: 8, md: 16, lg: 24 } as const;
/** Every panel starts and ends on this margin. */
export const EDGE = 20;
export const touchTarget = 48;
/** Below this window height, Drive tightens its spacing. */
export const COMPACT_HEIGHT = 760;
