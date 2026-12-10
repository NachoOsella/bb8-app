export const colors = {
  // Housing
  shell: '#E8E5DC',
  plate: '#F8F6F1',
  recess: '#CFCBBF',
  seam: '#C6C2B5',
  // Ink
  ink: '#1D1C19',
  muted: '#635F55',
  faint: '#8F8A7C',
  inkLine: '#3D3A33',
  // Controls
  bone: '#F1EEE6',
  orange: '#E4570B',
  orangePressed: '#C94A06',
  red: '#C4161C',
  redPressed: '#961015',
  inkPressed: '#3D3A33',
  // BB-8's blue back LED, the one light the app draws as lit
  backLight: '#3B82FF',
  // Status text and surfaces, all at least 4.5:1
  success: '#2C5A33',
  successSurface: '#D3DFCB',
  warning: '#6E3F00',
  warningSurface: '#F3DDB0',
  danger: '#A8121A',
} as const;

export const space = { xs: 4, sm: 8, md: 16, lg: 24 } as const;
export const touchTarget = 48;
/** Below this window height, Drive tightens its spacing. */
export const COMPACT_HEIGHT = 760;
