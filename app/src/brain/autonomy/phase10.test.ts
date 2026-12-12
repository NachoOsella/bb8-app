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
import { MAP_CROP } from '../map/mlFeatures';
import {
  PHASE10_MODEL_FORMAT,
  PHASE10_MODEL_FORMAT_VERSION,
  type Phase10MapCompleterModel,
} from '../ml/phase10Index';
import { CostMap, FrontierBlacklist, FrontierTracker, planRoute } from '../planning';
import {
  PHASE10_MAP_V2_CHANNELS,
  PHASE10_MAP_V2_SCHEMA,
} from '../../shared/phase10';
import { ok } from '../../shared/result';
import { planPhase10Candidates } from './CandidatePlanner';
import { GeometryHints } from './GeometryHints';
import { buildHomeRoutePlan, isLineClearStrict } from './HomeRoutePlan';
import { evaluateTwoStepLookahead } from './Lookahead';
import { classifyArrivalHonesty } from './LoopClosure';
import { Phase10Explore } from './Phase10Explore';
import { SessionMemory, type TrustedBreadcrumb } from './SessionMemory';
import { StructureHypotheses } from './StructureHypotheses';
import { PHASE10_PARAMS, type DecisionTrace } from './types';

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

test('HomeRoutePlan never shortcuts through an intermediate wall separating pose and home', () => {
  // res = 0.05 m: home at (0, 0) west of wall x = 0.20 (i = 4), robot at (0.40, 0) east of wall.
  // Only doorway is north at y = 1.65..1.90 (j = 33..38).
  const grid = new ChunkedGrid(0);
  for (let j = -6; j <= 42; j++) {
    for (let i = -6; i <= 12; i++) {
      grid.add(i, j, -0.8);
    }
  }
  // Solid dividing wall from y = -0.30 (j = -6) up to y = 1.50 (j = 30)
  for (let j = -6; j <= 30; j++) {
    grid.add(4, j, 2.4);
  }
  const costMap = new CostMap(grid);

  // Trail walked north from home, crossed doorway at y = 1.75, and returned south to (0.40, 0)
  const breadcrumbs: TrustedBreadcrumb[] = [
    { x: 0, y: 0, tMs: 0, confidence: 1, distanceFromStartM: 0 },
    { x: 0, y: 0.6, tMs: 2_000, confidence: 1, distanceFromStartM: 0.6 },
    { x: 0, y: 1.2, tMs: 4_000, confidence: 1, distanceFromStartM: 1.2 },
    { x: 0, y: 1.75, tMs: 6_000, confidence: 1, distanceFromStartM: 1.75 },
    { x: 0.4, y: 1.75, tMs: 8_000, confidence: 1, distanceFromStartM: 2.15 },
    { x: 0.4, y: 1.0, tMs: 11_000, confidence: 1, distanceFromStartM: 2.9 },
    { x: 0.4, y: 0.0, tMs: 15_000, confidence: 1, distanceFromStartM: 3.9 },
  ];

  const pose = { x: 0.40, y: 0, theta: Math.PI };
  const plan = buildHomeRoutePlan({
    pose,
    costMap,
    grid,
    breadcrumbs,
    portalWaypoints: [{ x: 0.20, y: 1.75 }],
    confidence: 0.9,
    frameEpoch: 1,
    builtAtMs: 15_000,
    planId: 7,
  });

  expect(plan.ok).toBe(true);
  if (!plan.ok) return;
  expect(plan.id).toBe(7);
  expect(plan.epoch).toBe(1);
  expect(plan.mode).not.toBe('relaxed');
  // Must detour through the doorway (>> 0.40 m Euclidean separation)
  expect(plan.lengthM).toBeGreaterThan(2.8);
  expect(plan.approachTarget.x).toBeLessThan(0.15);

  // Every segment must stay strictly clear of the wall and inflation
  let prev: { x: number; y: number } = pose;
  for (const leg of plan.legs) {
    for (const wp of leg.waypoints) {
      expect(isLineClearStrict(costMap, prev, wp, true)).toBe(true);
      prev = wp;
    }
  }
});

