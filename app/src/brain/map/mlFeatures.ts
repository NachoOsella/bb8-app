import type { ChunkedGrid } from './ChunkedGrid';
import type { Point } from './params';

// Phase 9A input features, featureVersion 1 (doc 18 §3, ADR-028). The crop is axis-aligned in the
// map frame: crop row r, column c <-> map cell (i0 + c, j0 + r); row 0 is the lowest j.
// NHWC index = (r * MAP_CROP + c) * MAP_FEATURE_CHANNELS + channel.
export const MAP_CROP = 64;
export const MAP_FEATURE_CHANNELS = 3;
export const MAP_FEATURE_VERSION = 1;
/** A cell counts as observed when |log-odds| exceeds this. */
export const OBSERVED_MIN_ABS_L = 0.15;
/** A cell counts as confidently free (visited) when its log-odds is at or below this. */
export const VISITED_FREE_MAX_L = -0.2;

/** Crop origin cell for a robot at `pose` (map frame): the robot sits at crop cell (32, 32). */
export function mapCropOrigin(pose: Point, res: number): { i0: number; j0: number } {
  return { i0: Math.floor(pose.x / res) - MAP_CROP / 2, j0: Math.floor(pose.y / res) - MAP_CROP / 2 };
}

/**
 * Fills `out` (MAP_CROP * MAP_CROP * 3 floats) with the features of the crop at (i0, j0):
 * ch0 = observed ? sigmoid(l) : 0.5, ch1 = l <= VISITED_FREE_MAX_L ? 1 : 0, ch2 = observed ? 1 : 0.
 * Unknown and never-touched cells read l = 0 from the grid, so they are unobserved. No allocation.
 */
export function extractMapFeatures(grid: ChunkedGrid, i0: number, j0: number, out: Float32Array): void {
  if (out.length !== MAP_CROP * MAP_CROP * MAP_FEATURE_CHANNELS) {
    throw new RangeError(`map features need ${MAP_CROP * MAP_CROP * MAP_FEATURE_CHANNELS} floats`);
  }
  for (let r = 0; r < MAP_CROP; r++) {
    for (let c = 0; c < MAP_CROP; c++) {
      const l = grid.get(i0 + c, j0 + r);
      const observed = Math.abs(l) > OBSERVED_MIN_ABS_L;
      const k = (r * MAP_CROP + c) * MAP_FEATURE_CHANNELS;
      out[k] = observed ? 1 / (1 + Math.exp(-l)) : 0.5;
      out[k + 1] = l <= VISITED_FREE_MAX_L ? 1 : 0;
      out[k + 2] = observed ? 1 : 0;
    }
  }
}
