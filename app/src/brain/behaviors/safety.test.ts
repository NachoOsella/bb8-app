import { expect, test } from 'bun:test';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { CostMap } from '../planning';
import { LiftedDetector } from './safety';

test('driving on the floor never looks like a lift, but a fall or a tipped robot does', () => {
  const lifted = (samples: readonly (readonly [ax: number, ay: number, az: number])[]) => {
    const detector = new LiftedDetector();
    return samples.some(([ax, ay, az], i) => detector.step({
      pose: { x: i * 0.03, y: 0, theta: Math.PI / 2 }, confidence: 1, lost: false, grid: new ChunkedGrid(0), costMap: new CostMap(),
      nowMs: i * 100, collision: false, impactDirRad: 0, measuredSpeedMps: 0.3, commandedSpeedMps: 0.37,
      accel: { ax, ay, az }, batteryState: 2, maxSpeed: 70,
    }));
  };

  // Worst stretches of a real BB-533B session that never left the floor: a sustained tilt, then a one-sample dip.
  expect(lifted([
    [-0.69, 0.43, 0.35], [-1.01, 0.01, 0.01], [-0.8, 0.26, -0.02], [-1.15, 0.03, 0.13], [-0.73, 0.09, 0.48], [-0.3, 0, 0.9],
    [-0.03, 0.2, 0.19], [-0.4, 0.1, 0.8], [0.1, 0, 1], [-0.13, 0.08, 0.1], [0, 0, 1],
  ])).toBe(false);
  expect(lifted(Array.from({ length: 4 }, () => [0.05, 0.05, 0.1] as const))).toBe(true);
  expect(lifted(Array.from({ length: 10 }, () => [0.1, 0.1, -1] as const))).toBe(true);
});