test('HomeRoutePlan never treats truncated (>256 wrapped) or low-confidence gapped breadcrumbs as free', () => {
  // Known-free patch near home and distant known-free patch separated by unknown space (then by a wall)
  const unknownGapGrid = new ChunkedGrid(0);
  for (let j = -6; j <= 6; j++) {
    for (let i = -6; i <= 6; i++) unknownGapGrid.add(i, j, -0.8);
    for (let i = 72; i <= 86; i++) unknownGapGrid.add(i, j, -0.8);
  }
  const unknownCostMap = new CostMap(unknownGapGrid);

  // Simulate >256 breadcrumbs wrapped: index 0 is origin, index 1 jumps straight to x = 3.7 m
  const wrappedTrail: TrustedBreadcrumb[] = [
    { x: 0, y: 0, tMs: 0, confidence: 1, distanceFromStartM: 0 },
  ];
  for (let k = 1; k < 256; k++) {
    wrappedTrail.push({
      x: 3.7 + (k % 10) * 0.04,
      y: ((k % 3) - 1) * 0.05,
      tMs: 100_000 + k * 200,
      confidence: 0.9,
      distanceFromStartM: 50 + k * 0.3,
    });
  }

  const unknownPlan = buildHomeRoutePlan({
    pose: { x: 4.0, y: 0, theta: Math.PI },
    costMap: unknownCostMap,
    grid: unknownGapGrid,
    breadcrumbs: wrappedTrail,
    breadcrumbsWrapped: true,
  });
  // Must NEVER accept the wrapped jump as a verified 'trail' or 'known' route
  expect(unknownPlan.ok).toBe(true);
  if (unknownPlan.ok) {
    expect(unknownPlan.mode).toBe('relaxed');
    expect(unknownPlan.unknownM).toBeGreaterThan(2.0);
    expect(unknownPlan.assumptions).toContain('uncertain-eta');
  }

  // Now enclose both rooms with a solid dividing wall and introduce a mid-trail low-confidence gap across the wall
  const walledGrid = new ChunkedGrid(1);
  for (let j = -6; j <= 6; j++) {
    for (let i = -6; i <= 46; i++) walledGrid.add(i, j, -0.8);
  }
  for (let j = -7; j <= 7; j++) {
    walledGrid.add(-7, j, 2.4);
    walledGrid.add(10, j, 2.4); // Continuous dividing wall at x = 0.50 blocking the gap
    walledGrid.add(47, j, 2.4);
  }
  for (let i = -7; i <= 47; i++) {
    walledGrid.add(i, -7, 2.4);
    walledGrid.add(i, 7, 2.4);
  }
  const walledCostMap = new CostMap(walledGrid);

  const gappedTrail: TrustedBreadcrumb[] = [
    { x: 0, y: 0, tMs: 0, confidence: 1, distanceFromStartM: 0 },
    { x: 0.2, y: 0, tMs: 1_000, confidence: 0.9, distanceFromStartM: 0.2 },
    // Low-confidence jump across the wall at x = 0.50
    { x: 1.6, y: 0, tMs: 25_000, confidence: 0.25, distanceFromStartM: 2.5 },
    { x: 2.0, y: 0, tMs: 27_000, confidence: 0.85, distanceFromStartM: 2.9 },
  ];

  const walledPlan = buildHomeRoutePlan({
    pose: { x: 2.0, y: 0, theta: Math.PI },
    costMap: walledCostMap,
    grid: walledGrid,
    breadcrumbs: gappedTrail,
  });
  expect(walledPlan).toEqual({ ok: false, reason: 'unreachable' });
});

