import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import { CHUNK_SIZE, type ChunkedGrid, type ChunkKey } from '../map/ChunkedGrid';
import type { CostMap } from './CostMap';
import { planRoute, type PlanFailure, type PlanOptions, type PlanSuccess } from './astar';
import { CARDINAL, cellKey, compareCells, NEIGHBORS, stepLength } from './gridCells';
import { PLANNING_PARAMS, type GridCell, type PlanningParams, type Waypoint } from './params';

export type FrontierSegment = {
  readonly cells: readonly GridCell[];
  readonly median: GridCell;
  readonly size: number;
};
export type FrontierCandidate = { segment: FrontierSegment; target: Waypoint; route: PlanSuccess; score: number };
export type FrontierFailure = { target: Waypoint; reason: PlanFailure['reason'] };
export type FrontierRanking = { ranked: FrontierCandidate[]; failures: FrontierFailure[] };
export type FrontierOptions = PlanOptions & { nowMs: number; blacklist?: FrontierBlacklist };

type FailureEntry = { target: Waypoint; count: number; blockedUntilMs?: number };

export class FrontierBlacklist {
  private entries: FailureEntry[] = [];

  constructor(private readonly params: PlanningParams = PLANNING_PARAMS) {}

  isBlocked(target: Waypoint, nowMs: number): boolean {
    return this.entries.some(entry => entry.blockedUntilMs !== undefined && entry.blockedUntilMs > nowMs &&
      distance(entry.target, target) <= this.params.frontierBlacklistRadiusM);
  }

  recordFailure(target: Waypoint, nowMs: number): void {
    this.entries = this.entries.filter(entry => entry.blockedUntilMs === undefined || entry.blockedUntilMs > nowMs);
    if (this.isBlocked(target, nowMs)) return;
    let nearest: FailureEntry | undefined;
    let bestDistance = Infinity;
    for (const entry of this.entries) {
      if (entry.blockedUntilMs !== undefined) continue;
      const d = distance(entry.target, target);
      if (d <= this.params.frontierBlacklistRadiusM && d < bestDistance) {
        nearest = entry;
        bestDistance = d;
      }
    }
    if (!nearest) {
      nearest = { target: { x: target.x, y: target.y }, count: 0 };
      this.entries.push(nearest);
    }
    if (++nearest.count >= this.params.frontierBlacklistFailures) {
      nearest.blockedUntilMs = nowMs + this.params.frontierBlacklistMs;
    }
  }

  clear(): void {
    this.entries = [];
  }
}

