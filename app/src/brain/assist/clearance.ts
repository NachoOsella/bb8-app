import type { ChunkedGrid } from '../map/ChunkedGrid';
import { MAP_PARAMS } from '../map/params';

/** Cells around the robot the field covers, each side of its cell (doc 20 §3: 1.2 m at 5 cm). */
const DEFAULT_HALF_CELLS = 24;
const FAR = 10; // m, clearance where the map knows nothing

/**
 * Clearance to what the live map knows (doc 20 §3): distance from the robot's surface to the nearest cell the
 * mapper marked occupied (log-odds above tauOcc), treating each occupied cell as a disc of half a cell.
 * Unknown and free space count as free. Built once per assist decision in a local window around the robot
 * with an exact Euclidean distance transform (Felzenszwalb–Huttenlocher), then read bilinearly.
 */
export class ClearanceField {
  private readonly dist: Float32Array;
  private readonly size: number;
  private readonly i0: number;
  private readonly j0: number;
  readonly occupiedCells: number;

  private constructor(
    private readonly res: number, i0: number, j0: number, size: number, dist: Float32Array, occupied: number,
    private readonly robotRadius: number,
  ) {
    this.i0 = i0;
    this.j0 = j0;
    this.size = size;
    this.dist = dist;
    this.occupiedCells = occupied;
  }

  static fromGrid(
    grid: ChunkedGrid, x: number, y: number,
    { tauOcc = MAP_PARAMS.tauOcc, robotRadius = MAP_PARAMS.rRobot, halfCells = DEFAULT_HALF_CELLS } = {},
  ): ClearanceField {
    const res = grid.res;
    const size = 2 * halfCells + 1;
    const i0 = Math.floor(x / res) - halfCells;
    const j0 = Math.floor(y / res) - halfCells;
    const inf = 1e12;
    const f = new Float64Array(size * size);
    let occupied = 0;
    for (let b = 0; b < size; b++) {
      for (let a = 0; a < size; a++) {
        const solid = grid.get(i0 + a, j0 + b) > tauOcc;
        if (solid) occupied++;
        f[b * size + a] = solid ? 0 : inf;
      }
    }
    const dist = new Float32Array(size * size);
    if (occupied === 0) {
      dist.fill(FAR);
      return new ClearanceField(res, i0, j0, size, dist, 0, robotRadius);
    }
    const line = new Float64Array(size);
    const out = new Float64Array(size);
    const v = new Int32Array(size);
    const z = new Float64Array(size + 1);
    // Columns, then rows: squared distances in cells².
    for (let a = 0; a < size; a++) {
      for (let b = 0; b < size; b++) line[b] = f[b * size + a]!;
      edt1d(line, size, out, v, z);
      for (let b = 0; b < size; b++) f[b * size + a] = out[b]!;
    }
    for (let b = 0; b < size; b++) {
      for (let a = 0; a < size; a++) line[a] = f[b * size + a]!;
      edt1d(line, size, out, v, z);
      for (let a = 0; a < size; a++) dist[b * size + a] = Math.min(FAR, Math.sqrt(out[a]!) * res);
    }
    return new ClearanceField(res, i0, j0, size, dist, occupied, robotRadius);
  }

  /** Clearance in m between the robot surface centred at (x, y) and the nearest known obstacle. */
  at(x: number, y: number): number {
    if (this.occupiedCells === 0) return FAR;
    const { res, size, dist } = this;
    // Cell centres sit at (i + 0.5) * res.
    const u = x / res - 0.5 - this.i0;
    const w = y / res - 0.5 - this.j0;
    const a = Math.max(0, Math.min(size - 2, Math.floor(u)));
    const b = Math.max(0, Math.min(size - 2, Math.floor(w)));
    const fu = Math.max(0, Math.min(1, u - a));
    const fw = Math.max(0, Math.min(1, w - b));
    const k = b * size + a;
    const d = (dist[k]! * (1 - fu) + dist[k + 1]! * fu) * (1 - fw) + (dist[k + size]! * (1 - fu) + dist[k + size + 1]! * fu) * fw;
    return d - res / 2 - this.robotRadius;
  }
}

/** 1D squared Euclidean distance transform of a sampled function (Felzenszwalb & Huttenlocher 2012). */
function edt1d(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k--;
      s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const dq = q - v[k]!;
    d[q] = dq * dq + f[v[k]!]!;
  }
}
