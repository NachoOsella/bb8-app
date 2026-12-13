import type { ChunkedGrid } from '../map/ChunkedGrid';
import type { CostMap } from '../planning/CostMap';
import { MAP_PARAMS } from '../map/params';

/**
 * Assumed walls (ADR-050). After two touches on one straight wall the robot draws a straight wall
 * through them, extends it past both until the map disagrees, writes it into the map and goes to
 * explore something else instead of touching the same wall every 10 to 20 cm.
 */
export const ASSUMED_WALL_PARAMS = {
  /** Master switch (Phase 10 autonomy only). */
  enabled: true,
  /** Longest extension past each touch (m). */
  maxExtendM: 1.2,
  /** Two touches belong to one wall when their impact directions differ by less than this. */
  maxTurnRad: (25 * Math.PI) / 180,
  /** Touch spacing accepted for a line (m). */
  minSpanM: 0.08,
  maxSpanM: 1.6,
  /** Log-odds written on assumed cells: above the occupied threshold, and one pass of the robot clears it. */
  assumedLogOdds: 0.75,
  /** Gap from the first to the second touch on a new wall (m): wider gives a better line. */
  firstStrideM: 0.4,
  /** Angle off the wall on that long step (rad), small so the robot runs along the wall. */
  strideBetaRad: (7 * Math.PI) / 180,
  /** Share of the wall ahead that must already be on the map to skip tracing it from a bump. */
  knownAheadFraction: 0.3,
};

/**
 * When drift puts the estimated pose on a mapped wall cell, every route fails as "no-route" and the
 * planner concludes there is nothing left to do. Start from the nearest passable cell within 0.2 m instead.
 */
export function routeStart(costMap: CostMap, pose: { x: number; y: number }): { x: number; y: number } {
  const [i0, j0] = costMap.worldToCell(pose.x, pose.y);
  if (Number.isFinite(costMap.traversalCost(i0, j0))) return pose;
  const maxR = 4;
  for (let r = 1; r <= maxR; r++) {
    let best: [number, number] | undefined;
    let bestD = Infinity;
    for (let dj = -r; dj <= r; dj++) {
      for (let di = -r; di <= r; di++) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
        if (!Number.isFinite(costMap.traversalCost(i0 + di, j0 + dj))) continue;
        const d = Math.hypot(di, dj);
        if (d < bestD) { bestD = d; best = [i0 + di, j0 + dj]; }
      }
    }
    if (best) return costMap.cellToWorld(best[0], best[1]);
  }
  return pose;
}

// Assumed walls put the next touch ~0.8 m along, so look that far before heading that way.
const SAMPLES_M = [0.15, 0.3, 0.45, 0.6, 0.75, 0.9];

function occupiedNear(grid: ChunkedGrid, x: number, y: number, r: number): boolean {
  const res = grid.res;
  const n = Math.ceil(r / res);
  const ci = Math.floor(x / res);
  const cj = Math.floor(y / res);
  for (let dj = -n; dj <= n; dj++) {
    for (let di = -n; di <= n; di++) {
      if (Math.hypot(di, dj) * res > r) continue;
      if (grid.get(ci + di, cj + dj) > MAP_PARAMS.tauOcc) return true;
    }
  }
  return false;
}

/**
 * Share of the next ~0.9 m of wall, along `tangentRad` from the bump at `pose` (impact direction
 * `impactRad`, world frame), that the map already holds. Samples start past the cells the bump itself paints.
 */
export function mappedAheadFraction(grid: ChunkedGrid, pose: { x: number; y: number }, impactRad: number,
  tangentRad: number): number {
  const reach = MAP_PARAMS.rRobot + MAP_PARAMS.contactDelta;
  const wx = pose.x + reach * Math.cos(impactRad);
  const wy = pose.y + reach * Math.sin(impactRad);
  let known = 0;
  for (const s of SAMPLES_M) {
    if (occupiedNear(grid, wx + s * Math.cos(tangentRad), wy + s * Math.sin(tangentRad), 0.1)) known++;
  }
  return known / SAMPLES_M.length;
}

/** One assumed wall, from (ax, ay) to (bx, by), made at time t (ms). */
export type AssumedWall = { t: number; ax: number; ay: number; bx: number; by: number };
// Kept per map, so a new session (a new grid) starts with none.
const assumedByGrid = new WeakMap<ChunkedGrid, AssumedWall[]>();

export function assumedWalls(grid: ChunkedGrid): AssumedWall[] {
  let list = assumedByGrid.get(grid);
  if (!list) { list = []; assumedByGrid.set(grid, list); }
  return list;
}

export type Touch = { x: number; y: number; impactRad: number };

export function touchPoint(pose: { x: number; y: number }, impactRad: number): Touch {
  const reach = MAP_PARAMS.rRobot + MAP_PARAMS.contactDelta;
  return { x: pose.x + reach * Math.cos(impactRad), y: pose.y + reach * Math.sin(impactRad), impactRad };
}

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

