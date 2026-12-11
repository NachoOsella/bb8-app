import { expect, test } from 'bun:test';
import { ChunkedGrid } from './ChunkedGrid';
import { decodeRoomMap, encodeRoomMap } from './roomMap';

// A silent save/load error would put walls in the wrong place on every later day (doc 12: silent data errors).
test('a saved room loads back cell for cell, and a damaged file is refused', () => {
  const grid = new ChunkedGrid();
  const cells: [number, number, number][] = [[0, 0, -0.4], [-1, -17, 1.2], [37, -3, 4], [-20, 15, -4], [5, 40, 0.6]];
  for (const [i, j, l] of cells) grid.add(i, j, l);
  const info = { roomId: 'living-room', name: 'Living room', createdAtMs: 1_000, savedAtMs: 2_000 };

  const saved = encodeRoomMap(grid, info);
  // Through JSON and raw bytes, as on the phone.
  const file = { meta: JSON.parse(JSON.stringify(saved.meta)), cells: new Int8Array(saved.cells.buffer.slice(0)) };
  const loaded = decodeRoomMap(file, { nowMs: info.savedAtMs });
  const bytes = (g: ChunkedGrid) => Object.fromEntries(g.exportSnapshot().chunks.map(chunk => [chunk.key, chunk.data]));
  expect(bytes(loaded)).toEqual(bytes(grid));
  for (const [i, j] of cells) expect(loaded.get(i, j)).toBe(grid.get(i, j));

  file.cells[3] = 9;
  expect(() => decodeRoomMap(file, { nowMs: info.savedAtMs })).toThrow('checksum');
});
