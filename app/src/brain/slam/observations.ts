import type { ChunkedGrid } from '../map/ChunkedGrid';
import type { Point } from '../map/params';
import type { Cell } from '../map/raster';
import type { SlamParams } from './params';

export function freeSpaceLogLik(grid: ChunkedGrid, newCells: readonly Cell[], params: SlamParams): number {
  let logLik = 0;
  for (const [i, j] of newCells) {
    const logOdds = grid.get(i, j);
    if (logOdds > params.tauOcc) {
      const pFree = 1 / (1 + Math.exp(logOdds));
      logLik += Math.log(params.epsF + (1 - params.epsF) * pFree);
    }
  }
  return logLik;
}

export function nearestOccupiedDistance(
  grid: ChunkedGrid, { x, y }: Point, params: SlamParams,
): number | undefined {
  const { res, rSearch, tauOcc } = params;
  const radiusSq = rSearch ** 2;
  let bestSq = Infinity;
  for (let j = Math.floor((y - rSearch) / res); j <= Math.floor((y + rSearch) / res); j++) {
    const dySq = ((j + 0.5) * res - y) ** 2;
    for (let i = Math.floor((x - rSearch) / res); i <= Math.floor((x + rSearch) / res); i++) {
      const distanceSq = ((i + 0.5) * res - x) ** 2 + dySq;
      if (distanceSq <= radiusSq && distanceSq < bestSq && grid.get(i, j) > tauOcc) {
        bestSq = distanceSq;
      }
    }
  }
  return bestSq < Infinity ? Math.sqrt(bestSq) : undefined;
}

export function collisionLogLik(grid: ChunkedGrid, contact: Point, params: SlamParams): number {
  const { res, tauFree, epsB, pU, sigmaH } = params;
  if (grid.get(Math.floor(contact.x / res), Math.floor(contact.y / res)) < tauFree) return Math.log(epsB);
  const distance = nearestOccupiedDistance(grid, contact, params);
  return Math.log(distance === undefined ? pU : pU + (1 - pU) * Math.exp(-0.5 * (distance / sigmaH) ** 2));
}
