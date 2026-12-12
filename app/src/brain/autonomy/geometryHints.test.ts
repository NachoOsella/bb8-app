import { expect, test } from 'bun:test';
import {
  PHASE10_ACTIONS,
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_MAP_V2_CHANNELS,
  PHASE10_MAP_V2_SCHEMA,
  type Phase10Action,
} from '../../shared/phase10';
import { ok } from '../../shared/result';
import { ChunkedGrid } from '../map/ChunkedGrid';
import { MAP_CROP, mapCropOrigin } from '../map/mlFeatures';
import { MAP_PARAMS, type Pose } from '../map/params';
import {
  PHASE10_MODEL_FORMAT,
  PHASE10_MODEL_FORMAT_VERSION,
  type Phase10MapCompleterModel,
} from '../ml/phase10Index';
import { CostMap, planRoute } from '../planning';
import {
  applyPhase10GeometryHints,
  applyPhase10GeometryHintsWithEvidence,
  GeometryHints,
  type EvidencePointMeta,
  type GeometryQueryDiagnostic,
} from './GeometryHints';
import { SessionMemory } from './SessionMemory';
import { StructureHypotheses } from './StructureHypotheses';
import { PHASE10_PARAMS } from './types';

type PeakSpec = Readonly<{
  worldX: number;
  worldY: number;
  channel: number;
  probability: number;
  uncertainty?: number;
}>;

function makeSyntheticMapModel(
  getPose: () => Readonly<Pose>,
  res: number,
  getPeaks: () => readonly PeakSpec[],
): { model: Phase10MapCompleterModel; forwardCalls: () => number } {
  let calls = 0;
  const outChannels = PHASE10_MAP_V2_CHANNELS.length;
  const model: Phase10MapCompleterModel = {
    manifest: {
      format: PHASE10_MODEL_FORMAT,
      formatVersion: PHASE10_MODEL_FORMAT_VERSION,
      modelId: PHASE10_MAP_V2_SCHEMA.modelId,
      modelVersion: 'test-synthetic',
      architecture: PHASE10_MAP_V2_SCHEMA.architecture,
      featureVersion: PHASE10_MAP_V2_SCHEMA.featureVersion,
      weights: { file: 'synthetic.bin', byteOrder: 'little-endian', byteLength: 0, sha256: '0'.repeat(64) },
      tensors: [],
    },
    parameterCount: 0,
    workspaceBytes: 0,
    wallTemperature: 1.0,
    forward(_input: Float32Array, output: Float32Array) {
      calls++;
      output.fill(0);
      const { i0, j0 } = mapCropOrigin(getPose(), res);
      for (const peak of getPeaks()) {
        const ci = Math.floor(peak.worldX / res) - i0;
        const cj = Math.floor(peak.worldY / res) - j0;
        if (ci < 0 || cj < 0 || ci >= MAP_CROP || cj >= MAP_CROP) continue;
        const p = (cj * MAP_CROP + ci) * outChannels;
        output[p + peak.channel] = peak.probability;
        output[p + 6] = peak.uncertainty ?? 0;
      }
      return ok(true);
    },
  };
  return { model, forwardCalls: () => calls };
}

function encodeCandidate(
  state: Float32Array,
  mask: Uint8Array,
  slot: number,
  spec: {
    action: Phase10Action;
    distanceM: number;
    relBearingRad: number;
    infoGain: number;
    uncertainty: number;
  },
): void {
  const o = PHASE10_GLOBAL_DIM + slot * PHASE10_CANDIDATE_DIM;
  mask[slot] = 1;
  const actionIdx = PHASE10_ACTIONS.indexOf(spec.action);
  state[o + actionIdx] = 1;
  state[o + 10] = spec.distanceM / PHASE10_PARAMS.normCandidateDistanceM;
  state[o + 11] = Math.sin(spec.relBearingRad);
  state[o + 12] = Math.cos(spec.relBearingRad);
  state[o + 14] = spec.infoGain;
  state[o + 15] = spec.uncertainty;
}

