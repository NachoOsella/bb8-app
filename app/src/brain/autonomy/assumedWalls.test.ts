import { expect, test } from 'bun:test';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { MAP_PARAMS } from '../map/params';
import { assumeWall, blockedByAssumed, sameWall, touchPoint } from './assumedWalls';

const EAST = 0;

test('two touches on one wall draw it past both, and stop where the robot has driven', () => {
  const grid = new ChunkedGrid();
  const res = grid.res;
  // Floor the robot drove over 0.8 m north of the touches: the wall cannot reach there.
  for (let j = Math.floor(0.8 / res); j < Math.floor(1.2 / res); j++) {
    for (let i = Math.floor(0.3 / res); i < Math.floor(0.8 / res); i++) grid.add(i, j, -2);
  }
  const a = touchPoint({ x: 0.5, y: 0 }, EAST);
  const b = touchPoint({ x: 0.5, y: 0.4 }, EAST);
  expect(sameWall(a, b)).toBe(true);
  const wall = assumeWall(grid, a, b, 1_000);
  expect(wall).toBeDefined();
  // Painted between the touches and 0.3 m south of them, as an obstacle.
  const wallX = a.x;
  expect(grid.get(Math.floor(wallX / res), Math.floor(0.2 / res))).toBeGreaterThan(MAP_PARAMS.tauOcc);
  expect(grid.get(Math.floor(wallX / res), Math.floor(-0.3 / res))).toBeGreaterThan(MAP_PARAMS.tauOcc);
  // Stopped at the driven floor.
  expect(Math.max(wall!.ay, wall!.by)).toBeLessThan(0.85);
  // A target behind the wall is not worth going for.
  expect(blockedByAssumed(grid, { x: 0.3, y: 0.2 }, { x: 1.2, y: 0.2 })).toBe(true);
  expect(blockedByAssumed(grid, { x: 0.3, y: 0.2 }, { x: 0.3, y: -0.4 })).toBe(false);
});

test('a touch into a corner is not one straight wall', () => {
  const a = touchPoint({ x: 0, y: 0 }, EAST);
  const b = touchPoint({ x: 0.2, y: 0.2 }, Math.PI / 2);
  expect(sameWall(a, b)).toBe(false);
  // Touches along the push direction (the robot backed off and hit the same spot) are not a line either.
  expect(sameWall(touchPoint({ x: 0, y: 0 }, EAST), touchPoint({ x: 0.3, y: 0 }, EAST))).toBe(false);
});
