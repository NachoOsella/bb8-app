import type { Point } from '../map/params';
import type { CostMap } from './CostMap';
import { cellKey, NEIGHBORS, stepLength } from './gridCells';
import type { GridCell, PredictedPenaltyFn, Waypoint } from './params';

export type PlanOptions = { safeRoute?: boolean; predictedPenalty?: PredictedPenaltyFn; maxExpandedNodes?: number };
// Cells and cost are for the unsmoothed route, including the escape prefix if present.
export type PlanSuccess = { ok: true; cells: readonly GridCell[]; waypoints: readonly Waypoint[]; cost: number };
export type PlanFailure = { ok: false; reason: 'goal-blocked' | 'no-route' | 'node-limit' };
export type PlanResult = PlanSuccess | PlanFailure;

// Exact packing for common signed cell coordinates. Keep the original string fallback for
// unbounded maps. Number and string keys are disjoint even when a search crosses the boundary.
function searchKey(i: number, j: number): number | string {
  return i >= -32768 && i < 32768 && j >= -32768 && j < 32768
    ? i * 65536 + j : cellKey(i, j);
}
type CellKey = ReturnType<typeof searchKey>;
type Passable = (i: number, j: number) => boolean;
type Node = { cell: GridCell; key: CellKey; g: number; h: number; seq: number; parent?: Node };

type PathLink = { cell: GridCell; parent?: PathLink };
type Escape = { cell: GridCell; cost: number; parent?: Escape };

function compareNodes(a: Node, b: Node): number {
  return (a.g + a.h) - (b.g + b.h) || a.h - b.h || a.seq - b.seq;
}

class OpenSet {
  private readonly nodes: Node[] = [];

  push(node: Node): void {
    const nodes = this.nodes;
    let i = nodes.length;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      const other = nodes[parent]!;
      if (compareNodes(node, other) >= 0) break;
      nodes[i] = other;
      i = parent;
    }
    nodes[i] = node;
  }

  pop(): Node | undefined {
    const nodes = this.nodes;
    const first = nodes[0];
    const last = nodes.pop();
    if (!last || nodes.length === 0) return first;
    let i = 0;
    while (2 * i + 1 < nodes.length) {
      const left = 2 * i + 1;
      const right = left + 1;
      const child = right < nodes.length && compareNodes(nodes[right]!, nodes[left]!) < 0 ? right : left;
      if (compareNodes(last, nodes[child]!) <= 0) break;
      nodes[i] = nodes[child]!;
      i = child;
    }
    nodes[i] = last;
    return first;
  }
}

export function planRoute(costMap: CostMap, start: Point, goal: Point, options: PlanOptions = {}): PlanResult {
  const startCell = costMap.worldToCell(start.x, start.y);
  const goalCell = costMap.worldToCell(goal.x, goal.y);
  if (!goalCell.every(Number.isSafeInteger)) return { ok: false, reason: 'goal-blocked' };
  if (!startCell.every(Number.isSafeInteger)) return { ok: false, reason: 'no-route' };
  const { safeRoute = false, predictedPenalty, maxExpandedNodes = costMap.params.maxExpandedNodes } = options;
  const limit = Number.isFinite(maxExpandedNodes) ? Math.max(0, Math.floor(maxExpandedNodes)) : costMap.params.maxExpandedNodes;
  const passable: Passable = (i, j) => Number.isFinite(costMap.traversalCost(i, j, safeRoute));
  if (!passable(...goalCell)) return { ok: false, reason: 'goal-blocked' };

  const escape = findExit(costMap, startCell, passable, safeRoute, predictedPenalty);
  if (!escape) return { ok: false, reason: 'no-route' };
  const exit = escape.cell;
  const goalKey = searchKey(...goalCell);
  const open = new OpenSet();
  const best = new Map<CellKey, number>();
  let seq = 0;
  let expanded = 0;
  function enqueue(i: number, j: number, g: number, parent?: Node) {
    const key = searchKey(i, j);
    if (g >= (best.get(key) ?? Infinity)) return;
    best.set(key, g);
    const cell: GridCell = [i, j];
    open.push({ cell, key, g, h: octile(cell, goalCell), seq: seq++, parent });
  }
  enqueue(...exit, 0);

  for (let node = open.pop(); node; node = open.pop()) {
    if (best.get(node.key) !== node.g) continue;
    if (node.key === goalKey) {
      const prefix = trace(escape);
      const route = trace(node);
      const escapeWaypoints = prefix.slice(1).map(cell => costMap.cellToWorld(...cell));
      const anchor = escapeWaypoints[escapeWaypoints.length - 1] ?? start;
      return {
        ok: true,
        cells: [...prefix.slice(0, -1), ...route],
        waypoints: [...escapeWaypoints, ...smooth(costMap, route, anchor, goal, passable)],
        cost: escape.cost + node.g,
      };
    }
    if (expanded >= limit) return { ok: false, reason: 'node-limit' };
    expanded++;
    const [i, j] = node.cell;
    for (const [di, dj] of NEIGHBORS) {
      if (!diagonalAllowed(passable, i, j, di, dj)) continue;
      const cost = costMap.traversalCost(i + di, j + dj, safeRoute, predictedPenalty);
      if (Number.isFinite(cost)) enqueue(i + di, j + dj, node.g + stepLength(di, dj) * cost, node);
    }
  }
  return { ok: false, reason: 'no-route' };
}

