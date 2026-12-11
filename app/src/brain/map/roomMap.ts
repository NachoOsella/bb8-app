import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import { CHUNK_SIZE, ChunkedGrid } from './ChunkedGrid';
import { MAP_PARAMS } from './params';

// Doc 07 §10 and ADR-026: a saved room is the best map as a dense log-odds grid plus metadata.
export const ROOM_MAP_FORMAT = 'bb8-room-map';
export const ROOM_MAP_VERSION = 1;

export const ROOM_PARAMS = {
  /** Gradual forgetting: L is multiplied by this per day of age when a room is loaded (doc 07 §10). */
  forgetPerDay: 0.98,
  /** A 100 m × 100 m room at 5 cm cells; anything bigger is a corrupt or foreign file. */
  maxCells: 4_000_000,
};

export type RoomMapMeta = Readonly<{
  format: typeof ROOM_MAP_FORMAT;
  version: typeof ROOM_MAP_VERSION;
  roomId: string;
  name: string;
  /** Cell size in meters and the quantization of the stored log-odds. */
  res: number;
  logOddsScale: number;
  /** Cell (originI, originJ) is cells[0]; rows run along +i, one row per j. */
  originI: number;
  originJ: number;
  width: number;
  height: number;
  /** FNV-1a 32-bit hash of the cell bytes; a torn or foreign file fails it. */
  checksum: number;
  createdAtMs: number;
  savedAtMs: number;
}>;

export type RoomMap = Readonly<{ meta: RoomMapMeta; cells: Int8Array }>;
export type RoomInfo = Pick<RoomMapMeta, 'roomId' | 'name' | 'createdAtMs' | 'savedAtMs'>;

const ROOM_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function isRoomId(value: string): boolean {
  return ROOM_ID.test(value);
}

/** Copies the grid's touched area, the map frame anchored at home (doc 07 §5.5), into one dense block. */
export function encodeRoomMap(grid: ChunkedGrid, info: RoomInfo): RoomMap {
  if (!isRoomId(info.roomId)) throw new RangeError('Invalid room id');
  let minI = Infinity;
  let minJ = Infinity;
  let maxI = -Infinity;
  let maxJ = -Infinity;
  grid.forEachChunk((cx, cy, _revision, data) => {
    if (!data.some(q => q !== 0)) return;
    minI = Math.min(minI, cx * CHUNK_SIZE);
    minJ = Math.min(minJ, cy * CHUNK_SIZE);
    maxI = Math.max(maxI, (cx + 1) * CHUNK_SIZE - 1);
    maxJ = Math.max(maxJ, (cy + 1) * CHUNK_SIZE - 1);
  });
  const empty = minI === Infinity;
  const originI = empty ? 0 : minI;
  const originJ = empty ? 0 : minJ;
  const width = empty ? 0 : maxI - minI + 1;
  const height = empty ? 0 : maxJ - minJ + 1;
  if (width * height > ROOM_PARAMS.maxCells) throw new RangeError('Map too large to save');
  const cells = new Int8Array(width * height);
  grid.forEachChunk((cx, cy, _revision, data) => {
    for (let index = 0; index < data.length; index++) {
      const q = data[index]!;
      if (q === 0) continue;
      const i = cx * CHUNK_SIZE + (index % CHUNK_SIZE);
      const j = cy * CHUNK_SIZE + Math.floor(index / CHUNK_SIZE);
      cells[(j - originJ) * width + (i - originI)] = q;
    }
  });
  return {
    meta: {
      format: ROOM_MAP_FORMAT, version: ROOM_MAP_VERSION, ...info,
      res: grid.res, logOddsScale: LOG_ODDS_SCALE, originI, originJ, width, height, checksum: checksum(cells),
    },
    cells,
  };
}

export type DecodeOptions = { nowMs: number; res?: number; lMin?: number; lMax?: number; forgetPerDay?: number };

/**
 * Rebuilds a grid for a new session that starts at home. Throws on a file this version cannot trust:
 * another format, resolution or quantization, a size that disagrees with the bytes, or a failed checksum.
 */
export function decodeRoomMap({ meta, cells }: RoomMap, options: DecodeOptions): ChunkedGrid {
  const { nowMs, res = MAP_PARAMS.res, lMin = MAP_PARAMS.lMin, lMax = MAP_PARAMS.lMax } = options;
  if (meta.format !== ROOM_MAP_FORMAT || meta.version !== ROOM_MAP_VERSION) throw new RangeError('Unknown room map format');
  if (meta.res !== res) throw new RangeError(`Room map uses ${meta.res} m cells, not ${res} m`);
  if (meta.logOddsScale !== LOG_ODDS_SCALE) throw new RangeError('Room map uses another log-odds scale');
  if (cells.length !== meta.width * meta.height) throw new RangeError('Room map size does not match its cells');
  if (checksum(cells) !== meta.checksum) throw new RangeError('Room map is damaged (checksum mismatch)');
  const gamma = forgetFactor(nowMs - meta.savedAtMs, options.forgetPerDay ?? ROOM_PARAMS.forgetPerDay);
  const grid = new ChunkedGrid(0, res, lMin, lMax);
  for (let row = 0; row < meta.height; row++) {
    for (let col = 0; col < meta.width; col++) {
      const q = Math.round(cells[row * meta.width + col]! * gamma);
      if (q !== 0) grid.add(meta.originI + col, meta.originJ + row, q / LOG_ODDS_SCALE);
    }
  }
  return grid;
}

/** γ ∈ (0, 1] from the map's age; a clock set backwards forgets nothing. */
export function forgetFactor(ageMs: number, perDay = ROOM_PARAMS.forgetPerDay): number {
  const days = Math.max(0, ageMs) / 86_400_000;
  return Math.min(1, Math.max(Number.MIN_VALUE, perDay ** days));
}

/** Checks parsed JSON against the metadata shape; returns null for anything else. */
export function parseRoomMapMeta(value: unknown): RoomMapMeta | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const ints = ['originI', 'originJ', 'width', 'height', 'checksum'] as const;
  const numbers = ['res', 'logOddsScale', 'createdAtMs', 'savedAtMs'] as const;
  if (v.format !== ROOM_MAP_FORMAT || v.version !== ROOM_MAP_VERSION) return null;
  if (typeof v.roomId !== 'string' || !isRoomId(v.roomId) || typeof v.name !== 'string') return null;
  if (!ints.every(key => Number.isInteger(v[key])) || !numbers.every(key => Number.isFinite(v[key]))) return null;
  if ((v.width as number) < 0 || (v.height as number) < 0) return null;
  if ((v.width as number) * (v.height as number) > ROOM_PARAMS.maxCells) return null;
  return v as RoomMapMeta;
}

function checksum(cells: Int8Array): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < cells.length; index++) {
    hash ^= cells[index]! & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
