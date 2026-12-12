import { CHUNK_SIZE, type ChunkedGrid, type ChunkKey } from '../map/ChunkedGrid';
import { MAP_PARAMS } from '../map/params';
import { cellKey } from './gridCells';
import { PLANNING_PARAMS, type CellCostKind, type GridCell, type PlanningParams, type PredictedPenaltyFn, type Waypoint } from './params';

const Code = {
  Free: 0, Unknown: 1, Soft: 2, SoftUnknown: 3, Hard: 4, Blocked: 5,
} as const;
const KINDS: readonly CellCostKind[] = ['free', 'unknown', 'soft', 'soft', 'hard', 'blocked'];

export class CostMap {
  private grid?: ChunkedGrid;
  // A* probes adjacent cells repeatedly. Cache misses (unknown chunks) too.
  private lastCx = NaN;
  private lastCy = NaN;
  private lastChunk?: Uint8Array;
  private readonly revisions = new Map<ChunkKey, number>();
  private readonly chunks = new Map<ChunkKey, Uint8Array>();

  constructor(grid?: ChunkedGrid, readonly params: PlanningParams = PLANNING_PARAMS) {
    if (grid) this.sync(grid);
  }

  get res(): number {
    return this.grid?.res ?? MAP_PARAMS.res;
  }

  sync(grid: ChunkedGrid): void {
    this.lastCx = NaN;
    if (this.grid !== grid) {
      this.grid = grid;
      this.revisions.clear();
      this.chunks.clear();
    }
    const dirty = new Map<ChunkKey, GridCell>();
    const ring = Math.ceil(this.inflationRadius / CHUNK_SIZE);
    grid.forEachChunk((cx, cy, revision) => {
      const key = cellKey(cx, cy);
      if (this.revisions.get(key) === revision) return;
      this.revisions.set(key, revision);
      for (let y = cy - ring; y <= cy + ring; y++) {
        for (let x = cx - ring; x <= cx + ring; x++) dirty.set(cellKey(x, y), [x, y]);
      }
    });
    for (const [key, [cx, cy]] of dirty) {
      const chunk = this.buildChunk(grid, cx, cy);
      if (chunk) this.chunks.set(key, chunk);
      else this.chunks.delete(key);
    }
  }

  worldToCell(x: number, y: number): GridCell {
    return [Math.floor(x / this.res), Math.floor(y / this.res)];
  }

  cellToWorld(i: number, j: number): Waypoint {
    return { x: (i + 0.5) * this.res, y: (j + 0.5) * this.res };
  }

  cellKind(i: number, j: number): CellCostKind {
    return KINDS[this.codeAt(i, j)] ?? 'unknown';
  }

  traversalCost(i: number, j: number, safeRoute = false, predictedPenalty?: PredictedPenaltyFn): number {
    const code = this.codeAt(i, j);
    // Inflation changes the cost, not whether a cell has been observed.
    if (code >= Code.Hard || (safeRoute && (code === Code.Unknown || code === Code.SoftUnknown))) return Infinity;
    const base = code === Code.Free ? 1 : code === Code.Unknown
      ? this.params.unknownCostMultiplier : this.params.softCostMultiplier;
    const penalty = predictedPenalty?.(i, j) ?? 0;
    // Invalid predictions never make a cell impassable or cheaper.
    return base + (Number.isFinite(penalty) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, penalty)) : 0);
  }

  // Chebyshev clearance within the inflation radius; Infinity means no nearby obstacle.
  obstacleDistanceCells(i: number, j: number): number {
    for (let d = 0; d <= this.inflationRadius; d++) {
      for (let dj = -d; dj <= d; dj++) {
        for (let di = -d; di <= d; di++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) === d && this.codeAt(i + di, j + dj) === Code.Blocked) return d;
        }
      }
    }
    return Infinity;
  }

  private get inflationRadius(): number {
    return this.params.hardInflationCells + this.params.softInflationCells;
  }

  private codeAt(i: number, j: number): number {
    const cx = Math.floor(i / CHUNK_SIZE);
    const cy = Math.floor(j / CHUNK_SIZE);
    if (cx !== this.lastCx || cy !== this.lastCy) {
      this.lastCx = cx;
      this.lastCy = cy;
      this.lastChunk = this.chunks.get(cellKey(cx, cy));
    }
    return this.lastChunk?.[i - cx * CHUNK_SIZE + (j - cy * CHUNK_SIZE) * CHUNK_SIZE] ?? Code.Unknown;
  }

  private buildChunk(grid: ChunkedGrid, cx: number, cy: number): Uint8Array | undefined {
    const { tauBlock, unknownMaxAbsL, hardInflationCells } = this.params;
    const x = cx * CHUNK_SIZE;
    const y = cy * CHUNK_SIZE;
    const endX = x + CHUNK_SIZE;
    const endY = y + CHUNK_SIZE;
    const radius = this.inflationRadius;
    const codes = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE);
    codes.fill(Code.Unknown);
    let nonUnknown = false;

    for (let j = y - radius; j < endY + radius; j++) {
      for (let i = x - radius; i < endX + radius; i++) {
        const l = grid.get(i, j);
        if (l > tauBlock) {
          for (let v = Math.max(y, j - radius); v < Math.min(endY, j + radius + 1); v++) {
            for (let u = Math.max(x, i - radius); u < Math.min(endX, i + radius + 1); u++) {
              const index = u - x + (v - y) * CHUNK_SIZE;
              const d = Math.max(Math.abs(u - i), Math.abs(v - j));
              const code = d === 0 ? Code.Blocked : d <= hardInflationCells ? Code.Hard : Code.SoftUnknown;
              codes[index] = Math.max(code, codes[index] ?? Code.Unknown);
              nonUnknown = true;
            }
          }
        }
      }
    }

    if (grid.chunkRevision(cx, cy) !== undefined) {
      for (let j = y; j < endY; j++) {
        for (let i = x; i < endX; i++) {
          const index = i - x + (j - y) * CHUNK_SIZE;
          const code = codes[index];
          if ((code === Code.Unknown || code === Code.SoftUnknown) && grid.get(i, j) < -unknownMaxAbsL) {
            codes[index] = code === Code.Unknown ? Code.Free : Code.Soft;
            nonUnknown = true;
          }
        }
      }
    }
    return nonUnknown ? codes : undefined;
  }
}
