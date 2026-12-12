// 9A sample procedure (doc 18 §3, ADR-028), shared by generate.ts (training shards) and evaluate.ts
// (samples on the fly). A sample is a robot-centred 64x64 crop of the live BaselineMapper grid during a
// classic Explore episode, with the simulator truth as target and the scored-cell mask of the spec.
// Everything is a pure function of the layout seed, so output does not depend on worker count.
import { extractMapFeatures, MAP_CROP, MAP_FEATURE_CHANNELS, mapCropOrigin } from '../../../app/src/brain/map/mlFeatures';
import { createRng } from '../../../app/src/shared/rng';
import type { TruthGrid } from '../../../app/src/sim/types';
import { exploreEpisode } from '../common/episode';
import { generateRoom, mixSeed, randomNoise, type RoomCategory } from '../common/rooms';

export const CROP = MAP_CROP;
export const CELLS = CROP * CROP;
export const INPUT_FLOATS = CELLS * MAP_FEATURE_CHANNELS;
export const SAMPLE_BYTES = INPUT_FLOATS * 4 + CELLS * 2;

/** Sampling parameters; bump SAMPLER_VERSION whenever one of them changes. */
export const SAMPLER = {
  version: 1,
  episodesPerLayout: 3,
  minDurationMs: 60_000,
  maxDurationMs: 600_000,
  firstSnapshotMs: 20_000,
  minIntervalMs: 40_000,
  maxIntervalMs: 60_000,
  /**
   * Snapshots whose observed occupied cells mostly do not lie on truth surfaces are dropped: with the
   * randomized odometry noise the live map can drift far from the truth frame, and the truth target
   * would then describe a different room than the input. Fraction of observed occupied crop cells with
   * truth solid within one cell.
   */
  minAlignment: 0.6,
  /** Minimum observed occupied cells before alignment is judged; fewer always pass. */
  alignmentMinCells: 8,
} as const;

const EPISODE_STREAM = 100;
const SCHEDULE_STREAM = 3;

export type SampleMeta = {
  layoutSeed: number; category: RoomCategory; episodeSeed: number; tMs: number;
  /** Row-major crop indices for simulator doorways, including explicit empty negatives. */
  passageCells?: number[];
  scored: number; scoredSolid: number; alignment: number;
};
export type Sample = SampleMeta & {
  /** NHWC [64,64,3] features. Reused between callbacks: copy if kept. */
  inputs: Float32Array;
  /** [64,64] 1 solid / 0 free. Reused between callbacks. */
  targets: Uint8Array;
  /** [64,64] 1 scored. Reused between callbacks. */
  mask: Uint8Array;
};
export type LayoutStats = { episodes: number; snapshots: number; kept: number; noScored: number; misaligned: number; simMs: number };

export type EpisodePlan = { episodeSeed: number; durationMs: number; intervalMs: number };

export function episodePlans(layoutSeed: number): EpisodePlan[] {
  const plans: EpisodePlan[] = [];
  for (let e = 0; e < SAMPLER.episodesPerLayout; e++) {
    const episodeSeed = mixSeed(layoutSeed, EPISODE_STREAM + e);
    const rng = createRng(mixSeed(episodeSeed, SCHEDULE_STREAM));
    const tick = (min: number, max: number) => Math.round((min + (max - min) * rng()) / 100) * 100;
    plans.push({
      episodeSeed,
      durationMs: tick(SAMPLER.minDurationMs, SAMPLER.maxDurationMs),
      intervalMs: tick(SAMPLER.minIntervalMs, SAMPLER.maxIntervalMs),
    });
  }
  return plans;
}

