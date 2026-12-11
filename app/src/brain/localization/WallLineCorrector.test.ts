import { expect, test } from 'bun:test';
import { createRng } from '../../shared/rng';
import { AutonomyController, BATTERY_CRITICAL } from '../behaviors';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { CostMap } from '../planning';
import { WallLineCorrector } from './WallLineCorrector';

// Algorithm invariant (doc 21 §2.2): bumps against square walls recover the turn bias and engage the
// correction; random impact directions (e.g. a wrong axis convention on the real robot) keep raw odometry.
const BIAS = 0.012;

function drive(directions: 'walls' | 'random') {
  const rng = createRng(7);
  const corrector = new WallLineCorrector();
  let psi = 0;
  let rawX = 0;
  let rawY = 0;
  for (let k = 1; k <= 80; k++) {
    // Turn, roll 20 cm, bump: the room's walls face 10 deg + n * 90 deg.
    const dPsi = (rng() - 0.3) * 3;
    const dx = 0.2 * Math.cos(rng() * 2 * Math.PI);
    const dy = 0.2 * Math.sin(rng() * 2 * Math.PI);
    psi += dPsi;
    rawX += dx;
    rawY += dy;
    corrector.update({ tMs: k * 1000, dx, dy, dPsi });
    const wallNormal = 10 * Math.PI / 180 + Math.floor(rng() * 4) * Math.PI / 2;
    // In the raw frame a wall normal reads true normal + BIAS * psi; rel is measured from the raw heading.
    corrector.addContact(directions === 'walls' ? wallNormal + BIAS * psi - (Math.PI / 2 + psi) : rng() * 2 * Math.PI);
    // The first sample after the bump, before BB-8 turns again, is the one the contact is read at.
    corrector.update({ tMs: k * 1000 + 100, dx: 0, dy: 0, dPsi: 0 });
  }
  const result = corrector.update({ tMs: 81_000, dx: 0, dy: 0, dPsi: 0 });
  return { state: corrector.state, result, rawX, rawY };
}

test('square-wall bumps recover the turn bias; random bump directions fall back to raw odometry', () => {
  const walls = drive('walls');
  expect(walls.state.active).toBe(true);
  expect(Math.abs(walls.state.bias - BIAS)).toBeLessThan(0.0005);

  const random = drive('random');
  expect(random.state.active).toBe(false);
  expect(random.result.x).toBeCloseTo(random.rawX, 9);
  expect(random.result.y).toBeCloseTo(random.rawY, 9);
});

// Physical safety (doc 21 §2.3): the persistent ReturnHome never outlives a critical battery.
test('a persistent return home still stops at critical battery', () => {
  const controller = new AutonomyController();
  controller.startReturnHome();
  const ctx = (nowMs: number, batteryState: number) => ({
    pose: { x: 2, y: 1, theta: 0 }, confidence: 1, lost: false, grid: new ChunkedGrid(0), costMap: new CostMap(),
    nowMs, collision: false, impactDirRad: 0, measuredSpeedMps: 0, commandedSpeedMps: 0, batteryState, maxSpeed: 70,
    persistentReturnHome: true,
  });
  for (let t = 0; t < 3000; t += 100) controller.step(ctx(t, 2));
  expect(controller.mode).toBe('returnHome');
  expect(controller.step(ctx(3100, BATTERY_CRITICAL)).command).toEqual({ kind: 'stop' });
  expect(controller.mode).toBe('idle');
});
