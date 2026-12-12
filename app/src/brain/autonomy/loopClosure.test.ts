import { expect, test } from 'bun:test';
import { wrapRad } from '../../shared/angles';
import type { Pose } from '../map/params';
import {
  BOUNDED_CORRECTION_PARAMS,
  boundedPoseCorrection,
  buildArrivalConfusionMatrix,
  classifyArrivalHonesty,
  createConfidenceCalibrationState,
  isIndependentEvidence,
  LoopClosureEngine,
  matchLandmarkObservation,
  recordCalibrationSample,
  scoreActiveLocalizationCandidate,
  updateConfidenceCalibration,
  type DriftWindow,
  type LandmarkSignature,
} from './LoopClosure';

function makeWall(overrides: {
  id: number;
  x: number;
  y: number;
  normalRad: number;
  lengthM?: number;
  observedAtMs?: number;
  independentCount?: number;
  adjacentWallDistM?: number;
  nearbyOpeningOffset?: { x: number; y: number };
  observerPose?: Pose;
  cumulativeTravelM?: number;
}): LandmarkSignature {
  return {
    id: overrides.id,
    kind: 'wall',
    center: { x: overrides.x, y: overrides.y },
    primaryNormalRad: overrides.normalRad,
    primaryTangentRad: wrapRad(overrides.normalRad + Math.PI / 2),
    primaryLengthM: overrides.lengthM ?? 1.8,
    freeSideNormalRad: wrapRad(overrides.normalRad + Math.PI),
    adjacentWallDistM: overrides.adjacentWallDistM,
    nearbyOpeningOffset: overrides.nearbyOpeningOffset,
    epoch: 0,
    observedAtMs: overrides.observedAtMs ?? 1_000,
    independentCount: overrides.independentCount ?? 2,
    observerPose: overrides.observerPose,
    cumulativeTravelM: overrides.cumulativeTravelM,
  };
}

function makeCorner(overrides: {
  id: number;
  x: number;
  y: number;
  normalARad: number;
  normalBRad: number;
  observedAtMs?: number;
  independentCount?: number;
  nearbyOpeningOffset?: { x: number; y: number };
}): LandmarkSignature {
  const bisX = -(Math.cos(overrides.normalARad) + Math.cos(overrides.normalBRad));
  const bisY = -(Math.sin(overrides.normalARad) + Math.sin(overrides.normalBRad));
  return {
    id: overrides.id,
    kind: 'corner',
    center: { x: overrides.x, y: overrides.y },
    primaryNormalRad: overrides.normalARad,
    primaryTangentRad: wrapRad(overrides.normalARad + Math.PI / 2),
    primaryLengthM: 0,
    secondaryNormalRad: overrides.normalBRad,
    secondaryTangentRad: wrapRad(overrides.normalBRad + Math.PI / 2),
    secondaryLengthM: 0,
    freeSideNormalRad: Math.atan2(bisY, bisX),
    nearbyOpeningOffset: overrides.nearbyOpeningOffset,
    epoch: 0,
    observedAtMs: overrides.observedAtMs ?? 1_000,
    independentCount: overrides.independentCount ?? 2,
  };
}

/** Simulates a drifted observation of a true landmark around a true robot pose. */
function driftLandmark(
  lm: LandmarkSignature,
  truePose: Pose,
  drift: { dx: number; dy: number; dTheta: number },
  observedAtMs: number,
): LandmarkSignature {
  const c = Math.cos(drift.dTheta);
  const s = Math.sin(drift.dTheta);
  const rx = lm.center.x - truePose.x;
  const ry = lm.center.y - truePose.y;
  const driftedPoseX = truePose.x + drift.dx;
  const driftedPoseY = truePose.y + drift.dy;
  return {
    ...lm,
    center: {
      x: driftedPoseX + c * rx - s * ry,
      y: driftedPoseY + s * rx + c * ry,
    },
    primaryNormalRad: wrapRad(lm.primaryNormalRad + drift.dTheta),
    primaryTangentRad: wrapRad(lm.primaryTangentRad + drift.dTheta),
    secondaryNormalRad: lm.secondaryNormalRad !== undefined ? wrapRad(lm.secondaryNormalRad + drift.dTheta) : undefined,
    secondaryTangentRad: lm.secondaryTangentRad !== undefined ? wrapRad(lm.secondaryTangentRad + drift.dTheta) : undefined,
    freeSideNormalRad: wrapRad(lm.freeSideNormalRad + drift.dTheta),
    observedAtMs,
  };
}