test('U-route evidencePoint hits doorway peak at 0.8m East, drops when peak moves to 2.4m detour end, and is slot-permutation equivariant', () => {
  // Build a real U-route behind a divider wall at x = 0.40m so A* requires a ~2.4m detour to reach (0.8m, 0)
  const uGrid = new ChunkedGrid(0, 0.05);
  for (let j = -12; j <= 24; j++) {
    for (let i = -4; i <= 24; i++) {
      uGrid.add(i, j, -0.8);
    }
  }
  // Vertical divider at x = 0.40m (i = 8) extending from y = -0.55m to y = +0.85m (must detour north around y > 0.90m)
  for (let j = -11; j <= 17; j++) uGrid.add(8, j, 2.4);
  const costMap = new CostMap(uGrid);
  const uRoute = planRoute(costMap, { x: 0, y: 0 }, { x: 0.8, y: 0 });
  expect(uRoute.ok).toBe(true);
  const routeDistanceM = uRoute.ok ? uRoute.cost * costMap.res : 2.4;
  expect(routeDistanceM).toBeGreaterThan(2.0); // confirms U-route detour >> 0.8m radial distance

  // Use res = 0.10m crop so BOTH 0.8m East and 2.4m East sit inside the 64x64 crop ([-3.2m, +3.2m])
  const pose: Pose = { x: 0, y: 0, theta: 0 };
  const grid = new ChunkedGrid(0, 0.10);
  let peaks: PeakSpec[] = [{ worldX: 0.8, worldY: 0, channel: 4, probability: 1.0, uncertainty: 0 }];
  const { model } = makeSyntheticMapModel(() => pose, grid.res, () => peaks);

  const state = new Float32Array(PHASE10_FEATURE_DIM);
  const mask = new Uint8Array(PHASE10_CANDIDATE_SLOTS);
  const baseInfoGain = 0.5;
  const baseUncertainty = 0.4;
  // Slot 0: InvestigateOpening doorway at 0.8m East with route.cost * res = 2.4m
  encodeCandidate(state, mask, 0, {
    action: 'InvestigateOpening',
    distanceM: 2.4,
    relBearingRad: 0,
    infoGain: baseInfoGain,
    uncertainty: baseUncertainty,
  });
  // Slot 1: ConfirmCorner at (0, 0.6m) North with no peak there initially
  encodeCandidate(state, mask, 1, {
    action: 'ConfirmCorner',
    distanceM: 0.6,
    relBearingRad: Math.PI / 2,
    infoGain: 0.3,
    uncertainty: 0.5,
  });
  // Slot 2: ReturnHome (must always omit hints even if a peak sits at origin)
  encodeCandidate(state, mask, 2, {
    action: 'ReturnHome',
    distanceM: 0.0,
    relBearingRad: 0,
    infoGain: 0.0,
    uncertainty: 0.5,
  });

  const evidencePoints: EvidencePointMeta[] = [
    { slot: 0, navigationTarget: { x: 1.05, y: 0 }, evidencePoint: { x: 0.8, y: 0 }, action: 'InvestigateOpening' },
    { slot: 1, navigationTarget: { x: 0, y: 0.6 }, evidencePoint: { x: 0, y: 0.6 }, action: 'ConfirmCorner' },
    { slot: 2, navigationTarget: { x: 0, y: 0 }, evidencePoint: { x: 0, y: 0 }, action: 'ReturnHome' },
  ];

  // 1. Peak at actual gap (0.8m East): legacy projection (2.4m East) misses; evidencePoint hits accurately
  const hintsLegacy = new GeometryHints(model);
  const outLegacy = applyPhase10GeometryHints(hintsLegacy, state, mask, grid, pose, 1000)!;
  const slot0Base = PHASE10_GLOBAL_DIM;
  expect(outLegacy[slot0Base + 14]).toBeCloseTo(baseInfoGain, 5); // missed peak

  const diagnostics: GeometryQueryDiagnostic[] = [];
  const hintsEvidence = new GeometryHints(model);
  const outEvidence = applyPhase10GeometryHintsWithEvidence(
    hintsEvidence,
    state,
    mask,
    grid,
    pose,
    1000,
    evidencePoints,
    { onDiagnostic: d => diagnostics.push(d) },
  )!;
  const evidenceMaxInfoGain = outEvidence[slot0Base + 14]!;
  expect(evidenceMaxInfoGain).toBeCloseTo(baseInfoGain + 0.2, 5); // hit peak (1.0 * 0.2)
  expect(diagnostics.length).toBe(2); // ReturnHome omitted
  expect(diagnostics[0]!.usedEvidencePoint).toBe(true);
  expect(diagnostics[0]!.queryInCrop).toBe(true);
  expect(diagnostics[0]!.cellError).toBeGreaterThan(10);
  expect(diagnostics[0]!.routeToRadialRatio).toBeCloseTo(3.0, 4);

  // Distance-weighted 5x5 aggregation also detects the centered peak (strictly lower than max-pool for a 1-cell spike)
  const outWeighted = applyPhase10GeometryHintsWithEvidence(
    hintsEvidence,
    state,
    mask,
    grid,
    pose,
    1000,
    evidencePoints,
    { aggregation: 'distanceWeighted' },
  )!;
  expect(outWeighted[slot0Base + 14]!).toBeGreaterThan(baseInfoGain + 0.02);
  expect(outWeighted[slot0Base + 14]!).toBeLessThan(evidenceMaxInfoGain);

  // ReturnHome slot never changes even if a wall peak sits at (0, 0)
  peaks = [
    { worldX: 0.8, worldY: 0, channel: 4, probability: 1.0, uncertainty: 0 },
    { worldX: 0, worldY: 0, channel: 0, probability: 1.0, uncertainty: 0 },
  ];
  const outWithHomePeak = applyPhase10GeometryHintsWithEvidence(
    hintsEvidence,
    state,
    mask,
    grid,
    pose,
    1000,
    evidencePoints,
    { frameEpoch: 1 },
  )!;
  const slot2Base = PHASE10_GLOBAL_DIM + 2 * PHASE10_CANDIDATE_DIM;
  expect(outWithHomePeak[slot2Base + 14]).toBe(0);
  expect(outWithHomePeak[slot2Base + 15]).toBe(0.5);

  // 2. Move peak to far end of detour (2.4m East): evidencePoint signal turns off; legacy falsely fires
  peaks = [{ worldX: 2.4, worldY: 0, channel: 4, probability: 1.0, uncertainty: 0 }];
  const outDetourEvidence = applyPhase10GeometryHintsWithEvidence(
    hintsEvidence,
    state,
    mask,
    grid,
    pose,
    1000,
    evidencePoints,
    { frameEpoch: 2 },
  )!;
  expect(outDetourEvidence[slot0Base + 14]).toBeCloseTo(baseInfoGain, 5); // turned off!

  const outDetourLegacy = applyPhase10GeometryHints(hintsLegacy, state, mask, grid, pose, 1000, { frameEpoch: 2 })!;
  expect(outDetourLegacy[slot0Base + 14]).toBeCloseTo(baseInfoGain + 0.2, 5); // legacy falsely hit detour end

  // 3. Permuting slots 0 and 1 permutes their resulting geometry hints identically
  peaks = [
    { worldX: 0.8, worldY: 0, channel: 4, probability: 0.9, uncertainty: 0.1 },
    { worldX: 0, worldY: 0.6, channel: 3, probability: 0.6, uncertainty: 0.2 },
  ];
  const outOriginal = applyPhase10GeometryHintsWithEvidence(
    hintsEvidence,
    state,
    mask,
    grid,
    pose,
    1000,
    evidencePoints,
    { frameEpoch: 3, aggregation: 'distanceWeighted' },
  )!.slice();

  const permState = new Float32Array(PHASE10_FEATURE_DIM);
  const permMask = new Uint8Array(PHASE10_CANDIDATE_SLOTS);
  encodeCandidate(permState, permMask, 0, {
    action: 'ConfirmCorner',
    distanceM: 0.6,
    relBearingRad: Math.PI / 2,
    infoGain: 0.3,
    uncertainty: 0.5,
  });
  encodeCandidate(permState, permMask, 1, {
    action: 'InvestigateOpening',
    distanceM: 2.4,
    relBearingRad: 0,
    infoGain: baseInfoGain,
    uncertainty: baseUncertainty,
  });
  encodeCandidate(permState, permMask, 2, {
    action: 'ReturnHome',
    distanceM: 0.0,
    relBearingRad: 0,
    infoGain: 0.0,
    uncertainty: 0.5,
  });
  const permEvidence: EvidencePointMeta[] = [
    { slot: 0, navigationTarget: { x: 0, y: 0.6 }, evidencePoint: { x: 0, y: 0.6 }, action: 'ConfirmCorner' },
    { slot: 1, navigationTarget: { x: 1.05, y: 0 }, evidencePoint: { x: 0.8, y: 0 }, action: 'InvestigateOpening' },
    { slot: 2, navigationTarget: { x: 0, y: 0 }, evidencePoint: { x: 0, y: 0 }, action: 'ReturnHome' },
  ];
  const outPermuted = applyPhase10GeometryHintsWithEvidence(
    hintsEvidence,
    permState,
    permMask,
    grid,
    pose,
    1000,
    permEvidence,
    { frameEpoch: 3, aggregation: 'distanceWeighted' },
  )!.slice();

  const s0 = PHASE10_GLOBAL_DIM;
  const s1 = PHASE10_GLOBAL_DIM + PHASE10_CANDIDATE_DIM;
  expect(Array.from(outPermuted.subarray(s0, s0 + PHASE10_CANDIDATE_DIM))).toEqual(
    Array.from(outOriginal.subarray(s1, s1 + PHASE10_CANDIDATE_DIM)),
  );
  expect(Array.from(outPermuted.subarray(s1, s1 + PHASE10_CANDIDATE_DIM))).toEqual(
    Array.from(outOriginal.subarray(s0, s0 + PHASE10_CANDIDATE_DIM)),
  );
});

