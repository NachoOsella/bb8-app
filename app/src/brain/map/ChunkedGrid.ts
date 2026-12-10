import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import { MAP_PARAMS } from './params';

export const CHUNK_SIZE = 16;
const CHUNK_AREA = CHUNK_SIZE * CHUNK_SIZE;

export type ChunkKey = `${number},${number}`;
export type ChunkSnapshot = { key: ChunkKey; revision: number; data: Int8Array };
export type MapSnapshot = { sourceParticleId: number; fullRefresh: boolean; res: number; chunks: ChunkSnapshot[] };
type Chunk = { ownerId: number | null; revision: number; data: Int8Array };

export class ChunkedGrid {
  private readonly chunks = new Map<ChunkKey, Chunk>();
  private readonly qMin: number;
  private readonly qMax: number;

  constructor(
    readonly ownerId = 0,
    readonly res = MAP_PARAMS.res,
    readonly lMin = MAP_PARAMS.lMin,
    readonly lMax = MAP_PARAMS.lMax,
  ) {
    this.qMin = Math.max(-127, Math.round(lMin * LOG_ODDS_SCALE));
    this.qMax = Math.min(127, Math.round(lMax * LOG_ODDS_SCALE));
  }

  cloneForOwner(newOwnerId: number): ChunkedGrid {
    const clone = new ChunkedGrid(newOwnerId, this.res, this.lMin, this.lMax);
    for (const [key, chunk] of this.chunks) {
      // Neither branch may modify shared bytes, including the original owner.
      chunk.ownerId = null;
      clone.chunks.set(key, chunk);
    }
    return clone;
  }

  get(i: number, j: number): number {
    const cx = Math.floor(i / CHUNK_SIZE);
    const cy = Math.floor(j / CHUNK_SIZE);
    return (this.chunks.get(`${cx},${cy}`)?.data[cellIndex(i, j, cx, cy)] ?? 0) / LOG_ODDS_SCALE;
  }

  add(i: number, j: number, delta: number): void {
    const cx = Math.floor(i / CHUNK_SIZE);
    const cy = Math.floor(j / CHUNK_SIZE);
    const key: ChunkKey = `${cx},${cy}`;
    const index = cellIndex(i, j, cx, cy);
    let chunk = this.chunks.get(key);
    const current = chunk?.data[index] ?? 0;
    const q = Math.min(this.qMax, Math.max(this.qMin, Math.round(current + delta * LOG_ODDS_SCALE)));
    if (q === current) return;

    if (!chunk || chunk.ownerId !== this.ownerId) {
      chunk = {
        ownerId: this.ownerId,
        revision: chunk?.revision ?? 0,
        data: chunk?.data.slice() ?? new Int8Array(CHUNK_AREA),
      };
      this.chunks.set(key, chunk);
    }
    chunk.data[index] = q;
    chunk.revision++;
  }

  get chunkCount(): number {
    return this.chunks.size;
  }

  chunkRevision(cx: number, cy: number): number | undefined {
    return this.chunks.get(`${cx},${cy}`)?.revision;
  }

  forEachChunk(visit: (cx: number, cy: number, revision: number, data: Readonly<Int8Array>) => void): void {
    for (const [key, { revision, data }] of this.chunks) {
      const separator = key.indexOf(',');
      // The bytes are borrowed for the visit; callers must not mutate or retain them.
      visit(Number(key.slice(0, separator)), Number(key.slice(separator + 1)), revision, data);
    }
  }

  canIncrementFrom(lastRevisions: ReadonlyMap<ChunkKey, number>): boolean {
    for (const [key, revision] of lastRevisions) {
      const chunk = this.chunks.get(key);
      if (!chunk || revision > chunk.revision) return false;
    }
    return true;
  }

  exportSnapshot(lastRevisions?: ReadonlyMap<ChunkKey, number>, fullRefresh = !lastRevisions): MapSnapshot {
    const chunks: ChunkSnapshot[] = [];
    for (const [key, { revision, data }] of this.chunks) {
      if (fullRefresh || revision > (lastRevisions?.get(key) ?? -1)) {
        chunks.push({ key, revision, data: data.slice() });
      }
    }
    return { sourceParticleId: this.ownerId, fullRefresh, res: this.res, chunks };
  }
}

function cellIndex(i: number, j: number, cx: number, cy: number): number {
  return i - cx * CHUNK_SIZE + (j - cy * CHUNK_SIZE) * CHUNK_SIZE;
}
