import { expect, test } from 'bun:test';
import {
  PHASE10_ACTION_COUNT,
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
} from '../../shared/phase10';
import { AutonomyController, BATTERY_CRITICAL, BATTERY_LOW, type BehaviorContext } from '../behaviors';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { CostMap, planRoute } from '../planning';
import { SessionMemory } from './SessionMemory';
import { StructureHypotheses } from './StructureHypotheses';
import { PHASE10_PARAMS } from './types';

function makeExploredGrid(): ChunkedGrid {
  const grid = new ChunkedGrid(0);
  // Paint a 1.5 m x 1.5 m free patch around origin with a wall on the north edge and an interior obstacle
  for (let j = -10; j <= 10; j++) {
    for (let i = -10; i <= 10; i++) {
      grid.add(i, j, -0.8);
    }
  }
  for (let i = -10; i <= 10; i++) grid.add(i, 11, 2.4);
  // Small isolated obstacle cluster
  grid.add(4, 3, 2.4);
  grid.add(5, 3, 2.4);
  grid.add(4, 4, 2.4);
  return grid;
}

function makeCtx(overrides: Partial<BehaviorContext> = {}): BehaviorContext {
  const grid = overrides.grid ?? makeExploredGrid();
  const costMap = overrides.costMap ?? new CostMap(grid);
  return {
    pose: { x: 0, y: 0, theta: Math.PI / 2 },
    confidence: 1,
    lost: false,
    grid,
    costMap,
    nowMs: 1_000,
    collision: false,
    impactDirRad: Math.PI / 2,
    measuredSpeedMps: 0.2,
    commandedSpeedMps: 0.25,
    batteryState: 2,
    maxSpeed: 50,
    ...overrides,
  };
}

test('Phase 10 feature/mask contract, invalid callback fallback, and replay determinism', () => {
  const run = (decideReturn: number | 'throw' | 'masked') => {
    const grid = makeExploredGrid();
    const costMap = new CostMap(grid);
    const controller = new AutonomyController();
    let seenFeatures: Float32Array | undefined;
    let seenMask: Uint8Array | undefined;

    controller.startExplore({
      phase10: true,
      phase10Decide: (features, mask) => {
        seenFeatures = features.slice();
        seenMask = mask.slice();
        if (decideReturn === 'throw') throw new Error('bad model');
        if (decideReturn === 'masked') {
          const maskedSlot = mask.findIndex(v => v === 0);
          return maskedSlot >= 0 ? maskedSlot : 99;
        }
        return decideReturn;
      },
    });

    const result = controller.step(makeCtx({ grid, costMap, nowMs: 1000, collision: true, impactDirRad: Math.PI / 2 }));
    return { result, seenFeatures, seenMask, status: controller.phase10Status, stats: controller.phase10Stats };
  };

  const a = run(-1);
  const b = run(-1);
  const c = run('throw');
  const d = run('masked');

  // Contract dimensions & finite normalized values
  expect(a.seenFeatures).toBeInstanceOf(Float32Array);
  expect(a.seenFeatures!.length).toBe(PHASE10_FEATURE_DIM); // 16 + 12*24 = 304
  expect(a.seenMask).toBeInstanceOf(Uint8Array);
  expect(a.seenMask!.length).toBe(PHASE10_CANDIDATE_SLOTS); // 12
  expect(a.seenMask![0]).toBe(1);

  for (let i = 0; i < PHASE10_FEATURE_DIM; i++) {
    expect(Number.isFinite(a.seenFeatures![i]!)).toBe(true);
  }
  for (let slot = 0; slot < PHASE10_CANDIDATE_SLOTS; slot++) {
    const base = PHASE10_GLOBAL_DIM + slot * PHASE10_CANDIDATE_DIM;
    let oneHotSum = 0;
    for (let k = 0; k < PHASE10_ACTION_COUNT; k++) oneHotSum += a.seenFeatures![base + k]!;
    if (a.seenMask![slot] === 1) {
      expect(oneHotSum).toBe(1);
    } else {
      for (let k = 0; k < PHASE10_CANDIDATE_DIM; k++) {
        expect(a.seenFeatures![base + k]).toBe(0);
      }
    }
  }

  // Fallback on invalid, throwing, or masked returns produces identical heuristic decision
  expect(a.stats?.fallbacks).toBe(1);
  expect(c.stats?.fallbacks).toBe(1);
  expect(d.stats?.fallbacks).toBe(1);
  expect(a.status?.usedPolicy).toBe(false);
  expect(c.result.command).toEqual(a.result.command);
  expect(d.result.command).toEqual(a.result.command);

  // Bit-identical replay determinism
  expect(Array.from(b.seenFeatures!)).toEqual(Array.from(a.seenFeatures!));
  expect(Array.from(b.seenMask!)).toEqual(Array.from(a.seenMask!));
  expect(b.result.command).toEqual(a.result.command);
});