test('Manual return and low battery override plans without reverting, and DecisionTrace records raw ETA > 60s', () => {
  // 1. Long 15 m corridor: raw ETA > 60 s must be captured unsaturated in DecisionTrace (while feature[5] saturates at 1)
  const longGrid = new ChunkedGrid(0);
  for (let j = -4; j <= 4; j++) {
    for (let i = -4; i <= 306; i++) {
      longGrid.add(i, j, -0.8);
    }
  }
  const longCostMap = new CostMap(longGrid);
  const longTraces: DecisionTrace[] = [];
  const longExplore = new Phase10Explore({
    budgetMs: 240_000,
    missionId: 'long-corridor',
    onDecision: trace => longTraces.push(trace),
  });

  longExplore.step(makeCtx({
    grid: longGrid,
    costMap: longCostMap,
    pose: { x: 15.0, y: 0, theta: Math.PI },
    nowMs: 1_000,
  }));

  expect(longTraces.length).toBe(1);
  const first = longTraces[0]!;
  expect(first.missionId).toBe('long-corridor');
  expect(first.sequence).toBe(1);
  expect(first.homeEtaRawS).not.toBeNull();
  expect(first.homeEtaRawS!).toBeGreaterThan(60);
  expect(first.homeEtaUpperS!).toBeGreaterThan(first.homeEtaRawS!);
  expect(first.routeId).not.toBeNull();
  expect(first.routeMode).toBe('known');
  expect(longExplore.lastFeatures[5]).toBe(1); // feature vector remains saturated at 60 s scale

  // 2. Manual return overrides budget/plan and never reverts to exploration even when a cheaper route appears
  const grid = makeExploredGrid();
  const costMap = new CostMap(grid);
  const manualTraces: DecisionTrace[] = [];
  const manualExplore = new Phase10Explore({
    budgetMs: 240_000,
    onDecision: trace => manualTraces.push(trace),
  });
  manualExplore.step(makeCtx({ grid, costMap, pose: { x: 0.4, y: 0, theta: 0 }, nowMs: 1_000 }));
  manualExplore.requestReturn();
  manualExplore.step(makeCtx({ grid, costMap, pose: { x: 0.4, y: 0, theta: 0 }, nowMs: 1_200 }));
  // Even after re-deciding much closer to home with abundant budget, manual return must hold
  manualExplore.resetNavigation();
  manualExplore.step(makeCtx({ grid, costMap, pose: { x: 0.22, y: 0, theta: Math.PI }, nowMs: 1_400 }));

  const manualAfter = manualTraces[manualTraces.length - 1]!;
  expect(manualAfter.selectedAction).toBe('ReturnHome');
  expect(manualAfter.selectedBy).toBe('controller');
  expect(manualAfter.returnReason).toBe('manual');
  expect(manualAfter.legalCount).toBe(1);

  // 3. Low battery latches return and never reverts even if battery reading recovers and route gets cheaper
  const batteryTraces: DecisionTrace[] = [];
  const batteryExplore = new Phase10Explore({
    budgetMs: 240_000,
    onDecision: trace => batteryTraces.push(trace),
  });
  batteryExplore.step(makeCtx({ grid, costMap, pose: { x: 0.4, y: 0, theta: 0 }, nowMs: 1_000, batteryState: 2 }));
  batteryExplore.step(makeCtx({ grid, costMap, pose: { x: 0.4, y: 0, theta: 0 }, nowMs: 1_200, batteryState: BATTERY_LOW }));
  batteryExplore.resetNavigation();
  batteryExplore.step(makeCtx({ grid, costMap, pose: { x: 0.22, y: 0, theta: Math.PI }, nowMs: 1_400, batteryState: 2 }));

  const batteryAfter = batteryTraces[batteryTraces.length - 1]!;
  expect(batteryAfter.selectedAction).toBe('ReturnHome');
  expect(batteryAfter.selectedBy).toBe('controller');
  expect(batteryAfter.returnReason).toBe('battery-low');
  expect(batteryAfter.legalCount).toBe(1);
});

