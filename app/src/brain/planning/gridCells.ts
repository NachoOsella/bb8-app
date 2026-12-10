import type { GridCell } from './params';

export const CARDINAL: readonly GridCell[] = [[-1, 0], [0, -1], [0, 1], [1, 0]];
export const NEIGHBORS: readonly GridCell[] = [
  [-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1],
];

export function cellKey(i: number, j: number): `${number},${number}` {
  return `${i},${j}`;
}

export function compareCells(a: GridCell, b: GridCell): number {
  return a[0] - b[0] || a[1] - b[1];
}

export function stepLength(di: number, dj: number): number {
  return di !== 0 && dj !== 0 ? Math.SQRT2 : 1;
}
