import { CHUNK_SIZE, type MapSnapshot } from '../../app/src/brain/map/ChunkedGrid';
import { LOG_ODDS_SCALE } from '../../app/src/shared/mapPalette';
import type { TruthData } from '../../app/src/sim/types';
import type { Trajectory } from './run';

function computeTrajectoryMetrics(trajectory: Trajectory, truth: TruthData['trajectory']) {
  let sumSquared = 0;
  let matches = 0;
  let spreadSamples = 0;
  let matchedSpreadSamples = 0;
  let calibratedSamples = 0;
  let sumSpreadPosM = 0;
  let maxSpreadPosM: number | null = null;
  let index = 0;
  for (const { t, x, y, spreadPosM } of trajectory) {
    const spread = spreadPosM !== undefined && Number.isFinite(spreadPosM) ? spreadPosM : undefined;
    if (spread !== undefined) {
      spreadSamples++;
      sumSpreadPosM += spread;
      maxSpreadPosM = Math.max(maxSpreadPosM ?? spread, spread);
    }
    while (truth[index + 1] && truth[index + 1]!.t <= t) index++;
    const a = truth[index];
    const b = truth[index + 1];
    if (!a || t < a.t || (!b && t !== a.t)) continue;
    const fraction = b ? (t - a.t) / (b.t - a.t) : 0;
    const tx = a.x + ((b?.x ?? a.x) - a.x) * fraction;
    const ty = a.y + ((b?.y ?? a.y) - a.y) * fraction;
    sumSquared += (x - tx) ** 2 + (y - ty) ** 2;
    matches++;
    if (spread !== undefined) {
      matchedSpreadSamples++;
      if (Math.hypot(x - tx, y - ty) < 2 * spread) calibratedSamples++;
    }
  }
  return {
    ateRmseM: matches ? Math.sqrt(sumSquared / matches) : null, matchedSamples: matches,
    calibration: matchedSpreadSamples ? calibratedSamples / matchedSpreadSamples : null,
    meanSpreadPosM: spreadSamples ? sumSpreadPosM / spreadSamples : null,
    maxSpreadPosM,
  };
}

export function computeMetrics(map: MapSnapshot, trajectory: Trajectory, truth: TruthData, meanTrajectory?: Trajectory) {
  const trajectoryMetrics = computeTrajectoryMetrics(trajectory, truth.trajectory);
  const meanAteRmseM = meanTrajectory ? computeTrajectoryMetrics(meanTrajectory, truth.trajectory).ateRmseM : null;
  const { grid } = truth;
  const solid = (i: number, j: number) => grid.cells[j * grid.width + i] === 1;
  const inBounds = (i: number, j: number) => i >= 0 && i < grid.width && j >= 0 && j < grid.height;
  const dilated = new Uint8Array(grid.cells.length);
  for (let j = 0; j < grid.height; j++) {
    for (let i = 0; i < grid.width; i++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (inBounds(i + dx, j + dy) && solid(i + dx, j + dy)) dilated[j * grid.width + i] = 1;
        }
      }
    }
  }
  let estimatedOccupied = 0;
  let truePositive = 0;
  const classified = new Set<number>();
  const covered = new Set<number>();
  for (const { key, data } of map.chunks) {
    const [cx, cy] = key.split(',').map(Number) as [number, number];
    for (let offset = 0; offset < data.length; offset++) {
      const q = data[offset]!;
      if (Math.abs(q) <= LOG_ODDS_SCALE) continue;
      const occupied = q > 0;
      if (occupied) estimatedOccupied++;
      const i = Math.floor((cx * CHUNK_SIZE + offset % CHUNK_SIZE + 0.5) * map.res / grid.res) - grid.minI;
      const j = Math.floor((cy * CHUNK_SIZE + Math.floor(offset / CHUNK_SIZE) + 0.5) * map.res / grid.res) - grid.minJ;
      const key = j * grid.width + i;
      if (inBounds(i, j) && dilated[key]) {
        classified.add(key);
        if (occupied) {
          truePositive++;
          covered.add(key);
        }
      }
    }
  }
  return {
    ...trajectoryMetrics,
    meanAteRmseM,
    occupancyPrecision: estimatedOccupied ? truePositive / estimatedOccupied : null,
    occupancyRecall: classified.size ? covered.size / classified.size : null,
  };
}