test('GeometryHints invalidates cache on frameEpoch change or when pose leaves useful crop margin', () => {
  let pose: Pose = { x: 0, y: 0, theta: 0 };
  const grid = new ChunkedGrid(0, 0.05);
  const { model, forwardCalls } = makeSyntheticMapModel(() => pose, grid.res, () => []);
  const hints = new GeometryHints(model);
  const state = new Float32Array(PHASE10_FEATURE_DIM);
  const mask = new Uint8Array(PHASE10_CANDIDATE_SLOTS);
  encodeCandidate(state, mask, 0, {
    action: 'ExploreInterior',
    distanceM: 0.5,
    relBearingRad: 0,
    infoGain: 0.4,
    uncertainty: 0.3,
  });

  hints.apply(state, mask, grid, pose, 1000, { frameEpoch: 1, minPoseMarginCells: 16 });
  expect(forwardCalls()).toBe(1);

  // Within TTL, same epoch, pose well inside margin -> cached
  pose = { x: 0.20, y: 0, theta: 0 };
  hints.apply(state, mask, grid, pose, 1500, { frameEpoch: 1, minPoseMarginCells: 16 });
  expect(forwardCalls()).toBe(1);

  // Changing frameEpoch within TTL -> immediate refresh
  hints.apply(state, mask, grid, pose, 1600, { frameEpoch: 2, minPoseMarginCells: 16 });
  expect(forwardCalls()).toBe(2);

  // Moving pose beyond useful crop margin (>= 16 cells = 0.80m from cached center) within TTL -> immediate refresh
  pose = { x: 1.15, y: 0, theta: 0 };
  hints.apply(state, mask, grid, pose, 1700, { frameEpoch: 2, minPoseMarginCells: 16 });
  expect(forwardCalls()).toBe(3);
});