test('adversarial symmetric rooms: ratio test and held-out validation reject false loop closures (0 jumps)', () => {
  // 1. Direct ratio test: two identical corners inside the drift window -> MUST flag ambiguous
  const roomACorner = makeCorner({ id: 1, x: 2.0, y: 2.0, normalARad: Math.PI / 2, normalBRad: 0 });
  const roomBCorner = makeCorner({ id: 2, x: 2.4, y: 2.0, normalARad: Math.PI / 2, normalBRad: 0 });
  const obsMid = makeCorner({ id: 99, x: 2.21, y: 2.0, normalARad: Math.PI / 2, normalBRad: 0, observedAtMs: 9_000 });
  const wideWindow: DriftWindow = { lateralM: 0.6, longitudinalM: 0.6, headingRad: 0.25, maxRadiusM: 0.8 };
  const assoc = matchLandmarkObservation(obsMid, [roomACorner, roomBCorner], wideWindow);
  expect(assoc.matchedId).toBeNull();
  expect(assoc.ambiguous).toBe(true);

  // Also reject infinite line extension (zero perpendicular error, far past wall endpoints) & flipped free side
  const shortWall = makeWall({ id: 10, x: 0.5, y: 2.0, normalRad: Math.PI / 2, lengthM: 0.8 });
  const farExtensionObs = makeWall({ id: 11, x: 2.1, y: 2.0, normalRad: Math.PI / 2, lengthM: 0.6, observedAtMs: 5_000 });
  const flippedSideObs: LandmarkSignature = {
    ...makeWall({ id: 12, x: 0.5, y: 2.0, normalRad: Math.PI / 2, lengthM: 0.8, observedAtMs: 5_000 }),
    freeSideNormalRad: Math.PI / 2, // opposite side of partition wall
  };
  expect(matchLandmarkObservation(farExtensionObs, [shortWall], { lateralM: 0.4, longitudinalM: 2.5, headingRad: 0.2 }).matchedId).toBeNull();
  expect(matchLandmarkObservation(flippedSideObs, [shortWall], wideWindow).matchedId).toBeNull();

  // 2. Two identical 2m x 2m rooms joined by a corridor [2..4, 0.7..1.3]: Room B MUST NOT close onto Room A
  const engine = new LoopClosureEngine({
    mode: 'boundedCorrection',
    // Intentionally relax translation cap to prove held-out + ambiguity guards stop catastrophic jumps even alone
    params: { maxTranslationCorrectionM: 5.0 },
  });

  // Room A keyframes (origin + NE corner + east doorway opening)
  engine.addKeyframe({
    pose: { x: 0.3, y: 0.3, theta: 0 },
    tMs: 0,
    cumulativeTravelM: 0,
    trigger: 'origin',
    zoneId: 0,
    landmarks: [
      makeWall({ id: 101, x: 1.0, y: 0.0, normalRad: -Math.PI / 2, lengthM: 2.0 }),
      makeWall({ id: 102, x: 0.0, y: 1.0, normalRad: Math.PI, lengthM: 2.0 }),
    ],
  });
  engine.addKeyframe({
    pose: { x: 1.6, y: 1.6, theta: 0 },
    tMs: 4_000,
    cumulativeTravelM: 1.8,
    trigger: 'corner',
    zoneId: 0,
    landmarks: [
      makeWall({ id: 103, x: 1.0, y: 2.0, normalRad: Math.PI / 2, lengthM: 2.0 }),
      makeCorner({ id: 105, x: 2.0, y: 2.0, normalARad: Math.PI / 2, normalBRad: 0 }),
      makeCorner({ id: 106, x: 2.0, y: 0.0, normalARad: -Math.PI / 2, normalBRad: 0 }),
    ],
  });
  // Corridor keyframes (distinct held-out evidence connecting Room A -> Room B)
  engine.addKeyframe({
    pose: { x: 2.7, y: 1.0, theta: 0 },
    tMs: 7_000,
    cumulativeTravelM: 3.1,
    trigger: 'portal',
    zoneId: 1,
    landmarks: [
      makeWall({ id: 201, x: 3.0, y: 1.3, normalRad: Math.PI / 2, lengthM: 1.6, adjacentWallDistM: 0.6 }),
      makeWall({ id: 202, x: 3.0, y: 0.7, normalRad: -Math.PI / 2, lengthM: 1.6, adjacentWallDistM: 0.6 }),
    ],
  });
  engine.addKeyframe({
    pose: { x: 3.8, y: 1.0, theta: 0 },
    tMs: 10_000,
    cumulativeTravelM: 4.3,
    trigger: 'portal',
    zoneId: 2,
    landmarks: [
      makeCorner({ id: 203, x: 4.0, y: 1.3, normalARad: Math.PI / 2, normalBRad: Math.PI }),
    ],
  });
  // Room B [4..6, 0..2]: identical NE & SE corners so the rigid solver finds a tempting dx = -4.0 m fit
  const roomBKf = engine.addKeyframe({
    pose: { x: 5.6, y: 1.6, theta: 0 },
    tMs: 14_000,
    cumulativeTravelM: 6.4,
    trigger: 'corner',
    zoneId: 2,
    landmarks: [
      makeCorner({ id: 301, x: 6.0, y: 2.0, normalARad: Math.PI / 2, normalBRad: 0, observedAtMs: 14_000 }),
      makeCorner({ id: 302, x: 6.0, y: 0.0, normalARad: -Math.PI / 2, normalBRad: 0, observedAtMs: 14_500 }),
    ],
  });
  expect(roomBKf).not.toBeNull();

  // Held-out observation from corridor wall that fits locally (~0.01 m) but breaks catastrophically if jumped to Room A
  const heldOutCorridorWall = makeWall({ id: 399, x: 3.02, y: 1.31, normalRad: Math.PI / 2, lengthM: 1.4, observedAtMs: 13_500 });
  const adversarialWindow: DriftWindow = { lateralM: 4.5, longitudinalM: 4.5, headingRad: 0.35, maxRadiusM: 5.0 };

  const falseProposal = engine.proposeClosure({
    fromPoseIndex: roomBKf!.index,
    toPoseIndex: 1,
    observations: roomBKf!.landmarks,
    heldOutObservations: [heldOutCorridorWall],
    driftWindow: adversarialWindow,
  });

  expect(falseProposal.accepted).toBe(false);
  expect(falseProposal.dx).toBeCloseTo(-4.0, 2);
  expect(falseProposal.heldOutResidualAfterM).toBeGreaterThan(falseProposal.heldOutResidualBeforeM);
  expect(falseProposal.rejectedReason).toMatch(/held_out/);
  expect(engine.frameEpoch).toBe(0);
  expect(engine.appliedCorrections).toBe(0);
});