function octile([i, j]: GridCell, [u, v]: GridCell): number {
  const dx = Math.abs(i - u);
  const dy = Math.abs(j - v);
  return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
}

function diagonalAllowed(passable: Passable, i: number, j: number, di: number, dj: number): boolean {
  return di === 0 || dj === 0 || (passable(i + di, j) && passable(i, j + dj));
}

function findExit(costMap: CostMap, start: GridCell, passable: Passable, safeRoute: boolean,
  predictedPenalty?: PredictedPenaltyFn): Escape | undefined {
  const first: Escape = { cell: start, cost: 0 };
  if (passable(...start)) return first;
  const startKind = costMap.cellKind(...start);
  if (startKind !== 'hard' && startKind !== 'blocked') return undefined;

  const queue = [first];
  const seen = new Set<CellKey>([cellKey(...start)]);
  // The strict clearance gradient bounds the search to the inflation radius plus the exit step.
  for (const current of queue) {
    const [i, j] = current.cell;
    const clearance = costMap.obstacleDistanceCells(i, j);
    for (const [di, dj] of NEIGHBORS) {
      if (!diagonalAllowed(passable, i, j, di, dj)) continue;
      const cell: GridCell = [i + di, j + dj];
      const key = cellKey(...cell);
      if (seen.has(key) || costMap.obstacleDistanceCells(...cell) <= clearance) continue;
      seen.add(key);
      const cost = costMap.traversalCost(...cell, safeRoute, predictedPenalty);
      const next = { cell, cost: current.cost + stepLength(di, dj) * (Number.isFinite(cost) ? cost : 1), parent: current };
      if (Number.isFinite(cost)) return next;
      if (costMap.cellKind(...cell) === 'hard') queue.push(next);
    }
  }
  return undefined;
}

function trace(last: PathLink): GridCell[] {
  const cells: GridCell[] = [];
  for (let node: PathLink | undefined = last; node; node = node.parent) cells.push(node.cell);
  return cells.reverse();
}

function smooth(costMap: CostMap, cells: readonly GridCell[], start: Waypoint, goal: Waypoint, passable: Passable): Waypoint[] {
  const candidates = [start];
  for (let k = 0; k < cells.length; k++) {
    const [i, j] = cells[k]!;
    const prev = cells[k - 1];
    const next = cells[k + 1];
    if (prev && next && i - prev[0] === next[0] - i && j - prev[1] === next[1] - j) continue;
    candidates.push(costMap.cellToWorld(i, j));
  }
  candidates.push({ x: goal.x, y: goal.y });

  const waypoints: Waypoint[] = [];
  for (let anchor = 0; anchor < candidates.length - 1;) {
    // Consecutive candidates follow A* edges or are in the same cell.
    let next = anchor + 1;
    while (next + 1 < candidates.length && lineClear(costMap, candidates[anchor]!, candidates[next + 1]!, passable)) next++;
    waypoints.push(candidates[next]!);
    anchor = next;
  }
  return waypoints;
}

function lineClear(costMap: CostMap, from: Waypoint, to: Waypoint, passable: Passable): boolean {
  let [i, j] = costMap.worldToCell(from.x, from.y);
  const [endI, endJ] = costMap.worldToCell(to.x, to.y);
  const di = Math.sign(endI - i);
  const dj = Math.sign(endJ - j);
  const x = from.x / costMap.res;
  const y = from.y / costMap.res;
  const dx = to.x / costMap.res - x;
  const dy = to.y / costMap.res - y;
  const onVerticalEdge = dx === 0 && dy !== 0 && x === i;
  const onHorizontalEdge = dy === 0 && dx !== 0 && y === j;
  // Visit both sides when the line follows a grid edge or crosses an exact corner.
  for (;;) {
    if (!passable(i, j) || (onVerticalEdge && !passable(i - 1, j)) || (onHorizontalEdge && !passable(i, j - 1))) return false;
    if (i === endI && j === endJ) return true;
    const crossX = i === endI ? Infinity : (i + (di > 0 ? 1 : 0) - x) / dx;
    const crossY = j === endJ ? Infinity : (j + (dj > 0 ? 1 : 0) - y) / dy;
    if (Math.abs(crossX - crossY) <= 4 * Number.EPSILON) {
      if (!diagonalAllowed(passable, i, j, di, dj)) return false;
      i += di;
      j += dj;
    } else if (crossX < crossY) i += di;
    else j += dj;
  }
}