test('Traversed-space anti-merge keeps collinear wall clusters separate with an opening, PCA rejects outliers, and grid stays untouched', () => {
  const grid = new ChunkedGrid(0, 0.05);
  // Interior south of y = 0.50m is observed free
  for (let j = -4; j <= 9; j++) {
    for (let i = -20; i <= 20; i++) {
      grid.add(i, j, -0.8);
    }
  }
  // Traversed doorway corridor across x in [-0.15, +0.15] (i in [-3, 2]) crossing wall y = 0.50m..0.70m (j = 9..13)
  for (let j = 9; j <= 13; j++) {
    for (let i = -3; i <= 2; i++) {
      grid.add(i, j, -0.8);
    }
  }
  // Isolated table-leg obstacle at (0.60m, -0.10m) with free space to its West/South and unknown to its East
  grid.add(12, -2, 2.4);
  grid.add(13, -2, 2.4);
  grid.add(12, -1, 2.4);
  // Leave East of the leg (i >= 14, j in [-4, 1]) unknown by clearing to a fresh cell region on a second leg check
  // Place leg near the eastern boundary of observed free space (i = 20..21) so East is genuinely unknown
  grid.add(21, 0, 2.4);
  grid.add(21, 1, 2.4);
  grid.add(22, 0, 2.4);

  const beforeSnap = grid.exportSnapshot(undefined, true);
  const memory = new SessionMemory();
  const hypotheses = new StructureHypotheses();

  // Two collinear north-wall contact clusters separated by 0.35m (<= wallLinkMaxM = 0.45m!) across the traversed doorway.
  // Also include a normal outlier (+0.11m lateral error) in the left cluster to verify robust PCA downweighting.
  const leftXs = [-0.75, -0.60, -0.45, -0.30, -0.20];
  const rightXs = [0.15, 0.30, 0.45, 0.60, 0.75];
  let tMs = 100;
  for (const x of leftXs) {
    memory.recordContact({
      pose: { x, y: 0.50 - (MAP_PARAMS.rRobot + MAP_PARAMS.contactDelta), theta: Math.PI / 2 },
      impactDirRad: Math.PI / 2,
      nowMs: tMs,
      grid,
      known: false,
      soft: false,
    });
    tMs += 100;
  }
  // Normal outlier inside left cluster (0.11m lateral deviation, within wallLineLateralTolM = 0.12m)
  memory.recordContact({
    pose: { x: -0.48, y: 0.61 - (MAP_PARAMS.rRobot + MAP_PARAMS.contactDelta), theta: Math.PI / 2 },
    impactDirRad: Math.PI / 2,
    nowMs: tMs,
    grid,
    known: false,
    soft: true,
  });
  tMs += 100;

  for (const x of rightXs) {
    memory.recordContact({
      pose: { x, y: 0.50 - (MAP_PARAMS.rRobot + MAP_PARAMS.contactDelta), theta: Math.PI / 2 },
      impactDirRad: Math.PI / 2,
      nowMs: tMs,
      grid,
      known: false,
      soft: false,
    });
    tMs += 100;
  }

  hypotheses.sync(grid, memory, [], tMs);

  // Must remain TWO separate wall segments (anti-merge prevented bridging the 0.35m traversed gap)
  expect(hypotheses.wallSegments.length).toBe(2);
  for (const wall of hypotheses.wallSegments) {
    // Robust PCA kept both walls tightly aligned to y = 0.50m despite the +0.11m outlier
    expect(Math.abs((wall.y0 + wall.y1) / 2 - 0.50)).toBeLessThan(0.03);
    expect(Math.abs(wall.ny - 1)).toBeLessThan(0.05);
  }

  // Opening hypothesis preserved between the two segments with conservative span interval & contact count
  const doorway = hypotheses.openingHypotheses.find(o => Math.abs(o.x) <= 0.15 && Math.abs(o.y - 0.50) <= 0.10);
  expect(doorway).toBeDefined();
  expect(doorway!.spanIntervalM).toBeDefined();
  expect(doorway!.spanIntervalM![0]).toBeLessThan(doorway!.widthM);
  expect(doorway!.spanIntervalM![1]).toBeGreaterThan(doorway!.widthM);
  expect(doorway!.supportingContactCount).toBe(11);

  // Isolated obstacle near eastern boundary reports compact spread & strictly verified passable directions (not East unknown)
  const leg = hypotheses.isolatedObstacles.find(o => o.x > 0.95);
  expect(leg).toBeDefined();
  expect(leg!.spreadM).toBeGreaterThan(0);
  expect(leg!.passableDirectionsRad).toBeDefined();
  // East (angle 0) is unknown space -> must NOT be falsely declared passable
  expect(leg!.passableDirectionsRad!.includes(0)).toBe(false);
  // West (angle Math.PI) is verified free -> passable
  expect(leg!.passableDirectionsRad!.some(a => Math.abs(a - Math.PI) < 1e-6)).toBe(true);

  // Hypotheses MUST NEVER mutate confirmed occupancy
  const afterSnap = grid.exportSnapshot(undefined, true);
  expect(afterSnap.chunks.map(c => [c.key, c.revision])).toEqual(beforeSnap.chunks.map(c => [c.key, c.revision]));
});