test('well-conditioned revisit recovers bounded (dx, dy, dTheta) and rejects parallel-only walls or home shifts', () => {
  const engine = new LoopClosureEngine({ mode: 'diagnostic' }); // default read-only mode first

  const trueNorthWall = makeWall({ id: 1, x: 1.0, y: 2.0, normalRad: Math.PI / 2, lengthM: 2.0, observedAtMs: 1_000 });
  const trueEastWall = makeWall({ id: 2, x: 2.0, y: 1.0, normalRad: 0, lengthM: 2.0, observedAtMs: 1_500 });
  const trueNorthSouthParallel = makeWall({ id: 3, x: 1.0, y: 0.0, normalRad: -Math.PI / 2, lengthM: 2.0, observedAtMs: 1_800 });
  const trueCorner = makeCorner({ id: 4, x: 2.0, y: 2.0, normalARad: Math.PI / 2, normalBRad: 0, observedAtMs: 2_000 });

  engine.addKeyframe({
    pose: { x: 0, y: 0, theta: Math.PI / 2 },
    tMs: 0,
    cumulativeTravelM: 0,
    trigger: 'origin',
    landmarks: [trueNorthWall, trueEastWall, trueNorthSouthParallel, trueCorner],
  });
  engine.addKeyframe({ pose: { x: 0.2, y: 1.2, theta: 0 }, tMs: 3_000, cumulativeTravelM: 1.2, trigger: 'travel' });
  engine.addKeyframe({ pose: { x: 1.2, y: 1.2, theta: -Math.PI / 2 }, tMs: 6_000, cumulativeTravelM: 2.2, trigger: 'travel' });
  engine.addKeyframe({ pose: { x: 1.2, y: 0.3, theta: Math.PI }, tMs: 9_000, cumulativeTravelM: 3.1, trigger: 'travel' });

  // Robot returns near true pose (1.5, 1.5, 0) with known odometry drift (+0.18 m, -0.12 m, +0.08 rad)
  const trueReturnPose: Pose = { x: 1.5, y: 1.5, theta: 0 };
  const injectedDrift = { dx: 0.18, dy: -0.12, dTheta: 0.08 };
  const driftedPose: Pose = {
    x: trueReturnPose.x + injectedDrift.dx,
    y: trueReturnPose.y + injectedDrift.dy,
    theta: wrapRad(trueReturnPose.theta + injectedDrift.dTheta),
  };

  const obsNorth = driftLandmark(trueNorthWall, trueReturnPose, injectedDrift, 12_000);
  const obsEast = driftLandmark(trueEastWall, trueReturnPose, injectedDrift, 12_400);
  const obsSouth = driftLandmark(trueNorthSouthParallel, trueReturnPose, injectedDrift, 12_600);
  const obsHeldOutCorner = driftLandmark(trueCorner, trueReturnPose, injectedDrift, 12_900);

  const revisitKf = engine.addKeyframe({
    pose: driftedPose,
    tMs: 13_000,
    cumulativeTravelM: 4.5,
    trigger: 'corner',
    landmarks: [obsNorth, obsEast, obsHeldOutCorner],
  });
  expect(revisitKf).not.toBeNull();

  const driftWindow: DriftWindow = { lateralM: 0.45, longitudinalM: 0.45, headingRad: 0.25, maxRadiusM: 0.65 };

  // 1. Parallel-only walls (North + South) are ill-conditioned -> MUST reject
  const parallelProposal = engine.proposeClosure({
    fromPoseIndex: revisitKf!.index,
    toPoseIndex: 0,
    observations: [obsNorth, obsSouth],
    heldOutObservations: [obsHeldOutCorner],
    driftWindow,
  });
  expect(parallelProposal.accepted).toBe(false);
  expect(parallelProposal.rejectedReason).toBe('ill_conditioned_normals');

  // 2. Diagnostic mode validates orthogonal walls + held-out corner accurately WITHOUT incrementing frameEpoch
  const diagProposal = engine.proposeClosure({
    fromPoseIndex: revisitKf!.index,
    toPoseIndex: 0,
    observations: [obsNorth, obsEast],
    heldOutObservations: [obsHeldOutCorner],
    driftWindow,
  });
  expect(diagProposal.accepted).toBe(true);
  expect(diagProposal.diagnosticOnly).toBe(true);
  expect(diagProposal.dx).toBeCloseTo(-injectedDrift.dx, 3);
  expect(diagProposal.dy).toBeCloseTo(-injectedDrift.dy, 3);
  expect(diagProposal.dTheta).toBeCloseTo(-injectedDrift.dTheta, 3);
  expect(diagProposal.heldOutResidualBeforeM).toBeGreaterThan(0.15);
  expect(diagProposal.heldOutResidualAfterM).toBeLessThan(0.01);
  expect(engine.frameEpoch).toBe(0);

  // 3. Confirmed home origin protection: shifting an anchored home landmark at (0,0) MUST be rejected
  const anchoredHome: LandmarkSignature = {
    id: 500,
    kind: 'home',
    center: { x: 0, y: 0 },
    primaryNormalRad: Math.PI / 2,
    primaryTangentRad: 0,
    primaryLengthM: 0,
    freeSideNormalRad: -Math.PI / 2,
    epoch: 0,
    observedAtMs: 12_950,
    independentCount: 2,
  };
  const shiftHomeProposal = engine.proposeClosure({
    fromPoseIndex: revisitKf!.index,
    toPoseIndex: 0,
    observations: [obsNorth, obsEast],
    heldOutObservations: [obsHeldOutCorner, anchoredHome],
    driftWindow,
  });
  expect(shiftHomeProposal.accepted).toBe(false);
  expect(shiftHomeProposal.rejectedReason).toBe('would_shift_home_origin');

  // 4. boundedCorrection: the pose moves by at most the step cap, never on a diagnostic proposal or
  // after a recent ambiguity, and frameEpoch increments only when the capped correction is applied.
  expect(boundedPoseCorrection(diagProposal, []).apply).toBe(false);
  engine.setMode('boundedCorrection');
  const applied = engine.proposeClosure({
    fromPoseIndex: revisitKf!.index,
    toPoseIndex: 0,
    observations: [obsNorth, obsEast],
    heldOutObservations: [obsHeldOutCorner],
    driftWindow,
  });
  expect(applied.accepted).toBe(true);
  expect(applied.diagnosticOnly).toBe(false);
  expect(engine.frameEpoch).toBe(0);
  const ambiguous = { ...applied, accepted: false, rejectedReason: 'ambiguous_keyframe_match' };
  expect(boundedPoseCorrection(applied, [ambiguous])).toEqual({ apply: false, reason: 'recent_ambiguity' });
  expect(boundedPoseCorrection({ ...applied, dTheta: 0.2 }, []).apply).toBe(false);
  const correction = boundedPoseCorrection(applied, []);
  if (!correction.apply) throw new Error(correction.reason);
  expect(Math.hypot(correction.dx, correction.dy)).toBeLessThanOrEqual(BOUNDED_CORRECTION_PARAMS.maxStepTranslationM + 1e-9);
  expect(correction.clamped).toBe(true);
  expect(correction.dx * applied.dx + correction.dy * applied.dy).toBeGreaterThan(0); // same direction
  expect(engine.applyCorrection(applied.fromPoseIndex, correction.dx, correction.dy)).toBe(true);
  expect(engine.frameEpoch).toBe(1);
  expect(engine.appliedCorrections).toBe(1);
  expect(boundedPoseCorrection({ ...applied, sawAmbiguity: true }, []).apply).toBe(false);
  const total = { dx: 0, dy: 0, distanceM: 0 };
  for (let i = 0; i < 6; i++) {
    const next = boundedPoseCorrection({ ...applied, dx: 0.22, dy: 0 }, [], undefined, total);
    if (!next.apply) continue;
    total.dx += next.dx;
    total.dy += next.dy;
    total.distanceM += Math.hypot(next.dx, next.dy);
  }
  expect(total.distanceM).toBeCloseTo(0.22, 8);
  expect(total.distanceM).toBeLessThanOrEqual(0.22);
});