function distance(a: Waypoint, b: Waypoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export class FrontierTracker {
  private grid?: ChunkedGrid;
  private readonly revisions = new Map<ChunkKey, number>();
  private readonly byChunk = new Map<ChunkKey, GridCell[]>();
  private grouped?: readonly FrontierSegment[];

  constructor(private readonly params: PlanningParams = PLANNING_PARAMS) {}

  sync(grid: ChunkedGrid): void {
    if (this.grid !== grid) {
      this.grid = grid;
      this.revisions.clear();
      this.byChunk.clear();
      this.grouped = undefined;
    }
    const dirty = new Set<ChunkKey>();
    grid.forEachChunk((cx, cy, revision) => {
      const key = cellKey(cx, cy);
      if (this.revisions.get(key) === revision) return;
      this.revisions.set(key, revision);
      dirty.add(key);
      for (const [di, dj] of CARDINAL) dirty.add(cellKey(cx + di, cy + dj));
    });
    if (dirty.size === 0) return;
    this.grouped = undefined;
    grid.forEachChunk((cx, cy, _revision, data) => {
      const key = cellKey(cx, cy);
      if (!dirty.has(key)) return;
      const cells: GridCell[] = [];
      for (let index = 0; index < data.length; index++) {
        if (data[index]! / LOG_ODDS_SCALE >= this.params.tauFree) continue;
        const i = cx * CHUNK_SIZE + index % CHUNK_SIZE;
        const j = cy * CHUNK_SIZE + Math.floor(index / CHUNK_SIZE);
        if (CARDINAL.some(([di, dj]) => Math.abs(grid.get(i + di, j + dj)) <= this.params.unknownMaxAbsL)) cells.push([i, j]);
      }
      if (cells.length > 0) this.byChunk.set(key, cells);
      else this.byChunk.delete(key);
    });
  }

  get segments(): readonly FrontierSegment[] {
    if (!this.grid) return [];
    if (!this.grouped) {
      const cells = Array.from(this.byChunk.values()).flat().sort(compareCells);
      this.grouped = groupSegments(cells, this.grid.res, this.params);
    }
    return this.grouped;
  }

  rank(costMap: CostMap, start: Waypoint, { nowMs, blacklist, ...planOptions }: FrontierOptions): FrontierRanking {
    const ranked: FrontierCandidate[] = [];
    const failures: FrontierFailure[] = [];
    if (!this.grid) return { ranked, failures };
    this.sync(this.grid);
    costMap.sync(this.grid);
    const routes = new Map<ReturnType<typeof cellKey>, ReturnType<typeof planRoute>>();
    for (const segment of this.segments) {
      const cell = adjustTarget(segment.median, this.grid, costMap, this.params.tauFree);
      if (!cell) continue;
      const target = costMap.cellToWorld(...cell);
      if (blacklist?.isBlocked(target, nowMs)) continue;
      const key = cellKey(...cell);
      let route = routes.get(key);
      if (!route) {
        route = planRoute(costMap, start, target, planOptions);
        routes.set(key, route);
        if (!route.ok) failures.push({ target, reason: route.reason });
      }
      if (route.ok) ranked.push({ segment, target, route, score: Math.pow(segment.size, this.params.frontierScoreAlpha) / (1 + route.cost) });
    }
    // Stable sort preserves traversal order for equal scores.
    ranked.sort((a, b) => b.score - a.score);
    return { ranked, failures };
  }
}

function groupSegments(cells: readonly GridCell[], res: number, params: PlanningParams): FrontierSegment[] {
  const remaining = new Map(cells.map(cell => [cellKey(...cell), cell]));
  const segments: FrontierSegment[] = [];
  for (const first of cells) {
    if (!remaining.delete(cellKey(...first))) continue;
    const stack = [first];
    const component: GridCell[][] = [[first]];
    let segment = component[0]!;
    let size = 1;
    let traveled = 0;
    while (stack.length > 0) {
      const [i, j] = stack[stack.length - 1]!;
      const next = NEIGHBORS.find(([di, dj]) => remaining.has(cellKey(i + di, j + dj)));
      if (!next) {
        stack.pop();
        const parent = stack[stack.length - 1];
        if (parent) traveled += stepLength(i - parent[0], j - parent[1]) * res;
        continue;
      }
      const [di, dj] = next;
      const key = cellKey(i + di, j + dj);
      const cell = remaining.get(key)!;
      remaining.delete(key);
      stack.push(cell);
      size++;
      // Backtracking counts toward along-frontier length but never toward segment size.
      traveled += stepLength(di, dj) * res;
      if (traveled > params.frontierMaxSegmentM + Number.EPSILON) {
        traveled = 0;
        segment = [];
        component.push(segment);
      }
      segment.push(cell);
    }
    if (size >= params.frontierMinCells) {
      for (const part of component) segments.push({ cells: part, median: part[Math.floor(part.length / 2)]!, size: part.length });
    }
  }
  return segments;
}

function adjustTarget(median: GridCell, grid: ChunkedGrid, costMap: CostMap, tauFree: number): GridCell | undefined {
  const { hardInflationCells, softInflationCells } = costMap.params;
  const maxSteps = hardInflationCells + softInflationCells + 1;
  const seen = new Set([cellKey(...median)]);
  const queue = [{ cell: median, steps: 0 }];
  for (const { cell: [i, j], steps } of queue) {
    if (grid.get(i, j) < tauFree && Number.isFinite(costMap.traversalCost(i, j))) return [i, j];
    if (steps >= maxSteps) continue;
    for (const [di, dj] of NEIGHBORS) {
      const cell: GridCell = [i + di, j + dj];
      const key = cellKey(...cell);
      if (seen.has(key) || costMap.cellKind(...cell) === 'blocked') continue;
      if (di !== 0 && dj !== 0 && (costMap.cellKind(i + di, j) === 'blocked' || costMap.cellKind(i, j + dj) === 'blocked')) continue;
      seen.add(key);
      queue.push({ cell, steps: steps + 1 });
    }
  }
  return undefined;
}