/** Runs every episode of a layout and calls onSample for each kept snapshot, in deterministic order. */
export function layoutSamples(layoutSeed: number, onSample: (sample: Sample) => void,
  minAlignment: number = SAMPLER.minAlignment, room = generateRoom(layoutSeed),
  passages?: readonly { x: number; y: number; gap: number }[]): LayoutStats {
  const inputs = new Float32Array(INPUT_FLOATS);
  const targets = new Uint8Array(CELLS);
  const mask = new Uint8Array(CELLS);
  const stats: LayoutStats = { episodes: 0, snapshots: 0, kept: 0, noScored: 0, misaligned: 0, simMs: 0 };
  for (const { episodeSeed, durationMs, intervalMs } of episodePlans(layoutSeed)) {
    const { endMs } = exploreEpisode(room, episodeSeed, durationMs, randomNoise(episodeSeed), (tMs, mapper, _truePose, truth) => {
      stats.snapshots++;
      const { res } = mapper.grid;
      if (Math.abs(res - truth.res) > 1e-9) throw new Error(`map res ${res} differs from truth res ${truth.res}`);
      const { i0, j0 } = mapCropOrigin(mapper.pose, res);
      extractMapFeatures(mapper.grid, i0, j0, inputs);
      const alignment = labelCrop(truth, i0, j0, inputs, targets, mask);
      let scored = 0;
      let scoredSolid = 0;
      for (let k = 0; k < CELLS; k++) {
        scored += mask[k]!;
        scoredSolid += mask[k]! & targets[k]!;
      }
      if (scored === 0) {
        stats.noScored++;
        return;
      }
      if (alignment < minAlignment) {
        stats.misaligned++;
        return;
      }
      stats.kept++;
      const passageCells = passages?.flatMap(({ x, y, gap }) => {
        const cells: number[] = [];
        // Wall slab spans [x, x + 0.1]. Include one cell of approach on either side.
        for (let r = 0; r < CROP; r++) {
          if (Math.abs((j0 + r + .5) * res - y) > gap / 2) continue;
          for (let c = 0; c < CROP; c++) {
            const k = r * CROP + c;
            if (!targets[k] && Math.abs((i0 + c + .5) * res - x - .05) <= .05 + res) cells.push(k);
          }
        }
        return cells;
      });
      onSample({ ...(passageCells && { passageCells }), layoutSeed, category: room.category, episodeSeed, tMs, scored, scoredSolid, alignment, inputs, targets, mask });
    }, intervalMs, SAMPLER.firstSnapshotMs);
    stats.episodes++;
    stats.simMs += endMs;
  }
  return stats;
}

/**
 * Fills targets (truth solid; outside the truth grid = solid) and the scored mask for the crop at
 * (i0, j0): unobserved, inside the truth grid, and truth free or a truth surface cell (solid with a
 * truth-free 8-neighbour). Returns the alignment of observed occupied cells with truth solids.
 */
export function labelCrop(truth: TruthGrid, i0: number, j0: number, inputs: Float32Array, targets: Uint8Array, mask: Uint8Array): number {
  const { minI, minJ, width, height, cells } = truth;
  const solidAt = (i: number, j: number): number => {
    const ti = i - minI;
    const tj = j - minJ;
    return ti < 0 || tj < 0 || ti >= width || tj >= height ? 1 : cells[tj * width + ti]!;
  };
  let occupied = 0;
  let aligned = 0;
  for (let r = 0; r < CROP; r++) {
    for (let c = 0; c < CROP; c++) {
      const k = r * CROP + c;
      const i = i0 + c;
      const j = j0 + r;
      const ti = i - minI;
      const tj = j - minJ;
      const inside = ti >= 0 && tj >= 0 && ti < width && tj < height;
      const solid = inside ? cells[tj * width + ti]! : 1;
      targets[k] = solid;
      const observed = inputs[k * 3 + 2]! === 1;
      let surfaceOrFree = !solid;
      let solidNear = solid === 1;
      if (inside && (solid || observed)) {
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            if (di === 0 && dj === 0) continue;
            const s = solidAt(i + di, j + dj);
            if (!s) surfaceOrFree = true;
            else solidNear = true;
          }
        }
      }
      mask[k] = !observed && inside && surfaceOrFree ? 1 : 0;
      if (observed && inputs[k * 3]! > 0.5) {
        occupied++;
        if (solidNear || !inside) aligned++;
      }
    }
  }
  return occupied < SAMPLER.alignmentMinCells ? 1 : aligned / occupied;
}