test('SessionMemory.markReferenceVerified validates ID and separates sources; arrival none is never promoted', () => {
  const grid = makeExploredGrid();
  const memory = new SessionMemory();
  memory.reset(1_000, grid);

  // Degrade confidence via low SLAM confidence & drift
  memory.step({
    pose: { x: 0.4, y: 0.2, theta: 0 },
    nowMs: 20_000,
    grid,
    slamConfidence: 0.35,
    slamSpread: 0.30,
    lost: false,
    collision: false,
  });
  const degradedConf = memory.localizationConfidence;
  const ageBefore = memory.referenceAgeS;
  expect(degradedConf).toBeLessThan(0.6);
  expect(ageBefore).toBeGreaterThan(15);

  // 1. Nonexistent reference ID or undefined must be rejected without touching confidence or referenceAgeS
  expect(memory.markReferenceVerified(undefined, 20_000, 0.35, 'evidence')).toBe(false);
  expect(memory.markReferenceVerified(9999, 20_000, 0.35, 'evidence')).toBe(false);
  expect(memory.localizationConfidence).toBe(degradedConf);
  expect(memory.referenceAgeS).toBe(ageBefore);

  // Register a real wall reference
  const ref = memory.upsertReference({
    kind: 'wall',
    x: 0.5,
    y: 0.5,
    normalRad: Math.PI / 2,
    nowMs: 5_000,
    confidence: 0.7,
    verifiedNow: false,
  });

  // 2. Generic 'action' completion never bumps confidence or refreshes reference age
  expect(memory.markReferenceVerified(ref.id, 20_000, 0.30, 'action')).toBe(false);
  expect(memory.localizationConfidence).toBe(degradedConf);
  expect(memory.referenceAgeS).toBe(ageBefore);

  // 3. Raw 'contact' gives only modest confidence nudge and does NOT reset high-trust verification timestamp
  expect(memory.markReferenceVerified(ref.id, 20_000, 0.30, 'contact')).toBe(true);
  expect(memory.localizationConfidence).toBeGreaterThan(degradedConf);
  expect(memory.localizationConfidence).toBeLessThan(0.72);
  expect(memory.referenceAgeS).toBe(ageBefore);

  // 4. Independent 'evidence' refreshes high-trust verification floor and resets reference age
  expect(memory.markReferenceVerified(ref.id, 20_000, 0.30, 'evidence')).toBe(true);
  expect(memory.localizationConfidence).toBeGreaterThanOrEqual(0.72);
  expect(memory.referenceAgeS).toBe(0);

  // 5. Arrival honesty: 'none' outside home zone or while lost is NEVER auto-promoted to 'estimated' or 'evidence'
  const outside = classifyArrivalHonesty({
    behaviorSucceeded: true,
    estimatedDistanceM: 0.25,
    homeZoneRadiusM: PHASE10_PARAMS.homeZoneRadiusM,
    dockedByWalls: false,
    odometryValid: true,
    priorConfidence: 'none',
  });
  expect(outside.arrivalConfidence).toBe('none');
  expect(outside.category).toBe('none');

  const lostArrival = classifyArrivalHonesty({
    behaviorSucceeded: true,
    estimatedDistanceM: 0.04,
    lost: true,
    dockedByWalls: true,
    priorConfidence: 'none',
  });
  expect(lostArrival.arrivalConfidence).toBe('none');
  expect(lostArrival.category).toBe('none');

  const uncorroboratedPriorNone = classifyArrivalHonesty({
    behaviorSucceeded: true,
    estimatedDistanceM: 0.05,
    priorConfidence: 'none',
  });
  expect(uncorroboratedPriorNone.arrivalConfidence).toBe('none');
});

