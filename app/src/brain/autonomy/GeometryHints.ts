import type { ChunkedGrid } from '../map/ChunkedGrid';
import type { Pose } from '../map/params';
import { extractMapFeatures, MAP_CROP, MAP_FEATURE_CHANNELS, mapCropOrigin } from '../map/mlFeatures';
import type { Phase10MapCompleterModel } from '../ml/phase10Index';
import { PHASE10_CANDIDATE_DIM, PHASE10_FEATURE_DIM, PHASE10_GLOBAL_DIM, PHASE10_MAP_V2_CHANNELS } from '../../shared/phase10';
import { PHASE10_PARAMS, clamp01 } from './types';

/** Optional calibrated map hints. Only change the candidate feature copy, never reachability or occupancy. */
export class GeometryHints {
  private readonly crop = new Float32Array(MAP_CROP ** 2 * MAP_FEATURE_CHANNELS);
  private readonly predictions = new Float32Array(MAP_CROP ** 2 * PHASE10_MAP_V2_CHANNELS.length);
  private readonly features = new Float32Array(PHASE10_FEATURE_DIM);
  private lastMs = -Infinity;
  private i0 = 0;
  private j0 = 0;

  constructor(private readonly model: Phase10MapCompleterModel) {}

  apply(state: Float32Array, mask: Uint8Array, grid: ChunkedGrid, pose: Readonly<Pose>, nowMs: number) {
    if (nowMs - this.lastMs >= 2000 || nowMs < this.lastMs) {
      const { i0, j0 } = mapCropOrigin(pose, grid.res);
      extractMapFeatures(grid, i0, j0, this.crop);
      if (!this.model.forward(this.crop, this.predictions).ok) return undefined;
      this.i0 = i0;
      this.j0 = j0;
      this.lastMs = nowMs;
    }
    this.features.set(state);
    for (let k = 0; k < mask.length; k++) {
      if (!mask[k]) continue;
      const o = PHASE10_GLOBAL_DIM + k * PHASE10_CANDIDATE_DIM;
      if (state[o + 9]) continue; // ReturnHome
      const bearing = pose.theta + Math.atan2(state[o + 11]!, state[o + 12]!);
      const d = state[o + 10]! * PHASE10_PARAMS.normCandidateDistanceM;
      const i = Math.floor((pose.x + d * Math.cos(bearing)) / grid.res) - this.i0;
      const j = Math.floor((pose.y + d * Math.sin(bearing)) / grid.res) - this.j0;
      if (i < 0 || j < 0 || i >= MAP_CROP || j >= MAP_CROP) continue;
      const channel = state[o + 1] ? 4 : state[o + 2] ? 3 : state[o + 5] ? 5 : 0;
      let evidence = 0;
      let uncertainty = 0;
      for (let y = Math.max(0, j - 2); y <= Math.min(MAP_CROP - 1, j + 2); y++) {
        for (let x = Math.max(0, i - 2); x <= Math.min(MAP_CROP - 1, i + 2); x++) {
          const p = (y * MAP_CROP + x) * PHASE10_MAP_V2_CHANNELS.length;
          const probability = this.predictions[p + channel]!;
          if (probability > evidence) {
            evidence = probability;
            uncertainty = this.predictions[p + 6]!;
          }
        }
      }
      if (channel === 0 && evidence > 0 && evidence < 1) {
        evidence = 1 / (1 + ((1 - evidence) / evidence) ** (1 / this.model.wallTemperature));
      }
      this.features[o + 14] = clamp01(state[o + 14]! + .2 * evidence * (1 - uncertainty));
      this.features[o + 15] = clamp01(.8 * state[o + 15]! + .2 * uncertainty);
    }
    return this.features;
  }
}