test('repeated bounces are not independent evidence, arrival honesty never promotes none, and corridor calibration separates axes', () => {
  // 1. Repeated bounces on the exact same wall spot do NOT count as independent evidence
  const engine = new LoopClosureEngine();
  engine.addKeyframe({ pose: { x: 0, y: 0, theta: Math.PI / 2 }, tMs: 0, cumulativeTravelM: 0, trigger: 'origin' });

  const bounce1 = makeWall({
    id: 1,
    x: 0.0,
    y: 0.5,
    normalRad: Math.PI / 2,
    lengthM: 0.4,
    observedAtMs: 1_000,
    independentCount: 1,
    observerPose: { x: 0.0, y: 0.42, theta: Math.PI / 2 },
    cumulativeTravelM: 0.42,
  });
  const bounce2 = makeWall({
    id: 1,
    x: 0.01,
    y: 0.505,
    normalRad: Math.PI / 2 + 0.02,
    lengthM: 0.4,
    observedAtMs: 1_250,
    independentCount: 1,
    observerPose: { x: 0.01, y: 0.43, theta: Math.PI / 2 + 0.03 },
    cumulativeTravelM: 0.44,
  });
  const displacedFollowUp = makeWall({
    id: 1,
    x: 0.25,
    y: 0.50,
    normalRad: Math.PI / 2,
    lengthM: 0.4,
    observedAtMs: 2_600,
    independentCount: 1,
    observerPose: { x: 0.25, y: 0.42, theta: Math.PI / 2 },
    cumulativeTravelM: 0.68,
  });

  expect(isIndependentEvidence(bounce1, bounce2)).toBe(false);
  expect(isIndependentEvidence(bounce1, displacedFollowUp)).toBe(true);

  const r1 = engine.recordLandmarkObservation(0, bounce1);
  const r2 = engine.recordLandmarkObservation(0, bounce2);
  expect(r1?.landmark.independentCount).toBe(1);
  expect(r2?.independentIncremented).toBe(false);
  expect(r2?.landmark.independentCount).toBe(1);

  const bounceMatch = matchLandmarkObservation(
    bounce2,
    [bounce1],
    { lateralM: 0.2, longitudinalM: 0.3, headingRad: 0.2 },
    { requireIndependentFollowUp: true },
  );
  expect(bounceMatch.matchedId).toBeNull();
  expect(bounceMatch.reason).toBe('repeated_bounce_not_independent');

  const r3 = engine.recordLandmarkObservation(0, displacedFollowUp);
  expect(r3?.independentIncremented).toBe(true);
  expect(r3?.landmark.independentCount).toBe(2);

  // 2. Arrival honesty strictly separates evidence | estimated | none | failed and NEVER promotes none
  const failed = classifyArrivalHonesty({ behaviorSucceeded: false, estimatedDistanceM: 0.05 });
  expect(failed.category).toBe('failed');
  expect(failed.arrivalConfidence).toBe('none');

  const outsideZoneButSucceeded = classifyArrivalHonesty({ behaviorSucceeded: true, estimatedDistanceM: 0.28 });
  expect(outsideZoneButSucceeded.category).toBe('none');
  expect(outsideZoneButSucceeded.arrivalConfidence).toBe('none');

  const priorNoneNoCriteria = classifyArrivalHonesty({
    behaviorSucceeded: true,
    estimatedDistanceM: 0.10,
    priorConfidence: 'none',
  });
  expect(priorNoneNoCriteria.category).toBe('none');
  expect(priorNoneNoCriteria.arrivalConfidence).toBe('none');

  const estimated = classifyArrivalHonesty({
    behaviorSucceeded: true,
    estimatedDistanceM: 0.16,
    odometryValid: true,
  });
  expect(estimated.category).toBe('estimated');
  expect(estimated.withinHomeZone).toBe(true); // <= 0.18 m internal home zone
  expect(estimated.withinOfflineRadius).toBe(false); // > 0.15 m strict offline metric

  const evidence = classifyArrivalHonesty({
    behaviorSucceeded: true,
    estimatedDistanceM: 0.08,
    dockedByWalls: true,
  });
  expect(evidence.category).toBe('evidence');
  expect(evidence.withinOfflineRadius).toBe(true);

  const matrix = buildArrivalConfusionMatrix([
    { category: 'evidence', trueErrorM: 0.07 },
    { category: 'estimated', trueErrorM: 0.19 },
    { category: 'none', trueErrorM: 0.42 },
    { category: 'failed', trueErrorM: 1.1 },
  ]);
  expect(matrix.evidence.withinRadius).toBe(1);
  expect(matrix.estimated.outsideRadius).toBe(1);
  expect(matrix.none.p95ErrorM).toBeCloseTo(0.42, 4);

  // 3. Corridor calibration separates lateral vs longitudinal uncertainty & active localization prefers corner
  let cal = createConfidenceCalibrationState(0.20, 0); // corridor along +X
  cal = updateConfidenceCalibration(cal, { distanceM: 3.0, turnRad: 0.2, motionHeadingRad: 0, correctorActive: false });
  const lonBeforeWall = cal.longitudinalUncertaintyM;
  const latBeforeWall = cal.lateralUncertaintyM;
  cal = updateConfidenceCalibration(cal, { verifiedWallNormalRad: Math.PI / 2, verificationQuality: 0.9 });
  expect(cal.lateralUncertaintyM).toBeLessThan(latBeforeWall);
  expect(cal.longitudinalUncertaintyM).toBeCloseTo(lonBeforeWall, 6);
  expect(cal.isCalibrated).toBe(false);
  expect(cal.calibratedProbability).toBeNull();

  // Calibrate band empirically
  for (let i = 0; i < 6; i++) {
    cal = recordCalibrationSample(cal, cal.rawConfidenceIndex, i < 4 ? 0.12 : 0.30);
  }
  expect(cal.isCalibrated).toBe(true);
  expect(cal.calibratedProbability).toBeCloseTo(4 / 6, 4);

  const sideWallScore = scoreActiveLocalizationCandidate(
    {
      landmarkId: 1,
      kind: 'wall',
      normalRad: Math.PI / 2, // perpendicular to corridor -> only observes already-tight lateral axis
      pReach: 0.9,
      pCorrectAssoc: 0.9,
      expectedErrorReductionM: 0.3,
      approachTimeS: 4,
      repeatContacts: 0.5,
      homeDetourS: 2,
    },
    cal,
  );
  const cornerScore = scoreActiveLocalizationCandidate(
    {
      landmarkId: 2,
      kind: 'corner',
      normalRad: Math.PI / 2,
      secondaryNormalRad: 0, // observes longitudinal axis too
      pReach: 0.9,
      pCorrectAssoc: 0.9,
      expectedErrorReductionM: 0.3,
      approachTimeS: 4,
      repeatContacts: 0.5,
      homeDetourS: 2,
    },
    cal,
  );
  expect(cornerScore.utility).toBeGreaterThan(sideWallScore.utility);
});
