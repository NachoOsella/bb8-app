import { expect, test } from 'bun:test';
import { ChunkedGrid, type ChunkKey } from './ChunkedGrid';
import { BaselineMapper } from './BaselineMapper';
import { discCells } from './raster';

test('cloned grids isolate writes and revisions on both sides of zero', () => {
  const a = new ChunkedGrid(1);
  a.add(0, 0, -1);
  a.add(-1, -16, 1);
  const before = a.exportSnapshot();
  const revisions = new Map<ChunkKey, number>(before.chunks.map(c => [c.key, c.revision]));
  const b = a.cloneForOwner(2);
  expect(b.exportSnapshot(revisions).chunks).toEqual([]);
  b.add(0, 0, 2);
  b.add(-1, -16, -2);
  const changes = b.exportSnapshot(revisions).chunks;
  expect(changes.map(c => [c.key, c.revision])).toEqual([['0,0', 2], ['-1,-1', 2]]);
  expect([a.get(0, 0), a.get(-1, -16), b.get(0, 0), b.get(-1, -16)]).toEqual([-1, 1, 1, -1]);
  a.add(-1, -16, 1);
  expect(b.get(-1, -16)).toBe(-1);
  expect(before.chunks[1]?.data[15]).toBe(16);
});

test('collision leaves every cell in the robot footprint free', () => {
  const mapper = new BaselineMapper();
  // Place the front footprint cells between the tangent cutoff and the edge of the disc.
  mapper.step({
    nowMs: 100,
    odometry: { dx: 0, dy: 0.051, dTheta: 0 },
    collisions: [{}],
  });
  const { x, y } = mapper.pose;
  const { rRobot, res } = mapper.params;
  const footprint = discCells(x, y, rRobot, res);
  expect(footprint.length).toBeGreaterThan(0);
  for (const [i, j] of footprint) expect(mapper.grid.get(i, j)).toBeLessThan(0);
});

test('raw-odometry baseline replays the same pose and chunk bytes', () => {
  function run() {
    const mapper = new BaselineMapper();
    for (let i = 1; i <= 18; i++) {
      mapper.step({
        nowMs: i * 100,
        odometry: { dx: i < 10 ? 0 : -0.04, dy: i < 10 ? 0.06 : 0, dTheta: i === 10 ? Math.PI / 2 : 0 },
        collisions: i === 9 || i === 12 || i === 15 ? [{ fromWallFollow: true }] : [],
      });
    }
    return { pose: mapper.pose, chunks: mapper.grid.exportSnapshot().chunks };
  }
  const first = run();
  expect(first.pose.x).toBeLessThan(0);
  expect(first.chunks.some(c => c.data.some(q => q > 0))).toBe(true);
  expect(run()).toEqual(first);
});
