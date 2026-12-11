// Classical 9A baseline (doc 18 §3): straight wall-segment extrapolation over the same 64x64 crop
// features (featureVersion 1) the map completer sees. Tools only; not part of the app.
//
// For each observed occupied cell (ch2 == 1, ch0 > 0.5) it fits a line by PCA to the occupied cells
// within `radius` cells. When the neighbourhood is linear enough (1 - λmin/λmax ≥ minLinearity) the
// line is extended from that cell in both directions for up to `reach` cells (counted along the
// line's major axis), marking unknown cells as predicted walls and stopping at the crop edge or at
// the first observed-free cell. Output: 1 on extrapolated cells, 0 elsewhere (the same layout as the
// model's [64,64,1] output, so the same ≥ threshold rule applies).

export type ExtrapolatorParams = {
  /** Cells to extend past each occupied cell, along the line's major axis. */
  reach: number;
  /** Neighbourhood radius for the PCA line fit, in cells. */
  radius: number;
  /** Minimum 1 - λmin/λmax for a neighbourhood to count as a straight wall. */
  minLinearity: number;
  /** Minimum occupied cells in the neighbourhood (including the centre). */
  minNeighbors: number;
};

export const DEFAULT_EXTRAPOLATOR: Readonly<ExtrapolatorParams> = { reach: 8, radius: 3, minLinearity: 0.9, minNeighbors: 4 };

const SIZE = 64;

export function isExtrapolatorParams(value: unknown): value is ExtrapolatorParams {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return [v.reach, v.radius, v.minLinearity, v.minNeighbors].every(x => typeof x === 'number' && Number.isFinite(x));
}

/** Writes 1 on extrapolated unknown cells of the crop and 0 elsewhere into out (64*64). */
export function extrapolateWalls(features: Float32Array, params: Readonly<ExtrapolatorParams>, out: Float32Array, scratch = new Uint8Array(SIZE * SIZE)): void {
  const { reach, radius, minLinearity, minNeighbors } = params;
  // scratch: 0 unknown, 1 observed free, 2 observed occupied.
  for (let k = 0; k < SIZE * SIZE; k++) {
    scratch[k] = features[k * 3 + 2] === 1 ? (features[k * 3]! > 0.5 ? 2 : 1) : 0;
    out[k] = 0;
  }
  const r2 = radius * radius;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (scratch[r * SIZE + c] !== 2) continue;
      let n = 0;
      let sr = 0;
      let sc = 0;
      let srr = 0;
      let scc = 0;
      let src = 0;
      for (let dr = -radius; dr <= radius; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= SIZE) continue;
        for (let dc = -radius; dc <= radius; dc++) {
          const cc = c + dc;
          if (cc < 0 || cc >= SIZE || dr * dr + dc * dc > r2 || scratch[rr * SIZE + cc] !== 2) continue;
          n++;
          sr += dr;
          sc += dc;
          srr += dr * dr;
          scc += dc * dc;
          src += dr * dc;
        }
      }
      if (n < minNeighbors) continue;
      const mr = sr / n;
      const mc = sc / n;
      const vrr = srr / n - mr * mr;
      const vcc = scc / n - mc * mc;
      const vrc = src / n - mr * mc;
      const half = (vrr + vcc) / 2;
      const spread = Math.sqrt(((vrr - vcc) / 2) ** 2 + vrc * vrc);
      const major = half + spread;
      if (major <= 0 || 1 - (half - spread) / major < minLinearity) continue;
      // Principal direction (column = x, row = y).
      const angle = 0.5 * Math.atan2(2 * vrc, vcc - vrr);
      let dx = Math.cos(angle);
      let dy = Math.sin(angle);
      const scale = 1 / Math.max(Math.abs(dx), Math.abs(dy));
      dx *= scale;
      dy *= scale;
      for (const sign of [1, -1]) {
        for (let s = 1; s <= reach; s++) {
          const cc = Math.round(c + sign * s * dx);
          const rr = Math.round(r + sign * s * dy);
          if (cc < 0 || rr < 0 || cc >= SIZE || rr >= SIZE) break;
          const k = rr * SIZE + cc;
          const state = scratch[k];
          if (state === 1) break;
          if (state === 0) out[k] = 1;
        }
      }
    }
  }
}

/** Grid searched on the validation split (evaluate.ts --select-threshold). */
export function extrapolatorGrid(): ExtrapolatorParams[] {
  const grid: ExtrapolatorParams[] = [];
  for (const radius of [2, 3]) {
    for (const minLinearity of [0.7, 0.8, 0.9, 0.95]) {
      for (const reach of [2, 4, 6, 8, 12, 16, 24]) grid.push({ reach, radius, minLinearity, minNeighbors: radius === 2 ? 3 : 4 });
    }
  }
  return grid;
}
