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
export type FrontierRanking = { ranked: FrontierCandidate[]; failures: FrontierFailure[]; retryAt?: number };
export type FrontierOptions = PlanOptions & { nowMs: number; blacklist?: FrontierBlacklist };

type FailureEntry = { target: Waypoint; count: number; blockedUntilMs?: number };

const RANKED_LIMIT = 3;

export class FrontierBlacklist {
  private entries: FailureEntry[] = [];

  constructor(private readonly params: PlanningParams = PLANNING_PARAMS) {}

  isBlocked(target: Waypoint, nowMs: number): boolean {
    return this.blockedUntil(target, nowMs) > nowMs;
  }

  blockedUntil(target: Waypoint, nowMs: number): number {
    let until = nowMs;
    for (const entry of this.entries) {
      if (entry.blockedUntilMs !== undefined && entry.blockedUntilMs > until &&
          distance(entry.target, target) <= this.params.frontierBlacklistRadiusM) until = entry.blockedUntilMs;
    }
    return until;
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
        if (data[index]! / LOG_ODDS_SCALE >= this.params.frontierFreeMaxL) continue;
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
    const grid = this.grid;
    const [si, sj] = costMap.worldToCell(start.x, start.y);
    const probes = this.segments.flatMap(segment =>
      probeTargets(segment, grid, costMap, this.params, start, blacklist, nowMs).map(({ cell, target, steps, blockedUntil }) => {
        const dx = Math.abs(si - cell[0]);
        const dy = Math.abs(sj - cell[1]);
        const minCost = Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
        // Favor large gaps over spending the session tracing narrow unknown slivers.
        const gain = Math.pow(segment.size, this.params.frontierScoreAlpha) * steps ** 2;
        return { segment, cell, target, gain, bound: gain / (1 + minCost * costMap.res), blockedUntil };
      }),
    );
    probes.sort((a, b) => a.blockedUntil - b.blockedUntil || b.bound - a.bound);
    const considered = new Set<ReturnType<typeof cellKey>>();
    let retryAt: number | undefined;
    for (const { segment, cell, target, gain, bound, blockedUntil } of probes) {
      if (blockedUntil > nowMs && (ranked.length || retryAt !== undefined)) break;
      // The remaining probes cannot improve the shortlist even with an unobstructed route.
      if (ranked.length === RANKED_LIMIT && bound < ranked[RANKED_LIMIT - 1]!.score) break;
      const key = cellKey(...cell);
      if (considered.has(key)) continue;
      considered.add(key);
      const route = planRoute(costMap, start, target, planOptions);
      if (!route.ok) {
        if (blockedUntil === nowMs) failures.push({ target, reason: route.reason });
        continue;
      }
      if (blockedUntil > nowMs) retryAt = blockedUntil;
      else {
        ranked.push({ segment, target, route, score: gain / (1 + route.cost * costMap.res) });
        ranked.sort((a, b) => b.score - a.score);
        if (ranked.length > RANKED_LIMIT) ranked.pop();
      }
    }
    return { ranked, failures, retryAt };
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

export type FrontierProbe = { cell: GridCell; target: Waypoint; steps: number; blockedUntil: number; offset: number };
type Probe = FrontierProbe;

/** Deepest traversable unknown cell reached outward from the segment, one per cardinal direction. */
export function probeTargets(segment: FrontierSegment, grid: ChunkedGrid, costMap: CostMap, params: PlanningParams,
  start: Waypoint, blacklist: FrontierBlacklist | undefined, nowMs: number): Probe[] {
  // A free median alone reveals nothing with contact-only sensing. Keep an outward probe per direction.
  const maxSteps = Math.ceil(params.frontierProbeM / grid.res);
  const best: (Probe | undefined)[] = [];
  for (const [i, j] of segment.cells) {
    if (!Number.isFinite(costMap.traversalCost(i, j))) continue;
    const offset = Math.abs(i - segment.median[0]) + Math.abs(j - segment.median[1]);
    for (const [direction, [di, dj]] of CARDINAL.entries()) {
      for (let step = 1; step <= maxSteps; step++) {
        const cell: GridCell = [i + step * di, j + step * dj];
        if (Math.abs(grid.get(...cell)) > params.unknownMaxAbsL || !Number.isFinite(costMap.traversalCost(...cell))) break;
        const target = costMap.cellToWorld(...cell);
        if (distance(start, target) < grid.res / 2) continue;
        const blockedUntil = blacklist?.blockedUntil(target, nowMs) ?? nowMs;
        const previous = best[direction];
        if (!previous || blockedUntil < previous.blockedUntil ||
            (blockedUntil === previous.blockedUntil && (step > previous.steps || (step === previous.steps && offset < previous.offset)))) {
          best[direction] = { cell, target, steps: step, blockedUntil, offset };
        }
      }
    }
  }
  return best.filter((probe): probe is Probe => probe !== undefined);
}