test('Lookahead never mutates grid/CostMap, and CandidatePlanner reserves ReturnHome and filters unbudgeted actions', () => {
  const grid = makeExploredGrid();
  const costMap = new CostMap(grid);
  const memory = new SessionMemory();
  const hypotheses = new StructureHypotheses();
  const tracker = new FrontierTracker();
  const blacklist = new FrontierBlacklist();
  memory.reset(0, grid);
  memory.step({
    pose: { x: 0, y: 0, theta: Math.PI / 2 },
    nowMs: 1_000,
    grid,
    slamConfidence: 1,
    lost: false,
    collision: false,
  });

  // Snapshot grid and CostMap cells before planning + Lookahead-2
  const beforeGrid = grid.exportSnapshot(undefined, true);
  const beforeCostSamples: number[] = [];
  for (let j = -10; j <= 10; j += 2) {
    for (let i = -10; i <= 10; i += 2) {
      beforeCostSamples.push(costMap.traversalCost(i, j, false));
    }
  }

  const plan = planPhase10Candidates({
    pose: { x: 0, y: 0, theta: Math.PI / 2 },
    grid,
    costMap,
    nowMs: 1_000,
    budgetMs: 240_000,
    batteryLow: false,
    atContact: true,
    impactDirRad: Math.PI / 2,
    memory,
    hypotheses,
    tracker,
    blacklist,
    useLookahead: true,
  });

  // ReturnHome is always reserved within the 12 slots, and evidencePoints aligns 1:1 with candidates
  expect(plan.candidates.length).toBeLessThanOrEqual(PHASE10_CANDIDATE_SLOTS);
  const homeSlot = plan.candidates.findIndex(c => c.action === 'ReturnHome');
  expect(homeSlot).toBeGreaterThanOrEqual(0);
  expect(plan.evidencePoints.length).toBe(plan.candidates.length);
  expect(plan.evidencePoints[homeSlot]).toBeNull();

  // Explicitly invoke evaluateTwoStepLookahead and verify zero mutation + bounded expansions
  const la = evaluateTwoStepLookahead({
    pose: { x: 0, y: 0, theta: Math.PI / 2 },
    grid,
    costMap,
    candidates: plan.candidates,
    remainingS: plan.remainingS,
    homeUpperS: plan.homeEtaUpperS ?? 30,
  }, { maxFinalists: 4, maxExpansions: 16 });
  expect(la.expansionsUsed).toBeLessThanOrEqual(16);

  const afterGrid = grid.exportSnapshot(undefined, true);
  expect(afterGrid.chunks.map(c => [c.key, c.revision])).toEqual(beforeGrid.chunks.map(c => [c.key, c.revision]));
  const afterCostSamples: number[] = [];
  for (let j = -10; j <= 10; j += 2) {
    for (let i = -10; i <= 10; i += 2) {
      afterCostSamples.push(costMap.traversalCost(i, j, false));
    }
  }
  expect(afterCostSamples).toEqual(beforeCostSamples);

  // Tight budget: unbudgeted exploration actions must be filtered BEFORE scoring (only ReturnHome kept)
  memory.step({
    pose: { x: 0.35, y: 0.35, theta: 0 },
    nowMs: 29_500,
    grid,
    slamConfidence: 1,
    lost: false,
    collision: false,
  });
  const tightPlan = planPhase10Candidates({
    pose: { x: 0.35, y: 0.35, theta: 0 },
    grid,
    costMap,
    nowMs: 29_500,
    budgetMs: 30_000,
    batteryLow: false,
    atContact: false,
    impactDirRad: 0,
    memory,
    hypotheses,
    tracker,
    blacklist,
    useLookahead: true,
  });
  expect(tightPlan.candidates.length).toBe(1);
  expect(tightPlan.candidates[0]!.action).toBe('ReturnHome');
  const dropped = tightPlan.candidateTraces.filter(t => t.dropReason === 'must-return' || t.dropReason === 'budget');
  expect(dropped.length).toBeGreaterThan(0);
  for (const d of dropped) {
    expect(d.slot).toBeNull();
    expect(d.heuristicScore).toBe(0);
  }
});

