import { expect, test } from 'bun:test';
import { ChunkedGrid, CHUNK_SIZE } from '../map/ChunkedGrid';
import { CostMap, planRoute, type Waypoint } from './index';

function assertClearSegments(costMap: CostMap, start: Waypoint, waypoints: readonly Waypoint[]): void {
  let from = start;
  for (const to of waypoints) {
    const [a, b] = costMap.worldToCell(from.x, from.y);
    const [c, d] = costMap.worldToCell(to.x, to.y);
    for (let j = Math.min(b, d) - 1; j <= Math.max(b, d) + 1; j++) {
      for (let i = Math.min(a, c) - 1; i <= Math.max(a, c) + 1; i++) {
        if (Number.isFinite(costMap.traversalCost(i, j))) continue;
        expect(intersectsCell(from, to, i, j, costMap.res)).toBe(false);
      }
    }
    from = to;
  }
}

// Clip the segment to the cell square, including corner contacts.
function intersectsCell(from: Waypoint, to: Waypoint, i: number, j: number, res: number): boolean {
  let enter = 0;
  let leave = 1;
  for (const [a, b, min] of [[from.x, to.x, i * res], [from.y, to.y, j * res]] as const) {
    if (a === b) {
      if (a < min || a > min + res) return false;
      continue;
    }
    const t0 = (min - a) / (b - a);
    const t1 = (min + res - a) / (b - a);
    enter = Math.max(enter, Math.min(t0, t1));
    leave = Math.min(leave, Math.max(t0, t1));
  }
  return enter <= leave;
}

test('A* and smoothing avoid inflation and preserve a deterministic escape from hard cells', () => {
  const grid = new ChunkedGrid();
  const wall = CHUNK_SIZE;
  const costMap = new CostMap(grid);
  for (let j = -3; j <= 3; j++) grid.add(wall, j, 2);
  costMap.sync(grid);

  const start = costMap.cellToWorld(wall - 4, 0);
  const goal = { x: (wall + 4.75) * grid.res, y: 0.6 * grid.res };
  const route = planRoute(costMap, start, goal);
  expect(route).toEqual(planRoute(costMap, start, goal));
  expect(route.ok).toBe(true);
  if (!route.ok) return;
  expect(route.waypoints[route.waypoints.length - 1]).toEqual(goal);
  for (const [k, [i, j]] of route.cells.entries()) {
    expect(costMap.obstacleDistanceCells(i, j)).toBeGreaterThan(1);
    const prev = route.cells[k - 1];
    if (prev && i !== prev[0] && j !== prev[1]) {
      expect(costMap.obstacleDistanceCells(prev[0], j)).toBeGreaterThan(1);
      expect(costMap.obstacleDistanceCells(i, prev[1])).toBeGreaterThan(1);
    }
  }
  assertClearSegments(costMap, start, route.waypoints);

  const inside = costMap.cellToWorld(wall - 1, 0);
  expect(costMap.cellKind(wall - 1, 0)).toBe('hard');
  const escaped = planRoute(costMap, inside, goal);
  expect(escaped).toEqual(planRoute(costMap, inside, goal));
  expect(escaped.ok).toBe(true);
  if (!escaped.ok) return;
  expect(escaped.cells.slice(0, 2)).toEqual([[wall - 1, 0], [wall - 2, 0]]);
  const exit = costMap.cellToWorld(wall - 2, 0);
  expect(escaped.waypoints[0]).toEqual(exit);
  assertClearSegments(costMap, exit, escaped.waypoints.slice(1));
});

test('A* returns no-route for a traversable goal completely enclosed by walls', () => {
  const grid = new ChunkedGrid();
  const wall = 3;
  const mapped = 6;
  for (let j = -mapped; j <= mapped; j++) {
    for (let i = -mapped; i <= mapped; i++) {
      grid.add(i, j, Math.max(Math.abs(i), Math.abs(j)) === wall ? 2 : -2);
    }
  }
  const costMap = new CostMap(grid);
  const start = costMap.cellToWorld(-mapped, 0);
  const goal = costMap.cellToWorld(0, 0);
  expect(planRoute(costMap, start, goal, { safeRoute: true })).toEqual({ ok: false, reason: 'no-route' });
});