test('Hypotheses never mutate confirmed occupancy or block A*, and SessionMemory stays bounded and resets', () => {
  const grid = makeExploredGrid();
  const costMap = new CostMap(grid);
  const beforeSnap = grid.exportSnapshot(undefined, true);
  const beforeRoute = planRoute(costMap, { x: 0, y: 0 }, { x: 0.4, y: 0.4 });
  expect(beforeRoute.ok).toBe(true);

  const memory = new SessionMemory();
  const hypotheses = new StructureHypotheses();

  // Feed aligned contacts along two orthogonal walls with a gap and excess entries beyond bounds
  for (let k = 0; k < 260; k++) {
    const nowMs = k * 200;
    const x = -0.6 + (k % 20) * 0.08;
    const y = -0.6 + Math.floor(k / 20) * 0.12;
    memory.step({
      pose: { x, y, theta: (k % 4) * (Math.PI / 2) },
      nowMs,
      grid,
      slamConfidence: 1,
      lost: false,
      collision: false,
    });
    if (k < 25) {
      // North wall segment A & B with a gap, plus West wall for a corner
      const contactPose = k < 10
        ? { x: -0.5 + k * 0.08, y: 0.50, theta: Math.PI / 2 }
        : k < 18
          ? { x: 0.55 + (k - 10) * 0.08, y: 0.50, theta: Math.PI / 2 }
          : { x: -0.55, y: 0.45 - (k - 18) * 0.08, theta: Math.PI };
      memory.recordContact({
        pose: contactPose,
        impactDirRad: contactPose.theta,
        nowMs,
        grid,
        known: false,
        soft: false,
      });
    }
    if (k < 80) {
      memory.recordFailedAttempt({ x: k * 0.4, y: 0 }, 'ExploreInterior', nowMs);
    }
  }

  hypotheses.sync(grid, memory, [{ x: 0.5, y: 0.2 }], 52_000);
  expect(hypotheses.wallSegments.length).toBeGreaterThan(0);
  expect(hypotheses.wallSegments.length).toBeLessThanOrEqual(PHASE10_PARAMS.maxWallSegments);
  expect(memory.recentContacts.length).toBeLessThanOrEqual(PHASE10_PARAMS.maxContacts);
  expect(memory.failedAttempts.length).toBeLessThanOrEqual(PHASE10_PARAMS.maxFailedAttempts);
  expect(memory.trustedBreadcrumbs.length).toBeLessThanOrEqual(PHASE10_PARAMS.maxBreadcrumbs);
  expect(memory.visitedCellCount).toBeLessThanOrEqual(PHASE10_PARAMS.maxVisitCells);

  // Confirmed occupancy and A* route must be untouched by hypotheses
  const afterSnap = grid.exportSnapshot(undefined, true);
  expect(afterSnap.chunks.map(c => [c.key, c.revision])).toEqual(beforeSnap.chunks.map(c => [c.key, c.revision]));
  const afterRoute = planRoute(costMap, { x: 0, y: 0 }, { x: 0.4, y: 0.4 });
  expect(afterRoute.ok).toBe(true);

  // Switching to a new ChunkedGrid resets SessionMemory cleanly
  const newGrid = new ChunkedGrid(1);
  expect(memory.syncGrid(newGrid, 60_000)).toBe(true);
  expect(memory.recentContacts.length).toBe(0);
  expect(memory.traveledDistanceM).toBe(0);
  expect(memory.failedAttempts.length).toBe(0);
});

