export const MAP_FREE = '#F4F1EA';
export const MAP_UNKNOWN = '#C2BDB1';
export const MAP_OCCUPIED = '#1D1C19';
export const LOG_ODDS_SCALE = 16;

type Rgba = readonly [number, number, number, number];

function rgba(hex: string): Rgba {
  const color = Number.parseInt(hex.slice(1), 16);
  return [color >>> 16, (color >>> 8) & 255, color & 255, 255];
}

const FREE = rgba(MAP_FREE);
const UNKNOWN = rgba(MAP_UNKNOWN);
const OCCUPIED = rgba(MAP_OCCUPIED);
// Deadband keeps untouched cells and faint Gaussian fringe neutral while showing single-pass free cells (L = -0.375).
const UNKNOWN_LIMIT = 0.15;
const FULL_LIMIT = 2.0;
const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));
const FULL_SPAN = sigmoid(FULL_LIMIT) - 0.5;

export function logOddsToRgba(logOdds: number): Rgba {
  const magnitude = Math.abs(logOdds);
  if (magnitude <= UNKNOWN_LIMIT || Number.isNaN(magnitude)) return UNKNOWN;
  const blend = Math.min(1, (sigmoid(magnitude) - 0.5) / FULL_SPAN);
  const target = logOdds > 0 ? OCCUPIED : FREE;
  const channel = (i: 0 | 1 | 2) => Math.round(UNKNOWN[i] + (target[i] - UNKNOWN[i]) * blend);
  return [channel(0), channel(1), channel(2), 255];
}

const QUANTIZED = Array.from({ length: 255 }, (_, i) => logOddsToRgba((i - 127) / LOG_ODDS_SCALE));

export function quantizedToRgba(q: number): Rgba {
  return QUANTIZED[q + 127] ?? logOddsToRgba(q / LOG_ODDS_SCALE);
}
