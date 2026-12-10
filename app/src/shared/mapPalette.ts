const MAP_FREE = '#F4F1EA';
const MAP_UNKNOWN = '#C2BDB1';
const MAP_OCCUPIED = '#1D1C19';
export const LOG_ODDS_SCALE = 16;

type Rgba = readonly [number, number, number, number];

function rgba(hex: string): Rgba {
  const color = Number.parseInt(hex.slice(1), 16);
  return [color >>> 16, (color >>> 8) & 255, color & 255, 255];
}

// Deadband keeps untouched cells and faint Gaussian fringe neutral while showing single-pass free cells (L = -0.375).
const UNKNOWN_LIMIT = 0.15;
const FULL_LIMIT = 2.0;
const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));
const FULL_SPAN = sigmoid(FULL_LIMIT) - 0.5;

/** How to color a cell by its quantized log-odds. */
export function mapPalette(colors: { free: string; unknown: string; occupied: string }): (q: number) => Rgba {
  const free = rgba(colors.free);
  const unknown = rgba(colors.unknown);
  const occupied = rgba(colors.occupied);

  const color = (logOdds: number): Rgba => {
    const magnitude = Math.abs(logOdds);
    if (magnitude <= UNKNOWN_LIMIT || Number.isNaN(magnitude)) return unknown;
    const blend = Math.min(1, (sigmoid(magnitude) - 0.5) / FULL_SPAN);
    const target = logOdds > 0 ? occupied : free;
    const channel = (i: 0 | 1 | 2) => Math.round(unknown[i] + (target[i] - unknown[i]) * blend);
    return [channel(0), channel(1), channel(2), 255];
  };

  const quantized = Array.from({ length: 255 }, (_, i) => color((i - 127) / LOG_ODDS_SCALE));
  return q => quantized[q + 127] ?? color(q / LOG_ODDS_SCALE);
}

/** On paper: the replay images and the HTML viewer. */
export const quantizedToRgba = mapPalette({ free: MAP_FREE, unknown: MAP_UNKNOWN, occupied: MAP_OCCUPIED });