test('Phase 10 preserves independent safety (critical/low battery, lift, maxSpeed) and honest arrival confidence', () => {
  const grid = makeExploredGrid();
  const costMap = new CostMap(grid);

  // 1. Critical battery stops immediately
  const crit = new AutonomyController();
  crit.startExplore({ phase10: true });
  const critRes = crit.step(makeCtx({ grid, costMap, batteryState: BATTERY_CRITICAL }));
  expect(critRes.command).toEqual({ kind: 'stop' });
  expect(crit.mode).toBe('idle');

  // 2. Low battery independently switches to ReturnHome
  const low = new AutonomyController();
  low.startExplore({ phase10: true });
  low.step(makeCtx({ grid, costMap, batteryState: 2, nowMs: 100 }));
  low.step(makeCtx({ grid, costMap, batteryState: BATTERY_LOW, nowMs: 200 }));
  expect(low.mode).toBe('returnHome');
  expect(low.behaviorName).toBe('ReturnHome');

  // 3. Lifted stops immediately and latches
  const lift = new AutonomyController();
  lift.startExplore({ phase10: true });
  let liftRes = lift.step(makeCtx({ grid, costMap, nowMs: 0, accel: { ax: 0, ay: 0, az: 0.1 } }));
  for (let t = 100; t <= 400; t += 100) {
    liftRes = lift.step(makeCtx({ grid, costMap, nowMs: t, accel: { ax: 0, ay: 0, az: 0.1 } }));
  }
  expect(lift.lifted).toBe(true);
  expect(liftRes.command).toEqual({ kind: 'stop' });
  expect(lift.mode).toBe('idle');

  // 4. Max speed cap and honest arrival confidence (odometry-only arrival is 'estimated', never fake 'evidence')
  const arriveEst = new AutonomyController();
  arriveEst.startExplore({
    phase10: true,
    phase10BudgetMs: 5_000,
    phase10Decide: (_f, mask) => {
      // Force ReturnHome (always last or selectable when budget exhausted)
      for (let i = mask.length - 1; i >= 0; i--) if (mask[i] === 1) return i;
      return 0;
    },
  });
  // Step with speed cap 22 and near home with no wall contacts -> must never exceed speed 22, arrives 'estimated'
  const r1 = arriveEst.step(makeCtx({
    grid, costMap, nowMs: 1_000, maxSpeed: 22, pose: { x: 0.02, y: 0.02, theta: Math.PI / 2 },
    measuredSpeedMps: 0.005,
  }));
  if (r1.command.kind === 'roll') expect(r1.command.speed).toBeLessThanOrEqual(22);
  // Advance until ReturnHome completes via odometry stop near (0,0) with NO orthogonal wall docking
  for (let t = 1_100; t <= 65_000 && arriveEst.mode !== 'idle'; t += 100) {
    arriveEst.step(makeCtx({
      grid, costMap, nowMs: t, maxSpeed: 22, pose: { x: 0.02, y: 0.02, theta: Math.PI / 2 },
      measuredSpeedMps: 0.005,
    }));
  }
  expect(arriveEst.phase10Status?.arrivalConfidence).toBe('estimated');
});

test('a manual return keeps the existing session and exposes only ReturnHome to the policy', () => {
  const grid = makeExploredGrid();
  const costMap = new CostMap(grid);
  const controller = new AutonomyController();
  let legalActions: number[] = [];
  controller.startExplore({ phase10: true, phase10Decide: (features, mask) => {
    legalActions = [];
    for (let slot = 0; slot < mask.length; slot++) {
      const offset = PHASE10_GLOBAL_DIM + slot * PHASE10_CANDIDATE_DIM;
      if (mask[slot]) legalActions.push(features.subarray(offset, offset + PHASE10_ACTION_COUNT).indexOf(1));
    }
    return 0;
  } });
  controller.step(makeCtx({ grid, costMap, collision: true }));
  controller.startReturnHome();
  controller.step(makeCtx({ grid, costMap, nowMs: 1_100 }));
  expect(legalActions).toEqual([9]);
  expect(controller.phase10Stats?.decisions).toBe(2);
  expect(controller.mode).toBe('returnHome');
});
