import { expect, test } from 'bun:test';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { CostMap } from '../planning';
import { Tour } from './Tour';
import type { BehaviorContext } from './types';

test('a tour only picks known free floor, and a return request sends it home', () => {
  const grid = new ChunkedGrid(0);
  const res = grid.res;
  // A 2 × 2 m patch of driven floor, unknown all around it.
  for (let j = Math.floor(-1 / res); j < Math.floor(1 / res); j++) {
    for (let i = Math.floor(-1 / res); i < Math.floor(1 / res); i++) grid.add(i, j, -2);
  }
  const ctx = (nowMs: number): BehaviorContext => ({
    pose: { x: 0, y: 0, theta: 0 }, confidence: 1, lost: false, grid, costMap: new CostMap(),
    nowMs, collision: false, impactDirRad: 0, measuredSpeedMps: 0, commandedSpeedMps: 0, batteryState: 2, maxSpeed: 70,
  });
  const tour = new Tour({ seed: 3 });
  const first = tour.step(ctx(0));
  expect(first.status).toBe('running');
  const target = tour.target!;
  expect(target).toBeDefined();
  expect(Math.abs(target.x)).toBeLessThan(1);
  expect(Math.abs(target.y)).toBeLessThan(1);
  expect(grid.get(Math.floor(target.x / res), Math.floor(target.y / res))).toBeLessThan(-0.2);

  tour.requestReturn();
  tour.step(ctx(100));
  expect(tour.returning).toBe(true);
  expect(tour.target).toBeUndefined();
});
