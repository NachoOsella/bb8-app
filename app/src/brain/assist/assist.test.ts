import { expect, test } from 'bun:test';
import { createRng } from '../../shared/rng';
import { randomDynamics } from '../../shared/dynamics';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { ClearanceField } from './clearance';
import { MAX_BEND_RAD, PredictiveAssist } from './PredictiveAssist';

// Physical safety (doc 12, doc 20 §3): the assist never sends more speed than the stick, never moves with the
// stick released and never bends by more than MAX_BEND_RAD, whatever the map, pose and dynamics; and in front of a
// known wall it does not keep the stick's full-speed straight command.
test('assist only slows or bends, and never moves when released', () => {
  const rng = createRng(7);
  const grid = new ChunkedGrid();
  for (let j = -20; j <= 20; j++) grid.add(10, j, 4); // a wall at x = 0.5 m
  const assist = new PredictiveAssist();
  let changed = 0;
  for (let k = 0; k < 300; k++) {
    const obs = { x: rng() * 0.4, y: rng() - 0.5, theta: (rng() * 2 - 1) * Math.PI, vx: rng() * 0.4 - 0.1, vy: rng() * 0.2 - 0.1 };
    const field = ClearanceField.fromGrid(grid, obs.x, obs.y);
    const pushed = rng() < 0.8;
    const speed = 24 + Math.floor(rng() * 200);
    const theta = (rng() * 2 - 1) * Math.PI;
    const d = assist.decide(k * 100, pushed, speed, theta, obs, field, randomDynamics(rng));
    assist.noteSent(k * 100, d.speed, d.theta, d.go);
    expect(d.speed).toBeLessThanOrEqual(pushed ? speed : 0);
    if (!pushed) expect(d.go).toBe(false);
    expect(Math.abs(d.bendRad)).toBeLessThanOrEqual(MAX_BEND_RAD + 1e-9);
    if (d.intervention !== 'none') changed++;
  }
  expect(changed).toBeGreaterThan(0);
  // Rolling at the wall at full speed from 0.2 m: the unchanged command is predicted to hit, so it is not kept.
  const fresh = new PredictiveAssist();
  const obs = { x: 0.25, y: 0, theta: 0, vx: 0.4, vy: 0 };
  const d = fresh.decide(0, true, 120, 0, obs, ClearanceField.fromGrid(grid, obs.x, obs.y));
  expect(d.stickClearance).toBeLessThan(0.03);
  expect(d.speed < 120 || Math.abs(d.bendRad) > 0).toBe(true);
});
