import type { ChunkedGrid } from './ChunkedGrid';
import type { MapParams, Point, Pose } from './params';

export type Cell = readonly [i: number, j: number];

function disc(x: number, y: number, radius: number, res: number, exclude?: Point): Cell[] {
  const cells: Cell[] = [];
  const r2 = radius * radius;
  for (let j = Math.floor((y - radius) / res); j <= Math.floor((y + radius) / res); j++) {
    const cy = (j + 0.5) * res;
    for (let i = Math.floor((x - radius) / res); i <= Math.floor((x + radius) / res); i++) {
      const cx = (i + 0.5) * res;
      if ((cx - x) ** 2 + (cy - y) ** 2 <= r2 &&
          (!exclude || (cx - exclude.x) ** 2 + (cy - exclude.y) ** 2 > r2)) cells.push([i, j]);
    }
  }
  return cells;
}

export function discCells(x: number, y: number, radius: number, res: number): Cell[] {
  return disc(x, y, radius, res);
}

export function newDiscCells(prev: Point, curr: Point, radius: number, res: number): Cell[] {
  return prev.x === curr.x && prev.y === curr.y ? [] : disc(curr.x, curr.y, radius, res, prev);
}

export function contactPoint(pose: Pose, impactDirRad: number, params: MapParams): Point {
  const distance = params.rRobot + params.contactDelta;
  const direction = pose.theta + impactDirRad;
  return { x: pose.x + distance * Math.cos(direction), y: pose.y + distance * Math.sin(direction) };
}

export function markHitAheadOfTangent(grid: ChunkedGrid, pose: Pose, impactDirRad: number, params: MapParams): void {
  const { res, rRobot, lOcc, sigmaParallel, sigmaPerp } = params;
  const direction = pose.theta + impactDirRad;
  const ex = Math.cos(direction);
  const ey = Math.sin(direction);
  const center = contactPoint(pose, impactDirRad, params);
  const radius = 3 * Math.max(sigmaParallel, sigmaPerp);
  for (const [i, j] of discCells(center.x, center.y, radius, res)) {
    const x = (i + 0.5) * res;
    const y = (j + 0.5) * res;
    const dx = x - pose.x;
    const dy = y - pose.y;
    if (dx * ex + dy * ey <= rRobot - res / 2 || dx ** 2 + dy ** 2 <= rRobot * rRobot) continue;
    const along = ((x - center.x) * ex + (y - center.y) * ey) / sigmaParallel;
    const cross = (-(x - center.x) * ey + (y - center.y) * ex) / sigmaPerp;
    grid.add(i, j, lOcc * Math.exp(-0.5 * (along ** 2 + cross ** 2)));
  }
}

export function markWallSegment(grid: ChunkedGrid, p0: Point, p1: Point, params: MapParams): void {
  const { res, dSeg, lSeg, sigmaSegPerp } = params;
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const length = Math.hypot(dx, dy);
  if (length === 0 || length > dSeg) return;
  const margin = 3 * sigmaSegPerp;
  for (let j = Math.floor((Math.min(p0.y, p1.y) - margin) / res);
       j <= Math.floor((Math.max(p0.y, p1.y) + margin) / res); j++) {
    for (let i = Math.floor((Math.min(p0.x, p1.x) - margin) / res);
         i <= Math.floor((Math.max(p0.x, p1.x) + margin) / res); i++) {
      const x = (i + 0.5) * res - p0.x;
      const y = (j + 0.5) * res - p0.y;
      const along = (x * dx + y * dy) / length;
      if (along < 0 || along > length) continue;
      const cross = (y * dx - x * dy) / length;
      if (Math.abs(cross) <= margin) grid.add(i, j, lSeg * Math.exp(-0.5 * (cross / sigmaSegPerp) ** 2));
    }
  }
}

export function hasOccupiedWithin(grid: ChunkedGrid, x: number, y: number, radius: number, tauOcc: number): boolean {
  return discCells(x, y, radius, grid.res).some(([i, j]) => grid.get(i, j) > tauOcc);
}