test('Phase10Explore wires RecoveryLadder, ZoneGraph, LoopClosure, and GeometryHints evidencePoints deterministically', () => {
  const makeTwoRoomGrid = () => {
    const g = new ChunkedGrid(0);
    for (let j = -10; j <= 10; j++) {
      for (let i = -10; i <= 30; i++) g.add(i, j, -0.8);
    }
    // Dividing wall at x = 0.50 (i = 10) with doorway at y in [-0.25, 0.25] (j = -5..5)
    for (let j = -10; j <= 10; j++) {
      if (j < -5 || j > 5) g.add(10, j, 2.4);
    }
    return g;
  };

  const makeMockMapModel = (): Phase10MapCompleterModel => ({
    manifest: {
      format: PHASE10_MODEL_FORMAT,
      formatVersion: PHASE10_MODEL_FORMAT_VERSION,
      modelId: PHASE10_MAP_V2_SCHEMA.modelId,
      modelVersion: 'test-mock',
      architecture: PHASE10_MAP_V2_SCHEMA.architecture,
      featureVersion: PHASE10_MAP_V2_SCHEMA.featureVersion,
      weights: { file: 'mock.bin', byteOrder: 'little-endian', byteLength: 0, sha256: '0'.repeat(64) },
      tensors: [],
    },
    parameterCount: 0,
    workspaceBytes: 0,
    wallTemperature: 1.0,
    forward(_crop: Float32Array, out: Float32Array) {
      out.fill(0);
      const channels = PHASE10_MAP_V2_CHANNELS.length;
      const mid = Math.floor(MAP_CROP / 2);
      const idx = (mid * MAP_CROP + mid) * channels;
      out[idx + 0] = 0.85;
      out[idx + 4] = 0.90;
      out[idx + 6] = 0.10;
      return ok(true);
    },
  });

  const runEpisode = () => {
    const grid = makeTwoRoomGrid();
    const costMap = new CostMap(grid);
    const hints = new GeometryHints(makeMockMapModel());
    const traces: DecisionTrace[] = [];
    const explore = new Phase10Explore({
      budgetMs: 240_000,
      useLookahead: true,
      useEvidencePoints: true,
      loopClosureMode: 'diagnostic',
      geometryHints: hints,
      onDecision: t => traces.push(t),
    });

    // Register a doorway passage in ZoneGraph at x = 0.50, y = 0 pointing east
    explore.memory.zoneGraph.upsertPassage({
      center: { x: 0.50, y: 0 },
      normal: { x: 1, y: 0 },
      spanM: 0.55,
      zoneA: 0,
      nowMs: 1_000,
    });

    // Step across the doorway independently of action name (x: 0.20 -> 0.85)
    const poses = [
      { x: 0.20, y: 0, theta: 0, t: 1_000 },
      { x: 0.35, y: 0, theta: 0, t: 1_500 },
      { x: 0.55, y: 0, theta: 0, t: 2_000 },
      { x: 0.72, y: 0, theta: 0, t: 2_500 },
      { x: 0.85, y: 0, theta: 0, t: 3_000 },
    ];
    for (const p of poses) {
      explore.step(makeCtx({
        grid,
        costMap,
        pose: { x: p.x, y: p.y, theta: p.theta },
        nowMs: p.t,
      }));
    }
    const crossedZoneId = explore.memory.activeZoneId;
    const crossedPassageTraversals = explore.memory.passageTracker
      .getPassages(0)
      .reduce((sum, p) => sum + p.traversalsAB + p.traversalsBA, 0);

    // Trigger frameEpoch bump via wall-line re-anchor
    explore.step(makeCtx({
      grid,
      costMap,
      pose: { x: 0.85, y: 0, theta: 0 },
      nowMs: 3_500,
      localization: {
        active: true,
        bias: 0,
        headingCorrectionRad: 0,
        contacts: 4,
        inlierFraction: 0.85,
        sigmaDeg: 2,
        establishedWalls: 2,
        reanchors: 1,
        lastReanchorAtMs: 3_500,
      },
    }));

    return {
      status: explore.status,
      crossedZoneId,
      crossedPassageTraversals,
      activeZoneId: explore.memory.activeZoneId,
      frameEpoch: explore.memory.frameEpoch,
      recoveryStats: explore.recovery.stats,
      keyframes: explore.loopClosure.keyframes.length,
      evidencePoints: explore.lastEvidencePoints,
      features: Array.from(explore.lastFeatures),
      traces,
    };
  };

  const runA = runEpisode();
  const runB = runEpisode();

  // Doorway crossing detected by ZoneGraph independent of action name, and frameEpoch incremented cleanly
  expect(runA.crossedZoneId).toBeGreaterThan(0);
  expect(runA.crossedPassageTraversals).toBeGreaterThanOrEqual(1);
  expect(runA.traces.length).toBeGreaterThan(0);
  expect(runA.frameEpoch).toBe(1);
  expect(runA.status.frameEpoch).toBe(1);
  expect(runA.status.activeZoneId).toBe(runA.activeZoneId);
  expect(runA.status.recoveryLevel).toBe(runA.recoveryStats.currentLevel);
  expect(runA.status.intentSummary).toBeDefined();
  expect(runA.status.topCandidates?.length).toBeGreaterThan(0);
  expect(runA.keyframes).toBeGreaterThanOrEqual(2);
  expect(runA.evidencePoints.length).toBeGreaterThan(0);

  // Bit-identical determinism across repeated runs
  expect(runB.crossedZoneId).toBe(runA.crossedZoneId);
  expect(runB.features).toEqual(runA.features);
  expect(runB.status).toEqual(runA.status);
  expect(runB.evidencePoints).toEqual(runA.evidencePoints);
  expect(runB.keyframes).toBe(runA.keyframes);
});