/** True when the two touches look like one straight wall. */
export function sameWall(a: Touch, b: Touch): boolean {
  const span = Math.hypot(b.x - a.x, b.y - a.y);
  if (span < ASSUMED_WALL_PARAMS.minSpanM || span > ASSUMED_WALL_PARAMS.maxSpanM) return false;
  if (Math.abs(wrap(b.impactRad - a.impactRad)) > ASSUMED_WALL_PARAMS.maxTurnRad) return false;
  // The chord must run along the wall, not into it.
  const chord = Math.atan2(b.y - a.y, b.x - a.x);
  const normal = a.impactRad + wrap(b.impactRad - a.impactRad) / 2;
  const off = Math.abs(Math.sin(chord - normal));
  return off > Math.cos(ASSUMED_WALL_PARAMS.maxTurnRad + 0.15);
}

/**
 * Writes a straight wall through both touches into the map and extends it past them until the map
 * says otherwise: a cell the robot has driven over (free), or another wall (corner).
 */
export function assumeWall(grid: ChunkedGrid, a: Touch, b: Touch, nowMs: number): AssumedWall | undefined {
  if (!sameWall(a, b)) return undefined;
  const res = grid.res;
  const chord = Math.atan2(b.y - a.y, b.x - a.x);
  const normal = a.impactRad + wrap(b.impactRad - a.impactRad) / 2;
  // Blend the chord with the tangent implied by the impact directions (both are noisy).
  let tangent = normal + Math.PI / 2;
  if (Math.cos(tangent - chord) < 0) tangent += Math.PI;
  const span = Math.hypot(b.x - a.x, b.y - a.y);
  const w = Math.min(2, span / 0.3);
  const dir = Math.atan2(w * Math.sin(chord) + Math.sin(tangent), w * Math.cos(chord) + Math.cos(tangent));
  const ux = Math.cos(dir), uy = Math.sin(dir);
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const half = span / 2;
  const target = ASSUMED_WALL_PARAMS.assumedLogOdds;
  const cellAt = (s: number) => [Math.floor((mx + s * ux) / res), Math.floor((my + s * uy) / res)] as const;
  const paintOne = (i: number, j: number) => {
    const cur = grid.get(i, j);
    if (cur < target && cur > -0.3) grid.add(i, j, target - cur);
  };
  // Two cells thick, so a route cannot slip diagonally through a slanted wall.
  const paint = (i: number, j: number) => {
    paintOne(i, j);
    const ox = -uy * res * 0.6, oy = ux * res * 0.6;
    const cx = (i + 0.5) * res, cy = (j + 0.5) * res;
    paintOne(Math.floor((cx + ox) / res), Math.floor((cy + oy) / res));
    paintOne(Math.floor((cx - ox) / res), Math.floor((cy - oy) / res));
  };
  // Between the touches.
  for (let s = -half; s <= half; s += res / 2) {
    const [i, j] = cellAt(s);
    if (grid.get(i, j) > -0.3) paint(i, j);
  }
  // Past each touch.
  const extend = (sign: 1 | -1): number => {
    let reached = half;
    const seen = new Set<string>();
    for (let s = half + res / 2; s <= half + ASSUMED_WALL_PARAMS.maxExtendM; s += res / 2) {
      const [i, j] = cellAt(sign * s);
      const key = `${i},${j}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const v = grid.get(i, j);
      if (v < -0.3) break; // driven over: the wall cannot be here
      reached = s;
      if (v > MAP_PARAMS.tauOcc && s > half + 0.12) break; // met another wall
      paint(i, j);
    }
    return reached;
  };
  const sPos = extend(1);
  const sNeg = extend(-1);
  const wall: AssumedWall = {
    t: nowMs, ax: mx - sNeg * ux, ay: my - sNeg * uy, bx: mx + sPos * ux, by: my + sPos * uy,
  };
  assumedWalls(grid).push(wall);
  return wall;
}

function cross(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

/**
 * A target the robot should not go for: it sits on an assumed wall (touching it again teaches
 * nothing), or the straight line to it crosses one (it is on the other side of a wall we assume).
 */
export function blockedByAssumed(grid: ChunkedGrid, from: { x: number; y: number }, to: { x: number; y: number }): boolean {
  if (!ASSUMED_WALL_PARAMS.enabled) return false;
  for (const w of assumedWalls(grid)) {
    const vx = w.bx - w.ax, vy = w.by - w.ay, L = Math.hypot(vx, vy);
    if (L < 0.3) continue;
    const ux = vx / L, uy = vy / L;
    const s = (to.x - w.ax) * ux + (to.y - w.ay) * uy;
    const d = Math.abs(cross(to.x - w.ax, to.y - w.ay, ux, uy));
    if (s > 0.12 && s < L - 0.12 && d < 0.12) return true;
    // Proper crossing of the inner part of the wall.
    const ax = w.ax + 0.08 * ux, ay = w.ay + 0.08 * uy, bx = w.bx - 0.08 * ux, by = w.by - 0.08 * uy;
    const d1 = cross(bx - ax, by - ay, from.x - ax, from.y - ay);
    const d2 = cross(bx - ax, by - ay, to.x - ax, to.y - ay);
    const d3 = cross(to.x - from.x, to.y - from.y, ax - from.x, ay - from.y);
    const d4 = cross(to.x - from.x, to.y - from.y, bx - from.x, by - from.y);
    if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  }
  return false;
}
