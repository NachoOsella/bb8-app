import { wrapRad } from '../../shared/angles';
import type { Pose } from '../map/params';
import type { Waypoint } from '../planning';
import { clamp01, PHASE10_PARAMS, type ArrivalConfidence } from './types';

/**
 * Pure, deterministic Phase 11D module for:
 * - independent-evidence landmark association (`matchLandmarkObservation`),
 * - anisotropic lateral/longitudinal uncertainty and calibrated reliability bands,
 * - two-stage diagnostic / bounded rigid-2D loop closure (`LoopClosureEngine`),
 * - normalized active localization utility scoring (`scoreActiveLocalizationCandidate`),
 * - strict arrival honesty classification (`classifyArrivalHonesty`).
 *
 * Layer invariants:
 * - Pure brain/ module: no Date.now(), Math.random(), timers, React, or BLE.
 * - Read-only by default (`mode: 'diagnostic'`); never mutates ChunkedGrid or SLAM state.
 * - Increments `frameEpoch` only when a capped correction is applied (`applyCorrection`).
 */

export const LOOP_CLOSURE_PARAMS = {
  /** Bounded pose keyframes retained per session (origin keyframe 0 is never evicted). */
  maxKeyframes: 96,
  /** Bounded proposal history retained for diagnostics. */
  maxProposals: 64,
  /** Bounded landmarks stored per keyframe. */
  maxLandmarksPerKeyframe: 24,
  /** Travel interval (m) between automatic periodic keyframes. */
  keyframeSpacingM: 0.55,
  /** Minimum keyframe index separation to consider a loop revisit. */
  minKeyframeSeparation: 3,
  /** Minimum cumulative travel (m) between keyframes to consider a loop revisit. */
  minLoopTravelM: 2.0,
  /** Minimum spatial separation (m) to treat two observations as independent (not a bounce). */
  minIndependentSeparationM: 0.14,
  /** Minimum maneuver / viewing-angle change (rad) to count as independent when displacement is small. */
  minIndependentManeuverRad: 25 * Math.PI / 180,
  /** Minimum intervening travel (m) for a revisit to the same spot to count as independent. */
  minIndependentTravelM: 0.35,
  /** Minimum time gap (ms) before a maneuver at the same spot counts as independent (bounce guard). */
  minBounceCooldownMs: 400,
  /** Base tangent/normal angle tolerance (rad) before adding driftWindow.headingRad. */
  maxAngleDiffRad: 20 * Math.PI / 180,
  /** Base free-side normal tolerance (rad) before adding driftWindow.headingRad. */
  freeSideMaxAngleRad: 55 * Math.PI / 180,
  /** Hard cap on longitudinal extension past finite wall endpoints (m) — prevents infinite line matches. */
  maxLongitudinalExtensionM: 0.25,
  /** Minimum overlap (m) preferred when matching two finite wall segments. */
  minLongitudinalOverlapM: 0.05,
  /** Minimum similarity score in [0, 1] required for a landmark match. */
  minMatchScore: 0.45,
  /** Ratio test: if secondBest / best >= this, association is marked ambiguous. */
  ratioTestMaxSecondOverBest: 0.80,
  /** Ratio test: if best - secondBest < this (with a second candidate), association is marked ambiguous. */
  ratioTestMinMargin: 0.10,
  /** Minimum eigenvalue ratio (lambda_min / lambda_max) of the 2x2 normal matrix (rejects near-parallel walls). */
  minConditionRatio: 0.10,
  /** Maximum physically plausible translation correction per accepted loop closure (m). */
  maxTranslationCorrectionM: 0.80,
  /** Maximum physically plausible rotation correction per accepted loop closure (rad). */
  maxRotationCorrectionRad: 35 * Math.PI / 180,
  /** Maximum acceptable held-out residual after applying a loop closure (m). */
  maxHeldOutResidualAfterM: 0.16,
  /** Penalty residual (m) assigned when a held-out landmark becomes incompatible after transform. */
  unmatchedHeldOutPenaltyM: 1.0,
  /** Tolerance (m) guarding confirmed home origin (0, 0) against spurious shifts. */
  homeOriginToleranceM: 0.05,
  /** Minimum calibration samples per reliability band before reporting calibrated probability. */
  minCalibrationSamples: 5,
  /** Default radius (m) for the calibrated reliability question ("within 20 cm?"). */
  defaultCalibrationRadiusM: 0.20,
  /** Strict offline home-arrival evaluation radius (m), kept distinct from internal homeZoneRadiusM (0.18 m). */
  offlineArrivalRadiusM: 0.15,
  /** Normalization scales for ActiveLocalizationScore (Section 6.5). */
  normErrorReductionM: 0.35,
  normApproachTimeS: 20,
  normRepeatContacts: 4,
  normHomeDetourS: 25,
} as const;

export type LoopClosureParams = Readonly<{ [K in keyof typeof LOOP_CLOSURE_PARAMS]: number }>;

/**
 * Caps for `boundedCorrection` mode (guide §6.4, ADR-037). Much tighter than the plausibility bounds
 * above: those reject a proposal, these bound what one accepted closure may move the robot.
 */
export const BOUNDED_CORRECTION_PARAMS = {
  /** Largest translation (m) one closure may apply to the pose; larger fits are clamped to it. */
  maxStepTranslationM: 0.15,
  /** Largest heading residual (rad) of a fit whose translation is applied (heading is never applied). */
  maxHeadingResidualRad: 6 * Math.PI / 180,
  /** Held-out residual must drop by at least this much (m): independent evidence has to agree. */
  minHeldOutImprovementM: 0.02,
  /** Proposals scanned back for an ambiguity rejection (symmetric rooms) that blocks any correction. */
  ambiguityLookback: 8,
} as const;

export type BoundedCorrectionParams = Readonly<{ [K in keyof typeof BOUNDED_CORRECTION_PARAMS]: number }>;

export type BoundedPoseCorrection =
  | Readonly<{ apply: true; dx: number; dy: number; clamped: boolean }>
  | Readonly<{ apply: false; reason: string }>;

const AMBIGUOUS_REASONS = new Set(['ambiguous_keyframe_match', 'ambiguous_association', 'ambiguous_ratio_test']);

/**
 * Turns an accepted `boundedCorrection` proposal into a capped pose translation, or refuses it.
 * The fit's rotation is about the current keyframe pose, so (dx, dy) is exactly what the closure would
 * move the robot by. Only the translation is applied: heading stays with the wall-line corrector
 * (doc 21), which already estimates it, and a fit with a large heading residual is refused outright.
 * Refused: diagnostic or rejected proposals, held-out evidence that does not improve, and any recent
 * ambiguity (two similar places in the drift window).
 */
export function boundedPoseCorrection(
  proposal: LoopClosureProposal,
  recent: readonly LoopClosureProposal[],
  params: BoundedCorrectionParams = BOUNDED_CORRECTION_PARAMS,
  applied = { dx: 0, dy: 0, distanceM: 0 },
): BoundedPoseCorrection {
  if (proposal.diagnosticOnly) return { apply: false, reason: 'diagnostic' };
  if (!proposal.accepted || proposal.rejectedReason !== undefined) return { apply: false, reason: 'rejected' };
  const { dTheta, heldOutResidualBeforeM: before, heldOutResidualAfterM: after } = proposal;
  // Hypotheses stay in map coordinates. Only the residual fit can move the pose.
  const dx = proposal.dx - applied.dx;
  const dy = proposal.dy - applied.dy;
  if (![dx, dy, dTheta, before, after, applied.distanceM].every(Number.isFinite)) return { apply: false, reason: 'non_finite' };
  const lookback = Math.max(0, Math.floor(params.ambiguityLookback));
  if (proposal.sawAmbiguity || (lookback > 0 && recent.slice(-lookback).some(p =>
    p.sawAmbiguity || (p.rejectedReason !== undefined && AMBIGUOUS_REASONS.has(p.rejectedReason))))) {
    return { apply: false, reason: 'recent_ambiguity' };
  }
  if (before - after < params.minHeldOutImprovementM) return { apply: false, reason: 'no_held_out_improvement' };
  if (Math.abs(wrapRad(dTheta)) > params.maxHeadingResidualRad) return { apply: false, reason: 'heading_residual' };
  const norm = Math.hypot(dx, dy);
  if (norm < 1e-6) return { apply: false, reason: 'negligible' };
  const remaining = Math.min(Math.hypot(proposal.dx, proposal.dy),
    LOOP_CLOSURE_PARAMS.maxTranslationCorrectionM) - applied.distanceM;
  if (remaining < 1e-6) return { apply: false, reason: 'budget_exhausted' };
  const scale = Math.min(1, params.maxStepTranslationM / norm, remaining / norm);
  return { apply: true, dx: dx * scale, dy: dy * scale, clamped: scale < 1 };
}

export type LandmarkKind = 'wall' | 'corner' | 'opening' | 'home';

/**
 * Local geometric and contextual landmark signature (Section 6.3).
 *
 * Reverse-direction invariance:
 * - Observing the same wall side while traveling in reverse flips the travel tangent by pi,
 *   so `primaryTangentRad` is compared modulo pi while `primaryNormalRad` and `freeSideNormalRad`
 *   remain invariant.
 * - Observing the opposite side of a thin partition wall flips `freeSideNormalRad` by ~pi,
 *   which free-side consistency explicitly rejects.
 */
export type LandmarkSignature = Readonly<{
  id: number;
  kind: LandmarkKind;
  /** Landmark center in the map frame of `epoch` (m). */
  center: Readonly<Waypoint>;
  /** Primary dominant outward normal (rad, free space -> occupied surface). */
  primaryNormalRad: number;
  /** Primary dominant tangent (rad, compared modulo pi). */
  primaryTangentRad: number;
  /** Primary segment length (m; 0 for point-only landmarks). */
  primaryLengthM: number;
  /** Secondary dominant outward normal (rad), e.g., second wall forming a corner. */
  secondaryNormalRad?: number;
  /** Secondary dominant tangent (rad, compared modulo pi). */
  secondaryTangentRad?: number;
  /** Secondary segment length (m). */
  secondaryLengthM?: number;
  /** Unit normal direction pointing into confirmed free space (rad). */
  freeSideNormalRad: number;
  /** Distance to nearest parallel or adjacent wall (m), when known. */
  adjacentWallDistM?: number;
  /** Signed vector from landmark center to a nearby opening/doorway (m), when known. */
  nearbyOpeningOffset?: Readonly<Waypoint>;
  /** Coordinate frame epoch when this signature was recorded. */
  epoch: number;
  /** Monotonic observation timestamp (ms). */
  observedAtMs: number;
  /** Count of independent observations supporting this landmark (never inflated by bounces). */
  independentCount: number;
  /** Optional zone identifier for contextual coherence. */
  zoneId?: number;
  /** Optional keyframe index that produced this observation. */
  keyframeIndex?: number;
  /** Optional robot pose at observation time (used for bounce vs independent-maneuver separation). */
  observerPose?: Readonly<Pose>;
  /** Optional cumulative robot travel (m) at observation time. */
  cumulativeTravelM?: number;
}>;

/** Plausible drift search window derived from anisotropic pose uncertainty. */
export type DriftWindow = Readonly<{
  /** Perpendicular / lateral uncertainty bound (m). */
  lateralM: number;
  /** Longitudinal uncertainty bound along wall/corridor (m). */
  longitudinalM: number;
  /** Heading uncertainty bound (rad). */
  headingRad: number;
  /** Optional hard Euclidean search radius cap (m). */
  maxRadiusM?: number;
}>;

/** Result of associating one landmark observation against known landmarks. */
export type AssociationResult = Readonly<{
  matchedId: number | null;
  ambiguous: boolean;
  bestScore: number;
  secondBestScore: number;
  residualPerpM: number;
  angleDiffRad: number;
  reason: string;
}>;

/** Optional controls for `matchLandmarkObservation`. */
export type MatchLandmarkOptions = Readonly<{
  params?: Partial<LoopClosureParams>;
  /** Prior observations of the candidate/spot to verify follow-up independence (anti-bounce). */
  priorObservations?: readonly LandmarkSignature[];
  /** When true, requires `obs` to be independent from the matched landmark's last observation. */
  requireIndependentFollowUp?: boolean;
  /** Intervening cumulative travel (m) since prior observation, if not stored on signatures. */
  traveledSincePriorM?: number;
}>;

/** Proposal produced by `LoopClosureEngine` (diagnostic read-only or bounded correction). */
export type LoopClosureProposal = Readonly<{
  sawAmbiguity?: boolean;
  accepted: boolean;
  diagnosticOnly: boolean;
  fromPoseIndex: number;
  toPoseIndex: number;
  dx: number;
  dy: number;
  dTheta: number;
  heldOutResidualBeforeM: number;
  heldOutResidualAfterM: number;
  rejectedReason?: string;
}>;

/** Empirical reliability band calibrating raw confidence index against a concrete radius question. */
export type ReliabilityBand = Readonly<{
  minIndex: number;
  maxIndex: number;
  samples: number;
  withinRadiusCount: number;
  /** Empirical hit rate in [0, 1], or null until enough samples exist in this band. */
  calibratedProbability: number | null;
}>;

/**
 * Separates lateral vs longitudinal uncertainty (critical in corridors) and tracks calibrated
 * reliability bands rather than treating raw uncalibrated scores as true probabilities (Section 6.2).
 */
export type ConfidenceCalibrationState = Readonly<{
  /** Raw uncalibrated confidence index in [0, 1]. */
  rawConfidenceIndex: number;
  /** Calibrated probability of being within `targetRadiusM`, or null if active band is uncalibrated. */
  calibratedProbability: number | null;
  /** True only when the active band has at least `minCalibrationSamples` empirical samples. */
  isCalibrated: boolean;
  /** Concrete error radius (m) calibrated by the bands (default 0.20 m). */
  targetRadiusM: number;
  /** Estimated 1-sigma uncertainty perpendicular to `corridorAxisRad` (m). */
  lateralUncertaintyM: number;
  /** Estimated 1-sigma uncertainty parallel to `corridorAxisRad` (m). */
  longitudinalUncertaintyM: number;
  /** Estimated 1-sigma heading uncertainty (rad). */
  headingUncertaintyRad: number;
  /** Dominant corridor/wall tangent direction (rad, mod pi). */
  corridorAxisRad: number;
  /** Partition of [0, 1] into empirical reliability bands. */
  bands: readonly ReliabilityBand[];
}>;

/** Input metrics for evaluating an active localization reference candidate (Section 6.5). */
export type ActiveLocalizationCandidateInput = Readonly<{
  landmarkId: number;
  kind: LandmarkKind;
  /** Probability in [0, 1] of safely reaching the candidate. */
  pReach: number;
  /** Probability in [0, 1] of unambiguous correct association. */
  pCorrectAssoc: number;
  /** Raw expected position error reduction (m) if successfully verified. */
  expectedErrorReductionM: number;
  /** Estimated approach duration (s). */
  approachTimeS: number;
  /** Expected repeat contact count / bump risk along the approach. */
  repeatContacts: number;
  /** Extra detour time away from home (s). */
  homeDetourS: number;
  /** Optional wall normal (rad) used to weight observability against lateral/longitudinal uncertainty. */
  normalRad?: number;
  /** Optional secondary normal (rad) for corners (constrains both axes). */
  secondaryNormalRad?: number;
  /** Optional disambiguation bonus in [0, 1] when two map hypotheses disagree at this landmark. */
  hypothesisDisambiguation?: number;
}>;

/**
 * Normalized active localization utility (Section 6.5):
 * `utility = pReach * pCorrectAssoc * expectedErrorReduction - approachCost - repeatContactRisk - homeDetourCost`
 */
export type ActiveLocalizationScore = Readonly<{
  landmarkId: number;
  pReach: number;
  pCorrectAssoc: number;
  expectedErrorReduction: number;
  approachCost: number;
  repeatContactRisk: number;
  homeDetourCost: number;
  utility: number;
}>;

export type LoopClosureMode = 'diagnostic' | 'boundedCorrection';

export type KeyframeTrigger = 'origin' | 'travel' | 'portal' | 'corner';

export type PoseKeyframe = Readonly<{
  index: number;
  pose: Readonly<Pose>;
  tMs: number;
  cumulativeTravelM: number;
  trigger: KeyframeTrigger;
  epoch: number;
  zoneId?: number;
  landmarks: readonly LandmarkSignature[];
}>;

export type ArrivalHonestyCategory = 'evidence' | 'estimated' | 'none' | 'failed';

export type ArrivalHonestyInput = Readonly<{
  behaviorSucceeded: boolean;
  estimatedDistanceM: number;
  /** Internal home zone radius (m); defaults to PHASE10_PARAMS.homeZoneRadiusM (0.18 m). */
  homeZoneRadiusM?: number;
  /** Strict offline evaluation radius (m); defaults to 0.15 m (preserved separately). */
  offlineEvalRadiusM?: number;
  dockedByWalls?: boolean;
  independentPhysicalEvidence?: boolean;
  strongSlamEvidence?: boolean;
  lost?: boolean;
  odometryValid?: boolean;
  /** Previously evaluated confidence; never auto-promoted from 'none' without criteria. */
  priorConfidence?: ArrivalConfidence;
}>;

export type ArrivalHonestyResult = Readonly<{
  category: ArrivalHonestyCategory;
  arrivalConfidence: ArrivalConfidence;
  withinHomeZone: boolean;
  withinOfflineRadius: boolean;
  reason: string;
}>;

export type ArrivalConfusionRow = Readonly<{
  withinRadius: number;
  outsideRadius: number;
  p95ErrorM: number | null;
}>;

export type ArrivalConfusionMatrix = Readonly<Record<ArrivalHonestyCategory, ArrivalConfusionRow>>;

// --- Pure angle & geometry helpers ---

/** Smallest angular difference between two undirected lines/tangents modulo pi, in [0, pi/2]. */
export function angleDiffModPi(aRad: number, bRad: number): number {
  const diff = Math.abs(wrapRad(aRad - bRad));
  return diff > Math.PI / 2 ? Math.PI - diff : diff;
}

/**
 * Returns true if `next` represents independent follow-up evidence relative to `prev`,
 * separated by displacement, maneuver/viewing angle, or intervening travel.
 * Repeated bounces at the same spot without moving or turning return false (Section 6.3).
 */
export function isIndependentEvidence(
  prev: LandmarkSignature,
  next: LandmarkSignature,
  paramsOverrides?: Partial<LoopClosureParams>,
  traveledBetweenM?: number,
): boolean {
  const p = resolveParams(paramsOverrides);
  const travelDelta = traveledBetweenM ?? (
    prev.cumulativeTravelM !== undefined && next.cumulativeTravelM !== undefined
      ? Math.abs(next.cumulativeTravelM - prev.cumulativeTravelM)
      : undefined
  );
  if (travelDelta !== undefined && Number.isFinite(travelDelta) && travelDelta >= p.minIndependentTravelM) {
    return true;
  }

  const centerDist = Math.hypot(next.center.x - prev.center.x, next.center.y - prev.center.y);
  const poseDist = prev.observerPose && next.observerPose
    ? Math.hypot(next.observerPose.x - prev.observerPose.x, next.observerPose.y - prev.observerPose.y)
    : 0;
  const maxDisp = Math.max(centerDist, poseDist);
  if (maxDisp >= p.minIndependentSeparationM) {
    return true;
  }

  const dtMs = Math.abs(next.observedAtMs - prev.observedAtMs);
  const poseTurnRad = prev.observerPose && next.observerPose
    ? Math.abs(wrapRad(next.observerPose.theta - prev.observerPose.theta))
    : 0;
  const normalDiffRad = Math.abs(wrapRad(next.primaryNormalRad - prev.primaryNormalRad));
  const maneuverRad = Math.max(poseTurnRad, normalDiffRad);

  if (maneuverRad >= p.minIndependentManeuverRad && dtMs >= p.minBounceCooldownMs) {
    return true;
  }

  return false;
}

// --- Landmark association (Section 6.3) ---

type CandidateEval = Readonly<{
  landmark: LandmarkSignature;
  score: number;
  perpDist: number;
  angleDiff: number;
  swappedCornerNormals: boolean;
}>;

/**
 * Associates a landmark observation against known landmarks inside a drift-derived window.
 *
 * Enforces:
 * 1. Drift-window spatial gating (lateral, longitudinal, and Euclidean radius).
 * 2. Tangent angle comparison modulo pi + free-side consistency.
 * 3. Perpendicular distance + finite longitudinal overlap (never matches infinite line extensions).
 * 4. Ratio test comparing best vs second-best candidate (flags ambiguity in symmetric rooms).
 * 5. Independent follow-up check (rejects repeated single-spot bounces when checking independence).
 */
export function matchLandmarkObservation(
  obs: LandmarkSignature,
  landmarks: readonly LandmarkSignature[],
  driftWindow: DriftWindow,
  options?: MatchLandmarkOptions,
): AssociationResult {
  const p = resolveParams(options?.params);
  if (!isFiniteSignature(obs) || !isFiniteDriftWindow(driftWindow) || landmarks.length === 0) {
    return {
      matchedId: null,
      ambiguous: false,
      bestScore: 0,
      secondBestScore: 0,
      residualPerpM: Infinity,
      angleDiffRad: Infinity,
      reason: 'no_candidate_in_window',
    };
  }

  const evaluated: CandidateEval[] = [];
  for (const lm of landmarks) {
    const ev = evaluateLandmarkPair(obs, lm, driftWindow, p);
    if (ev) evaluated.push(ev);
  }

  if (evaluated.length === 0) {
    return {
      matchedId: null,
      ambiguous: false,
      bestScore: 0,
      secondBestScore: 0,
      residualPerpM: Infinity,
      angleDiffRad: Infinity,
      reason: 'no_candidate_in_window',
    };
  }

  evaluated.sort((a, b) => b.score - a.score || a.perpDist - b.perpDist || a.landmark.id - b.landmark.id);
  const best = evaluated[0]!;
  const second = evaluated[1];
  const secondBestScore = second?.score ?? 0;

  if (best.score < p.minMatchScore) {
    return {
      matchedId: null,
      ambiguous: false,
      bestScore: best.score,
      secondBestScore,
      residualPerpM: best.perpDist,
      angleDiffRad: best.angleDiff,
      reason: 'below_min_score',
    };
  }

  if (
    second !== undefined &&
    (secondBestScore / best.score >= p.ratioTestMaxSecondOverBest ||
      best.score - secondBestScore < p.ratioTestMinMargin)
  ) {
    return {
      matchedId: null,
      ambiguous: true,
      bestScore: best.score,
      secondBestScore,
      residualPerpM: best.perpDist,
      angleDiffRad: best.angleDiff,
      reason: 'ambiguous_ratio_test',
    };
  }

  // Anti-bounce / independent follow-up check when requested or when prior observations are provided
  if (options?.priorObservations && options.priorObservations.length > 0) {
    const hasIndependentPrior = options.priorObservations.some(
      prior => isIndependentEvidence(prior, obs, p, options.traveledSincePriorM),
    );
    if (!hasIndependentPrior) {
      return {
        matchedId: null,
        ambiguous: false,
        bestScore: best.score,
        secondBestScore,
        residualPerpM: best.perpDist,
        angleDiffRad: best.angleDiff,
        reason: 'repeated_bounce_not_independent',
      };
    }
  } else if (options?.requireIndependentFollowUp) {
    if (!isIndependentEvidence(best.landmark, obs, p, options.traveledSincePriorM)) {
      return {
        matchedId: null,
        ambiguous: false,
        bestScore: best.score,
        secondBestScore,
        residualPerpM: best.perpDist,
        angleDiffRad: best.angleDiff,
        reason: 'repeated_bounce_not_independent',
      };
    }
  }

  return {
    matchedId: best.landmark.id,
    ambiguous: false,
    bestScore: best.score,
    secondBestScore,
    residualPerpM: best.perpDist,
    angleDiffRad: best.angleDiff,
    reason: 'matched',
  };
}

function evaluateLandmarkPair(
  obs: LandmarkSignature,
  lm: LandmarkSignature,
  driftWindow: DriftWindow,
  p: LoopClosureParams,
): CandidateEval | null {
  if (!isFiniteSignature(lm) || obs.kind !== lm.kind) return null;

  const dx = obs.center.x - lm.center.x;
  const dy = obs.center.y - lm.center.y;
  const euclidDist = Math.hypot(dx, dy);

  const latBound = Math.max(0.05, driftWindow.lateralM);
  const longBound = Math.max(0.05, driftWindow.longitudinalM);
  const maxRadius = driftWindow.maxRadiusM ?? Math.hypot(latBound, longBound);
  const maxAngle = Math.min(p.maxAngleDiffRad + driftWindow.headingRad, Math.PI / 2.2);
  const maxFreeSideAngle = Math.min(p.freeSideMaxAngleRad + driftWindow.headingRad, Math.PI * 0.48);

  // Free-side consistency (distinguishes front vs back of partition walls and flipped rooms)
  const freeSideDiff = Math.abs(wrapRad(obs.freeSideNormalRad - lm.freeSideNormalRad));
  if (freeSideDiff > maxFreeSideAngle) return null;

  // Tangent (mod pi) and normal consistency (for corners, allow swapped primary/secondary walls)
  let tangentDiff = angleDiffModPi(obs.primaryTangentRad, lm.primaryTangentRad);
  let normalDiff = Math.abs(wrapRad(obs.primaryNormalRad - lm.primaryNormalRad));
  let swappedCornerNormals = false;

  if (obs.secondaryNormalRad !== undefined && lm.secondaryNormalRad !== undefined) {
    const obsSecTan = obs.secondaryTangentRad ?? wrapRad(obs.secondaryNormalRad + Math.PI / 2);
    const lmSecTan = lm.secondaryTangentRad ?? wrapRad(lm.secondaryNormalRad + Math.PI / 2);

    const directNormErr = Math.max(
      normalDiff,
      Math.abs(wrapRad(obs.secondaryNormalRad - lm.secondaryNormalRad)),
    );
    const directTanErr = Math.max(tangentDiff, angleDiffModPi(obsSecTan, lmSecTan));

    const swapNormErr = Math.max(
      Math.abs(wrapRad(obs.primaryNormalRad - lm.secondaryNormalRad)),
      Math.abs(wrapRad(obs.secondaryNormalRad - lm.primaryNormalRad)),
    );
    const swapTanErr = Math.max(
      angleDiffModPi(obs.primaryTangentRad, lmSecTan),
      angleDiffModPi(obsSecTan, lm.primaryTangentRad),
    );

    if (swapNormErr < directNormErr) {
      normalDiff = swapNormErr;
      tangentDiff = swapTanErr;
      swappedCornerNormals = true;
    } else {
      normalDiff = directNormErr;
      tangentDiff = directTanErr;
    }
  }

  if (tangentDiff > maxAngle || normalDiff > maxAngle) return null;

  // Decompose displacement in landmark frame (normal n, tangent t)
  const nx = Math.cos(lm.primaryNormalRad);
  const ny = Math.sin(lm.primaryNormalRad);
  const tx = -ny;
  const ty = nx;
  const perpDist = Math.abs(dx * nx + dy * ny);
  const alongDist = dx * tx + dy * ty;

  let longitudinalScore = 1;
  if (obs.kind === 'wall') {
    if (perpDist > latBound) return null;
    const obsHalf = 0.5 * Math.max(0, obs.primaryLengthM);
    const lmHalf = 0.5 * Math.max(0, lm.primaryLengthM);
    if (euclidDist > maxRadius + obsHalf + lmHalf) return null;

    const obsMin = alongDist - obsHalf;
    const obsMax = alongDist + obsHalf;
    const overlapM = Math.max(0, Math.min(obsMax, lmHalf) - Math.max(obsMin, -lmHalf));
    const gapM = Math.max(0, obsMin - lmHalf, -lmHalf - obsMax);

    // Strictly cap extension beyond finite endpoints so infinite line extensions never match
    const maxExt = Math.min(longBound, p.maxLongitudinalExtensionM);
    if (gapM > maxExt) return null;
    if (lm.primaryLengthM >= 0.20 && obs.primaryLengthM >= 0.20 && overlapM < p.minLongitudinalOverlapM && gapM > 0.10) {
      return null;
    }

    const minSpan = Math.max(0.05, Math.min(lm.primaryLengthM, obs.primaryLengthM));
    const overlapRatio = clamp01(overlapM / minSpan);
    const gapPenalty = Math.exp(-((gapM / Math.max(0.06, maxExt)) ** 2));
    longitudinalScore = gapPenalty * (0.65 + 0.35 * overlapRatio);
  } else {
    // Corners, openings, home: bounded in both lateral and longitudinal directions
    if (euclidDist > maxRadius || perpDist > latBound || Math.abs(alongDist) > longBound) {
      return null;
    }
    longitudinalScore = Math.exp(-((euclidDist / Math.max(0.08, maxRadius)) ** 2));
  }

  // Contextual signature similarity (adjacent wall distance, nearby opening offset, length consistency)
  let contextPenaltySum = 0;
  let contextTerms = 0;
  if (obs.adjacentWallDistM !== undefined && lm.adjacentWallDistM !== undefined) {
    const adjDiff = Math.abs(obs.adjacentWallDistM - lm.adjacentWallDistM);
    contextPenaltySum += (adjDiff / Math.max(0.25, latBound + 0.15)) ** 2;
    contextTerms++;
  }
  if (obs.nearbyOpeningOffset !== undefined && lm.nearbyOpeningOffset !== undefined) {
    const openDiff = Math.hypot(
      obs.nearbyOpeningOffset.x - lm.nearbyOpeningOffset.x,
      obs.nearbyOpeningOffset.y - lm.nearbyOpeningOffset.y,
    );
    contextPenaltySum += (openDiff / Math.max(0.30, maxRadius * 0.6)) ** 2;
    contextTerms++;
  }
  const contextScore = contextTerms > 0 ? Math.exp(-contextPenaltySum / contextTerms) : 1;

  const perpScore = Math.exp(-((perpDist / Math.max(0.08, latBound)) ** 2));
  const angleScore = Math.exp(-((Math.max(tangentDiff, freeSideDiff * 0.6) / Math.max(0.10, maxAngle)) ** 2));
  const score = clamp01(0.32 * perpScore + 0.24 * angleScore + 0.24 * longitudinalScore + 0.20 * contextScore);

  return {
    landmark: lm,
    score,
    perpDist: obs.kind === 'wall' ? perpDist : euclidDist,
    angleDiff: Math.max(tangentDiff, normalDiff),
    swappedCornerNormals,
  };
}

// --- Confidence calibration & anisotropic uncertainty (Section 6.2) ---

const DEFAULT_BAND_EDGES: readonly number[] = [0, 0.2, 0.4, 0.6, 0.8, 1.0];

/** Creates an uncalibrated confidence state with separate lateral & longitudinal uncertainty. */
export function createConfidenceCalibrationState(
  targetRadiusM: number = LOOP_CLOSURE_PARAMS.defaultCalibrationRadiusM,
  corridorAxisRad = 0,
): ConfidenceCalibrationState {
  const bands: ReliabilityBand[] = [];
  for (let i = 0; i < DEFAULT_BAND_EDGES.length - 1; i++) {
    bands.push({
      minIndex: DEFAULT_BAND_EDGES[i]!,
      maxIndex: DEFAULT_BAND_EDGES[i + 1]!,
      samples: 0,
      withinRadiusCount: 0,
      calibratedProbability: null,
    });
  }
  return {
    rawConfidenceIndex: 1,
    calibratedProbability: null,
    isCalibrated: false,
    targetRadiusM,
    lateralUncertaintyM: 0.03,
    longitudinalUncertaintyM: 0.03,
    headingUncertaintyRad: 0.02,
    corridorAxisRad: wrapAxisModPi(corridorAxisRad),
    bands,
  };
}

export type UncertaintyUpdateInput = Readonly<{
  /** Distance traveled since previous update (m). */
  distanceM?: number;
  /** Absolute angle turned since previous update (rad). */
  turnRad?: number;
  /** Direction of travel (rad), used to project motion noise onto corridor lateral/longitudinal axes. */
  motionHeadingRad?: number;
  /** Whether the WallLineCorrector is currently active (reduces drift growth rate). */
  correctorActive?: boolean;
  /** Single-wall verified contact normal (rad): tightens ONLY the normal axis, not along the wall! */
  verifiedWallNormalRad?: number;
  /** Multi-normal / corner verified contact: tightens both lateral and longitudinal uncertainty. */
  verifiedCorner?: boolean;
  /** Quality in [0, 1] of any verified contact update. */
  verificationQuality?: number;
  /** Optional raw confidence index override in [0, 1]. */
  rawConfidenceIndex?: number;
}>;

/**
 * Pure update of anisotropic corridor uncertainty (lateral vs longitudinal) and calibrated lookup.
 * A single straight wall reduces uncertainty along its normal while leaving uncertainty along the
 * wall tangent intact (Section 6.2).
 */
export function updateConfidenceCalibration(
  state: ConfidenceCalibrationState,
  input: UncertaintyUpdateInput,
  paramsOverrides?: Partial<LoopClosureParams>,
): ConfidenceCalibrationState {
  const p = resolveParams(paramsOverrides);
  let lat = state.lateralUncertaintyM;
  let lon = state.longitudinalUncertaintyM;
  let head = state.headingUncertaintyRad;
  let axis = state.corridorAxisRad;

  const dist = Math.max(0, Number.isFinite(input.distanceM) ? (input.distanceM ?? 0) : 0);
  const turn = Math.max(0, Number.isFinite(input.turnRad) ? (input.turnRad ?? 0) : 0);
  const driftScale = input.correctorActive ? 0.35 : 1.0;

  if (dist > 0 || turn > 0) {
    head = Math.min(Math.PI / 2, head + turn * 0.012 * driftScale + dist * 0.008 * driftScale);
    const motionHeading = input.motionHeadingRad ?? axis;
    const rel = motionHeading - axis;
    const alongFrac = Math.abs(Math.cos(rel));
    const acrossFrac = Math.abs(Math.sin(rel));
    const odoNoise = dist * 0.04 * driftScale + dist * Math.sin(Math.min(head, Math.PI / 4)) * 0.5;
    lon = Math.min(2.5, Math.hypot(lon, odoNoise * (0.4 + 0.6 * alongFrac)));
    lat = Math.min(2.5, Math.hypot(lat, odoNoise * (0.4 + 0.6 * acrossFrac)));
  }

  const quality = clamp01(input.verificationQuality ?? 0.75);
  if (input.verifiedCorner) {
    const shrink = 1 - 0.55 * quality;
    lat = Math.max(0.03, lat * shrink);
    lon = Math.max(0.03, lon * shrink);
    head = Math.max(0.02, head * (1 - 0.40 * quality));
  } else if (input.verifiedWallNormalRad !== undefined && Number.isFinite(input.verifiedWallNormalRad)) {
    // Wall tangent defines the corridor axis; contact reduces ONLY perpendicular uncertainty
    const wallTangent = wrapAxisModPi(input.verifiedWallNormalRad + Math.PI / 2);
    const normalAngleToAxis = angleDiffModPi(input.verifiedWallNormalRad, axis);
    // Align corridor axis smoothly when contacting a corridor wall
    axis = wallTangent;
    const perpProjection = Math.sin(normalAngleToAxis);
    const shrink = 1 - 0.50 * quality * Math.max(0.6, perpProjection);
    lat = Math.max(0.03, lat * shrink);
    // Longitudinal uncertainty along the wall is intentionally NOT reduced by a single wall contact
  }

  const radialSigma = Math.hypot(lat, lon);
  const rawIdx = input.rawConfidenceIndex !== undefined
    ? clamp01(input.rawConfidenceIndex)
    : clamp01(Math.exp(-((radialSigma / Math.max(0.08, state.targetRadiusM * 1.5)) ** 2)));

  const activeBand = findReliabilityBand(state.bands, rawIdx);
  const calibrated = activeBand && activeBand.samples >= p.minCalibrationSamples
    ? activeBand.calibratedProbability
    : null;

  return {
    ...state,
    rawConfidenceIndex: rawIdx,
    calibratedProbability: calibrated,
    isCalibrated: calibrated !== null,
    lateralUncertaintyM: lat,
    longitudinalUncertaintyM: lon,
    headingUncertaintyRad: head,
    corridorAxisRad: axis,
  };
}

/** Records one empirical ground-truth sample to calibrate reliability bands (offline/sim). */
export function recordCalibrationSample(
  state: ConfidenceCalibrationState,
  rawConfidenceIndex: number,
  truePositionErrorM: number,
  paramsOverrides?: Partial<LoopClosureParams>,
): ConfidenceCalibrationState {
  const p = resolveParams(paramsOverrides);
  const idx = clamp01(rawConfidenceIndex);
  const within = Number.isFinite(truePositionErrorM) && truePositionErrorM <= state.targetRadiusM;

  const bands = state.bands.map((band, i) => {
    const isLast = i === state.bands.length - 1;
    const matches = idx >= band.minIndex && (isLast ? idx <= band.maxIndex : idx < band.maxIndex);
    if (!matches) return band;
    const samples = band.samples + 1;
    const withinRadiusCount = band.withinRadiusCount + (within ? 1 : 0);
    return {
      ...band,
      samples,
      withinRadiusCount,
      calibratedProbability: samples >= p.minCalibrationSamples ? withinRadiusCount / samples : null,
    };
  });

  const activeBand = findReliabilityBand(bands, state.rawConfidenceIndex);
  const calibrated = activeBand && activeBand.samples >= p.minCalibrationSamples
    ? activeBand.calibratedProbability
    : null;

  return {
    ...state,
    bands,
    calibratedProbability: calibrated,
    isCalibrated: calibrated !== null,
  };
}

/** Derives a conservative DriftWindow from anisotropic uncertainty (default 2.5 sigma). */
export function driftWindowFromCalibration(
  state: ConfidenceCalibrationState,
  sigmaMultiplier = 2.5,
): DriftWindow {
  const k = Math.max(1, Number.isFinite(sigmaMultiplier) ? sigmaMultiplier : 2.5);
  const lateralM = Math.max(0.10, state.lateralUncertaintyM * k);
  const longitudinalM = Math.max(0.10, state.longitudinalUncertaintyM * k);
  const headingRad = Math.min(Math.PI / 3, Math.max(0.08, state.headingUncertaintyRad * k));
  return {
    lateralM,
    longitudinalM,
    headingRad,
    maxRadiusM: Math.hypot(lateralM, longitudinalM),
  };
}

// --- Active localization utility scoring (Section 6.5) ---

/**
 * Computes the normalized active localization utility for a candidate landmark:
 * `utility = pReach * pCorrectAssoc * expectedErrorReduction - approachCost - repeatContactRisk - homeDetourCost`
 *
 * All components are normalized into [0, 1] before combining. When `calibration` is provided,
 * expected error reduction is weighted by how well the landmark's normal(s) observe the
 * currently uncertain axis (lateral vs longitudinal).
 */
export function scoreActiveLocalizationCandidate(
  input: ActiveLocalizationCandidateInput,
  calibration?: ConfidenceCalibrationState,
  paramsOverrides?: Partial<LoopClosureParams>,
): ActiveLocalizationScore {
  const p = resolveParams(paramsOverrides);
  const pReach = clamp01(input.pReach);
  const pCorrectAssoc = clamp01(input.pCorrectAssoc);

  let observabilityWeight = 1.0;
  if (calibration) {
    const totalUnc = calibration.lateralUncertaintyM + calibration.longitudinalUncertaintyM;
    if (totalUnc > 1e-6) {
      if (input.kind === 'corner' || input.secondaryNormalRad !== undefined) {
        // Two independent normals constrain both lateral and longitudinal axes
        observabilityWeight = 1.0;
      } else if (input.normalRad !== undefined && Number.isFinite(input.normalRad)) {
        // Project wall normal onto corridor longitudinal axis vs lateral axis
        const rel = input.normalRad - calibration.corridorAxisRad;
        const alongShare = Math.abs(Math.cos(rel));
        const lateralShare = Math.abs(Math.sin(rel));
        const observableUnc =
          alongShare * calibration.longitudinalUncertaintyM +
          lateralShare * calibration.lateralUncertaintyM;
        observabilityWeight = clamp01(observableUnc / totalUnc);
      }
    }
  }

  const disambiguationBoost = input.hypothesisDisambiguation !== undefined
    ? 1 + 0.25 * clamp01(input.hypothesisDisambiguation)
    : 1;
  const rawReduction = Math.max(0, Number.isFinite(input.expectedErrorReductionM) ? input.expectedErrorReductionM : 0);
  const expectedErrorReduction = clamp01((rawReduction / p.normErrorReductionM) * observabilityWeight * disambiguationBoost);

  const approachCost = clamp01(Math.max(0, input.approachTimeS) / p.normApproachTimeS);
  const repeatContactRisk = clamp01(Math.max(0, input.repeatContacts) / p.normRepeatContacts);
  const homeDetourCost = clamp01(Math.max(0, input.homeDetourS) / p.normHomeDetourS);

  const utility =
    pReach * pCorrectAssoc * expectedErrorReduction -
    approachCost -
    repeatContactRisk -
    homeDetourCost;

  return {
    landmarkId: input.landmarkId,
    pReach,
    pCorrectAssoc,
    expectedErrorReduction,
    approachCost,
    repeatContactRisk,
    homeDetourCost,
    utility,
  };
}

// --- Arrival honesty helper & confusion matrix (Section 6.6) ---

/**
 * Strictly classifies home arrival into `evidence` | `estimated` | `none` | `failed`.
 *
 * Guarantees:
 * - Failed return behavior is always `failed` (arrivalConfidence: `none`).
 * - Never promotes `none` to `estimated` or `evidence` without physical/odometric criteria.
 * - Preserves internal home zone radius (0.18 m) and offline evaluation radius (0.15 m) separately.
 */
export function classifyArrivalHonesty(input: ArrivalHonestyInput): ArrivalHonestyResult {
  const homeZoneRadiusM = input.homeZoneRadiusM ?? PHASE10_PARAMS.homeZoneRadiusM;
  const offlineEvalRadiusM = input.offlineEvalRadiusM ?? LOOP_CLOSURE_PARAMS.offlineArrivalRadiusM;
  const distFinite = Number.isFinite(input.estimatedDistanceM) && input.estimatedDistanceM >= 0;
  const withinHomeZone = distFinite && input.estimatedDistanceM <= homeZoneRadiusM;
  const withinOfflineRadius = distFinite && input.estimatedDistanceM <= offlineEvalRadiusM;

  if (!input.behaviorSucceeded) {
    return {
      category: 'failed',
      arrivalConfidence: 'none',
      withinHomeZone,
      withinOfflineRadius,
      reason: 'return_behavior_failed',
    };
  }

  if (input.lost === true || input.odometryValid === false || !distFinite) {
    return {
      category: 'none',
      arrivalConfidence: 'none',
      withinHomeZone: false,
      withinOfflineRadius: false,
      reason: 'localization_lost_or_invalid',
    };
  }

  const hasPhysicalEvidence = Boolean(
    input.dockedByWalls || input.independentPhysicalEvidence || input.strongSlamEvidence,
  );

  // Outside internal home zone: NEVER promote to 'estimated' or 'evidence' even if behavior succeeded
  if (!withinHomeZone) {
    return {
      category: 'none',
      arrivalConfidence: 'none',
      withinHomeZone: false,
      withinOfflineRadius,
      reason: 'outside_home_zone',
    };
  }

  // If caller explicitly passed priorConfidence === 'none' without any corroborating physical
  // or explicit odometry confirmation flag, do NOT auto-promote 'none'
  if (input.priorConfidence === 'none' && !hasPhysicalEvidence && input.odometryValid !== true) {
    return {
      category: 'none',
      arrivalConfidence: 'none',
      withinHomeZone,
      withinOfflineRadius,
      reason: 'prior_none_not_promoted',
    };
  }

  if (hasPhysicalEvidence) {
    return {
      category: 'evidence',
      arrivalConfidence: 'evidence',
      withinHomeZone,
      withinOfflineRadius,
      reason: input.dockedByWalls
        ? 'home_wall_docking'
        : input.independentPhysicalEvidence
          ? 'independent_physical_evidence'
          : 'strong_slam_evidence',
    };
  }

  return {
    category: 'estimated',
    arrivalConfidence: 'estimated',
    withinHomeZone,
    withinOfflineRadius,
    reason: 'odometry_within_home_zone',
  };
}

/** Builds a Section 6.6 arrival confusion matrix (rows: evidence/estimated/none/failed, p95 per row). */
export function buildArrivalConfusionMatrix(
  samples: readonly Readonly<{ category: ArrivalHonestyCategory; trueErrorM: number }>[],
  trueRadiusM: number = LOOP_CLOSURE_PARAMS.offlineArrivalRadiusM,
): ArrivalConfusionMatrix {
  const buckets: Record<ArrivalHonestyCategory, number[]> = {
    evidence: [],
    estimated: [],
    none: [],
    failed: [],
  };
  for (const s of samples) {
    if (Number.isFinite(s.trueErrorM)) buckets[s.category].push(s.trueErrorM);
  }
  const summarize = (errors: number[]): ArrivalConfusionRow => {
    if (errors.length === 0) return { withinRadius: 0, outsideRadius: 0, p95ErrorM: null };
    const sorted = [...errors].sort((a, b) => a - b);
    let withinRadius = 0;
    for (const e of sorted) if (e <= trueRadiusM) withinRadius++;
    const p95Idx = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
    return {
      withinRadius,
      outsideRadius: sorted.length - withinRadius,
      p95ErrorM: sorted[p95Idx]!,
    };
  };
  return {
    evidence: summarize(buckets.evidence),
    estimated: summarize(buckets.estimated),
    none: summarize(buckets.none),
    failed: summarize(buckets.failed),
  };
}

// --- Two-stage LoopClosureEngine (Section 6.4) ---

type MutableKeyframe = {
  readonly index: number;
  pose: Pose;
  readonly tMs: number;
  readonly cumulativeTravelM: number;
  readonly trigger: KeyframeTrigger;
  epoch: number;
  readonly zoneId?: number;
  readonly landmarks: LandmarkSignature[];
};

export type LoopClosureEngineOptions = Readonly<{
  mode?: LoopClosureMode;
  params?: Partial<LoopClosureParams>;
}>;

export type ProposeClosureInput = Readonly<{
  /** Source (current) keyframe index; defaults to the latest keyframe. */
  fromPoseIndex?: number;
  /** Optional target (historically distant) keyframe index; when omitted, searches all eligible keyframes. */
  toPoseIndex?: number;
  /** Optional explicit fitting observations (defaults to `fromPoseIndex` keyframe landmarks). */
  observations?: readonly LandmarkSignature[];
  /** Optional explicit held-out observations that MUST NOT participate in fitting. */
  heldOutObservations?: readonly LandmarkSignature[];
  /** Drift-derived search window bounding candidate associations and correction magnitude. */
  driftWindow: DriftWindow;
}>;

type FittingPair = Readonly<{
  obs: LandmarkSignature;
  ref: LandmarkSignature;
  score: number;
  swappedCornerNormals: boolean;
}>;

/**
 * Bounded, pure, deterministic loop closure engine with two explicit modes:
 * - `diagnostic` (default, read-only): computes and validates rigid 2D proposals against held-out
 *   evidence without mutating poses or incrementing `frameEpoch`.
 * - `boundedCorrection`: same validation; the caller caps an accepted proposal with
 *   `boundedPoseCorrection`, applies the translation through localization, and reports it with
 *   `applyCorrection`, which increments `frameEpoch` so downstream caches/routes invalidate cleanly.
 */
export class LoopClosureEngine {
  readonly params: LoopClosureParams;
  private modeValue: LoopClosureMode;
  private frameEpochValue = 0;
  private nextKeyframeIndex = 0;
  private readonly keyframeList: MutableKeyframe[] = [];
  private readonly proposalHistory: LoopClosureProposal[] = [];
  private appliedCorrectionsValue = 0;

  constructor(options?: LoopClosureEngineOptions) {
    this.modeValue = options?.mode ?? 'diagnostic';
    this.params = resolveParams(options?.params);
  }

  get mode(): LoopClosureMode {
    return this.modeValue;
  }

  setMode(mode: LoopClosureMode): void {
    this.modeValue = mode;
  }

  /** Monotonic coordinate-frame epoch; increments ONLY when a correction is accepted & applied. */
  get frameEpoch(): number {
    return this.frameEpochValue;
  }

  get keyframes(): readonly PoseKeyframe[] {
    return this.keyframeList;
  }

  get proposals(): readonly LoopClosureProposal[] {
    return this.proposalHistory;
  }

  get appliedCorrections(): number {
    return this.appliedCorrectionsValue;
  }

  reset(): void {
    this.frameEpochValue = 0;
    this.nextKeyframeIndex = 0;
    this.keyframeList.length = 0;
    this.proposalHistory.length = 0;
    this.appliedCorrectionsValue = 0;
  }

  /**
   * Adds a bounded pose keyframe on origin, travel interval, portal crossing, or verified corner.
   * Origin keyframe (index 0) is permanently anchored and never evicted.
   */
  addKeyframe(input: {
    pose: Readonly<Pose>;
    tMs: number;
    cumulativeTravelM: number;
    trigger?: KeyframeTrigger;
    zoneId?: number;
    landmarks?: readonly LandmarkSignature[];
  }): PoseKeyframe | null {
    const isOrigin = this.keyframeList.length === 0;
    const trigger: KeyframeTrigger = isOrigin ? 'origin' : (input.trigger ?? 'travel');

    if (!isOrigin && trigger === 'travel') {
      const last = this.keyframeList[this.keyframeList.length - 1]!;
      const travelSinceLast = input.cumulativeTravelM - last.cumulativeTravelM;
      if (travelSinceLast < this.params.keyframeSpacingM) return null;
    }

    if (this.keyframeList.length >= this.params.maxKeyframes) {
      // Keep origin (index 0) and drop the oldest non-origin travel keyframe (or index 1)
      let dropIdx = 1;
      for (let i = 1; i < this.keyframeList.length - 1; i++) {
        if (this.keyframeList[i]!.trigger === 'travel') {
          dropIdx = i;
          break;
        }
      }
      this.keyframeList.splice(dropIdx, 1);
    }

    const kf: MutableKeyframe = {
      index: this.nextKeyframeIndex++,
      pose: { x: input.pose.x, y: input.pose.y, theta: wrapRad(input.pose.theta) },
      tMs: input.tMs,
      cumulativeTravelM: input.cumulativeTravelM,
      trigger,
      epoch: this.frameEpochValue,
      zoneId: input.zoneId,
      landmarks: [],
    };
    this.keyframeList.push(kf);

    if (input.landmarks) {
      for (const lm of input.landmarks) {
        this.recordLandmarkObservation(kf.index, lm);
      }
    }
    return kf;
  }

  /**
   * Records a landmark observation on a keyframe. Repeated bounces on the same spot without
   * displacement, maneuver, or intervening travel do NOT increment `independentCount`.
   */
  recordLandmarkObservation(
    keyframeIndex: number,
    obs: LandmarkSignature,
    traveledSinceLastObsM?: number,
  ): { landmark: LandmarkSignature; independentIncremented: boolean } | null {
    const kf = this.keyframeList.find(k => k.index === keyframeIndex);
    if (!kf || !isFiniteSignature(obs)) return null;

    // Check if an existing landmark on this keyframe represents the same physical feature
    const tightWindow: DriftWindow = {
      lateralM: 0.16,
      longitudinalM: 0.25,
      headingRad: 20 * Math.PI / 180,
      maxRadiusM: 0.28,
    };
    const existingIdx = kf.landmarks.findIndex(existing => {
      if (existing.id === obs.id) return true;
      return evaluateLandmarkPair(obs, existing, tightWindow, this.params) !== null;
    });

    if (existingIdx >= 0) {
      const existing = kf.landmarks[existingIdx]!;
      const independent = isIndependentEvidence(existing, obs, this.params, traveledSinceLastObsM);
      if (!independent) {
        // Repeated bounce: keep independentCount unchanged
        return { landmark: existing, independentIncremented: false };
      }
      const updated: LandmarkSignature = {
        ...existing,
        observedAtMs: Math.max(existing.observedAtMs, obs.observedAtMs),
        independentCount: existing.independentCount + 1,
        observerPose: obs.observerPose ?? existing.observerPose,
        cumulativeTravelM: obs.cumulativeTravelM ?? existing.cumulativeTravelM,
      };
      kf.landmarks[existingIdx] = updated;
      return { landmark: updated, independentIncremented: true };
    }

    const stored: LandmarkSignature = {
      ...obs,
      epoch: obs.epoch ?? this.frameEpochValue,
      keyframeIndex: kf.index,
      independentCount: Math.max(1, Math.floor(obs.independentCount)),
    };
    if (kf.landmarks.length >= this.params.maxLandmarksPerKeyframe) {
      kf.landmarks.shift();
    }
    kf.landmarks.push(stored);
    return { landmark: stored, independentIncremented: true };
  }

  /**
   * Evaluates a rigid 2D loop closure proposal against temporally distant keyframes using
   * well-conditioned independent correspondences and held-out landmark validation.
   */
  private sawAmbiguity = false;

  proposeClosure(input: ProposeClosureInput): LoopClosureProposal {
    this.sawAmbiguity = false;
    const diagnosticOnly = this.modeValue === 'diagnostic';
    if (this.keyframeList.length === 0) {
      return this.recordProposal(this.rejectedProposal(0, 0, diagnosticOnly, 'no_keyframes'));
    }

    const fromKf = input.fromPoseIndex !== undefined
      ? this.keyframeList.find(k => k.index === input.fromPoseIndex)
      : this.keyframeList[this.keyframeList.length - 1];

    if (!fromKf) {
      return this.recordProposal(this.rejectedProposal(input.fromPoseIndex ?? -1, input.toPoseIndex ?? -1, diagnosticOnly, 'unknown_source_keyframe'));
    }

    if (fromKf.index === 0) {
      return this.recordProposal(this.rejectedProposal(0, input.toPoseIndex ?? 0, diagnosticOnly, 'would_shift_home_origin'));
    }

    const eligibleTargets = this.keyframeList.filter(k =>
      fromKf.index - k.index >= this.params.minKeyframeSeparation &&
      fromKf.cumulativeTravelM - k.cumulativeTravelM >= this.params.minLoopTravelM,
    );

    if (eligibleTargets.length === 0) {
      return this.recordProposal(this.rejectedProposal(fromKf.index, input.toPoseIndex ?? -1, diagnosticOnly, 'no_distant_keyframe'));
    }

    if (input.toPoseIndex !== undefined) {
      const target = eligibleTargets.find(k => k.index === input.toPoseIndex);
      if (!target) {
        return this.recordProposal(this.rejectedProposal(fromKf.index, input.toPoseIndex, diagnosticOnly, 'target_not_distant_enough'));
      }
      const proposal = this.evaluateTargetKeyframe(fromKf, target, input, diagnosticOnly);
      return this.finalizeProposal(fromKf, proposal);
    }

    // Search all eligible distant keyframes and apply keyframe-level ambiguity check (symmetric rooms!)
    const candidates: { target: MutableKeyframe; proposal: LoopClosureProposal; quality: number }[] = [];
    let bestRejected: LoopClosureProposal | undefined;

    for (const target of eligibleTargets) {
      const evalRes = this.evaluateTargetKeyframeWithQuality(fromKf, target, input, diagnosticOnly);
      if (evalRes.proposal.accepted) {
        candidates.push({ target, proposal: evalRes.proposal, quality: evalRes.quality });
      } else if (!bestRejected) {
        bestRejected = evalRes.proposal;
      }
    }

    if (candidates.length === 0) {
      return this.recordProposal(
        bestRejected ?? this.rejectedProposal(fromKf.index, eligibleTargets[0]!.index, diagnosticOnly, 'no_valid_closure'),
      );
    }

    candidates.sort((a, b) => b.quality - a.quality || a.proposal.heldOutResidualAfterM - b.proposal.heldOutResidualAfterM);
    const best = candidates[0]!;
    const second = candidates[1];

    // Keyframe-level ambiguity guard: if two distinct keyframes explain the revisit nearly equally well, reject!
    if (
      second !== undefined &&
      best.quality > 0 &&
      (second.quality / best.quality >= this.params.ratioTestMaxSecondOverBest ||
        best.quality - second.quality < this.params.ratioTestMinMargin)
    ) {
      return this.recordProposal({
        ...best.proposal,
        accepted: false,
        rejectedReason: 'ambiguous_keyframe_match',
      });
    }

    return this.finalizeProposal(fromKf, best.proposal);
  }

  // --- Internal solver & validation ---

  private evaluateTargetKeyframe(
    fromKf: MutableKeyframe,
    toKf: MutableKeyframe,
    input: ProposeClosureInput,
    diagnosticOnly: boolean,
  ): LoopClosureProposal {
    return this.evaluateTargetKeyframeWithQuality(fromKf, toKf, input, diagnosticOnly).proposal;
  }

  private evaluateTargetKeyframeWithQuality(
    fromKf: MutableKeyframe,
    toKf: MutableKeyframe,
    input: ProposeClosureInput,
    diagnosticOnly: boolean,
  ): { proposal: LoopClosureProposal; quality: number } {
    const rawObs = input.observations ?? fromKf.landmarks;
    const explicitHeldOut = input.heldOutObservations;

    // Collect spatially distinct earlier landmarks across all distant keyframes to catch
    // cross-room ambiguity (e.g. identical rooms inside a wide drift window) without flagging
    // co-located observations of the exact same physical wall from adjacent keyframes.
    const globalRefPool: LandmarkSignature[] = [];
    for (const kf of this.keyframeList) {
      if (kf.index >= fromKf.index) continue;
      for (const lm of kf.landmarks) {
        const colocatedIdx = globalRefPool.findIndex(existing =>
          existing.kind === lm.kind &&
          Math.hypot(existing.center.x - lm.center.x, existing.center.y - lm.center.y) <= 0.30 &&
          Math.abs(wrapRad(existing.primaryNormalRad - lm.primaryNormalRad)) <= 20 * Math.PI / 180 &&
          Math.abs(wrapRad(existing.freeSideNormalRad - lm.freeSideNormalRad)) <= 45 * Math.PI / 180,
        );
        if (colocatedIdx < 0) {
          globalRefPool.push(lm);
        } else if (lm.independentCount > globalRefPool[colocatedIdx]!.independentCount) {
          globalRefPool[colocatedIdx] = lm;
        }
      }
    }

    // Deduplicate observations so repeated bounces never act as >=2 independent correspondences
    const independentObs = this.filterDistinctObservations(rawObs);
    if (independentObs.length < 2) {
      return {
        proposal: this.rejectedProposal(fromKf.index, toKf.index, diagnosticOnly, 'insufficient_independent_correspondences'),
        quality: 0,
      };
    }

    // Associate each observation against `toKf.landmarks` AND check ambiguity against the wider reference pool
    const matchedPairs: FittingPair[] = [];
    let sawAmbiguous = false;

    for (const obs of independentObs) {
      if (obs.independentCount < 1) continue;
      // Check map-wide ambiguity first: if two symmetric landmarks exist in the drift window, ratio test catches it
      const globalMatch = matchLandmarkObservation(obs, globalRefPool, input.driftWindow, { params: this.params });
      if (globalMatch.ambiguous) {
        this.sawAmbiguity = true;
        sawAmbiguous = true;
        continue;
      }

      const localMatch = matchLandmarkObservation(obs, toKf.landmarks, input.driftWindow, { params: this.params });
      if (localMatch.ambiguous) {
        this.sawAmbiguity = true;
        sawAmbiguous = true;
        continue;
      }
      if (localMatch.matchedId === null) continue;

      const ref = toKf.landmarks.find(lm => lm.id === localMatch.matchedId);
      if (!ref) continue;
      if (matchedPairs.some(pair => pair.ref.id === ref.id)) continue;

      const ev = evaluateLandmarkPair(obs, ref, input.driftWindow, this.params);
      if (!ev) continue;
      matchedPairs.push({
        obs,
        ref,
        score: localMatch.bestScore,
        swappedCornerNormals: ev.swappedCornerNormals,
      });
    }

    if (sawAmbiguous && matchedPairs.length < 2) {
      return {
        proposal: this.rejectedProposal(fromKf.index, toKf.index, diagnosticOnly, 'ambiguous_association'),
        quality: 0,
      };
    }

    // Separate fitting correspondences from held-out validation observations (strictly disjoint)
    let fittingPairs: FittingPair[];
    let heldOutObs: readonly LandmarkSignature[];

    if (explicitHeldOut !== undefined) {
      fittingPairs = matchedPairs;
      heldOutObs = explicitHeldOut;
    } else {
      // Automatically reserve at least one landmark for held-out validation (prefer walls for fitting,
      // holding out a corner or extra landmark so it never participates in fitting)
      if (matchedPairs.length < 3) {
        return {
          proposal: this.rejectedProposal(fromKf.index, toKf.index, diagnosticOnly, 'insufficient_held_out_evidence'),
          quality: 0,
        };
      }
      const wallPairs = matchedPairs.filter(pair => pair.obs.kind === 'wall');
      const otherPairs = matchedPairs.filter(pair => pair.obs.kind !== 'wall');
      if (wallPairs.length >= 2 && otherPairs.length >= 1) {
        fittingPairs = wallPairs;
        heldOutObs = otherPairs.map(pair => pair.obs);
      } else {
        fittingPairs = matchedPairs.slice(0, matchedPairs.length - 1);
        heldOutObs = [matchedPairs[matchedPairs.length - 1]!.obs];
      }
    }

    if (fittingPairs.length < 2) {
      return {
        proposal: this.rejectedProposal(fromKf.index, toKf.index, diagnosticOnly, 'insufficient_independent_correspondences'),
        quality: 0,
      };
    }

    if (heldOutObs.length === 0) {
      return {
        proposal: this.rejectedProposal(fromKf.index, toKf.index, diagnosticOnly, 'insufficient_held_out_evidence'),
        quality: 0,
      };
    }

    // Solve bounded rigid 2D transform (dx, dy, dTheta) rotated around fromKf.pose
    const solved = this.solveRigid2D(fromKf.pose, fittingPairs);
    if (!solved.ok) {
      return {
        proposal: this.rejectedProposal(fromKf.index, toKf.index, diagnosticOnly, solved.reason),
        quality: 0,
      };
    }

    const { dx, dy, dTheta } = solved;

    // Physical plausibility bounds check
    const maxTrans = Math.min(
      this.params.maxTranslationCorrectionM,
      input.driftWindow.maxRadiusM ?? Math.hypot(input.driftWindow.lateralM, input.driftWindow.longitudinalM),
    );
    const maxRot = Math.min(this.params.maxRotationCorrectionRad, input.driftWindow.headingRad);

    if (Math.hypot(dx, dy) > maxTrans) {
      return {
        proposal: {
          accepted: false,
          diagnosticOnly,
          fromPoseIndex: fromKf.index,
          toPoseIndex: toKf.index,
          dx,
          dy,
          dTheta,
          heldOutResidualBeforeM: Infinity,
          heldOutResidualAfterM: Infinity,
          rejectedReason: 'translation_out_of_bounds',
        },
        quality: 0,
      };
    }

    if (Math.abs(dTheta) > maxRot) {
      return {
        proposal: {
          accepted: false,
          diagnosticOnly,
          fromPoseIndex: fromKf.index,
          toPoseIndex: toKf.index,
          dx,
          dy,
          dTheta,
          heldOutResidualBeforeM: Infinity,
          heldOutResidualAfterM: Infinity,
          rejectedReason: 'rotation_out_of_bounds',
        },
        quality: 0,
      };
    }

    // Confirmed home origin protection (origin (0, 0) must never be shifted)
    if (this.wouldShiftHomeOrigin(fromKf, [...rawObs, ...heldOutObs], dx, dy, dTheta)) {
      return {
        proposal: {
          accepted: false,
          diagnosticOnly,
          fromPoseIndex: fromKf.index,
          toPoseIndex: toKf.index,
          dx,
          dy,
          dTheta,
          heldOutResidualBeforeM: Infinity,
          heldOutResidualAfterM: Infinity,
          rejectedReason: 'would_shift_home_origin',
        },
        quality: 0,
      };
    }

    // Validate against held-out landmark evidence that did NOT participate in fitting
    const heldOut = this.evaluateHeldOut(fromKf.pose, heldOutObs, toKf.landmarks, globalRefPool, input.driftWindow, dx, dy, dTheta);
    if (!heldOut.valid) {
      return {
        proposal: {
          accepted: false,
          diagnosticOnly,
          fromPoseIndex: fromKf.index,
          toPoseIndex: toKf.index,
          dx,
          dy,
          dTheta,
          heldOutResidualBeforeM: heldOut.beforeM,
          heldOutResidualAfterM: heldOut.afterM,
          rejectedReason: heldOut.reason,
        },
        quality: 0,
      };
    }

    // Reject if any observation was ambiguous AND held-out didn't strongly disambiguate
    if (sawAmbiguous) {
      return {
        proposal: {
          accepted: false,
          diagnosticOnly,
          fromPoseIndex: fromKf.index,
          toPoseIndex: toKf.index,
          dx,
          dy,
          dTheta,
          heldOutResidualBeforeM: heldOut.beforeM,
          heldOutResidualAfterM: heldOut.afterM,
          rejectedReason: 'ambiguous_association',
        },
        quality: 0,
      };
    }

    const avgFitScore = fittingPairs.reduce((acc, pair) => acc + pair.score, 0) / fittingPairs.length;
    const heldOutScore = Math.exp(-((heldOut.afterM / Math.max(0.05, this.params.maxHeldOutResidualAfterM)) ** 2));
    const quality = clamp01(0.5 * avgFitScore + 0.5 * heldOutScore);

    return {
      proposal: {
        accepted: true,
        diagnosticOnly,
        fromPoseIndex: fromKf.index,
        toPoseIndex: toKf.index,
        dx,
        dy,
        dTheta,
        heldOutResidualBeforeM: heldOut.beforeM,
        heldOutResidualAfterM: heldOut.afterM,
      },
      quality,
    };
  }

  private solveRigid2D(
    pivot: Readonly<Pose>,
    pairs: readonly FittingPair[],
  ): { ok: true; dx: number; dy: number; dTheta: number } | { ok: false; reason: string } {
    // 1. Estimate dTheta via weighted circular mean of normal angle differences
    let sumSin = 0;
    let sumCos = 0;
    for (const pair of pairs) {
      const w = Math.max(0.1, pair.score) * Math.min(3, pair.obs.independentCount);
      if (pair.obs.secondaryNormalRad !== undefined && pair.ref.secondaryNormalRad !== undefined) {
        const d1 = pair.swappedCornerNormals
          ? wrapRad(pair.ref.secondaryNormalRad - pair.obs.primaryNormalRad)
          : wrapRad(pair.ref.primaryNormalRad - pair.obs.primaryNormalRad);
        const d2 = pair.swappedCornerNormals
          ? wrapRad(pair.ref.primaryNormalRad - pair.obs.secondaryNormalRad)
          : wrapRad(pair.ref.secondaryNormalRad - pair.obs.secondaryNormalRad);
        sumSin += w * (Math.sin(d1) + Math.sin(d2));
        sumCos += w * (Math.cos(d1) + Math.cos(d2));
      } else {
        const d = wrapRad(pair.ref.primaryNormalRad - pair.obs.primaryNormalRad);
        sumSin += w * Math.sin(d);
        sumCos += w * Math.cos(d);
      }
    }
    const dTheta = Math.atan2(sumSin, sumCos);

    // 2. Build 2x2 normal information matrix A = sum w_k n_k n_k^T and RHS c = sum w_k b_k n_k
    let a11 = 0;
    let a12 = 0;
    let a22 = 0;
    let c1 = 0;
    let c2 = 0;

    const addConstraint = (nx: number, ny: number, b: number, w: number): void => {
      a11 += w * nx * nx;
      a12 += w * nx * ny;
      a22 += w * ny * ny;
      c1 += w * b * nx;
      c2 += w * b * ny;
    };

    for (const pair of pairs) {
      const w = Math.max(0.1, pair.score);
      const rotated = transformPoint(pair.obs.center, pivot, 0, 0, dTheta);
      const rx = pair.ref.center.x - rotated.x;
      const ry = pair.ref.center.y - rotated.y;

      const nx1 = Math.cos(pair.ref.primaryNormalRad);
      const ny1 = Math.sin(pair.ref.primaryNormalRad);
      addConstraint(nx1, ny1, rx * nx1 + ry * ny1, w);

      if (pair.ref.kind === 'corner' || pair.ref.kind === 'opening' || pair.ref.kind === 'home') {
        if (pair.ref.secondaryNormalRad !== undefined) {
          const nx2 = Math.cos(pair.ref.secondaryNormalRad);
          const ny2 = Math.sin(pair.ref.secondaryNormalRad);
          addConstraint(nx2, ny2, rx * nx2 + ry * ny2, w);
        } else {
          // Point-like landmark constrains orthogonal tangent axis too
          addConstraint(-ny1, nx1, -rx * ny1 + ry * nx1, w);
        }
      }
    }

    // 3. Check conditioning of A (rejects parallel or near-parallel wall normals!)
    const tr = a11 + a22;
    const det = a11 * a22 - a12 * a12;
    if (tr <= 1e-9 || det <= 1e-9) {
      return { ok: false, reason: 'ill_conditioned_normals' };
    }
    const disc = Math.sqrt(Math.max(0, (a11 - a22) * (a11 - a22) + 4 * a12 * a12));
    const lambdaMax = 0.5 * (tr + disc);
    const lambdaMin = 0.5 * (tr - disc);
    if (lambdaMax <= 1e-9 || lambdaMin / lambdaMax < this.params.minConditionRatio) {
      return { ok: false, reason: 'ill_conditioned_normals' };
    }

    const dx = (a22 * c1 - a12 * c2) / det;
    const dy = (-a12 * c1 + a11 * c2) / det;
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dTheta)) {
      return { ok: false, reason: 'non_finite_solution' };
    }

    return { ok: true, dx, dy, dTheta };
  }

  private evaluateHeldOut(
    pivot: Readonly<Pose>,
    heldOutObs: readonly LandmarkSignature[],
    targetLandmarks: readonly LandmarkSignature[],
    globalRefPool: readonly LandmarkSignature[],
    driftWindow: DriftWindow,
    dx: number,
    dy: number,
    dTheta: number,
  ): { valid: boolean; beforeM: number; afterM: number; reason?: string } {
    if (heldOutObs.length === 0) {
      return { valid: false, beforeM: Infinity, afterM: Infinity, reason: 'insufficient_held_out_evidence' };
    }

    let sumBefore = 0;
    let sumAfter = 0;
    let compatibleAfterCount = 0;

    // Tight post-correction window to verify transformed held-out landmark genuinely aligns
    const postWindow: DriftWindow = {
      lateralM: Math.max(this.params.maxHeldOutResidualAfterM, 0.16),
      longitudinalM: Math.max(this.params.maxHeldOutResidualAfterM * 1.5, 0.25),
      headingRad: 25 * Math.PI / 180,
      maxRadiusM: Math.max(this.params.maxHeldOutResidualAfterM * 1.8, 0.28),
    };

    for (const h of heldOutObs) {
      // Prefer a compatible landmark in the target keyframe (genuine revisit); otherwise fall back
      // to the wider map reference pool (e.g., corridor landmarks that a false jump would break).
      const targetBeforeRef = findClosestCompatibleReference(h, targetLandmarks, driftWindow, this.params);
      const beforeRef = targetBeforeRef ?? findClosestCompatibleReference(h, globalRefPool, driftWindow, this.params);
      const beforeM = beforeRef ? landmarkResidualM(h, beforeRef) : this.params.unmatchedHeldOutPenaltyM;
      sumBefore += beforeM;

      // Apply candidate rigid correction to the held-out observation and verify alignment
      const transformed = transformSignature(h, pivot, dx, dy, dTheta);
      const expectedRef = targetBeforeRef ?? beforeRef;

      const afterRef = expectedRef && evaluateLandmarkPair(transformed, expectedRef, postWindow, this.params) !== null
        ? expectedRef
        : findClosestCompatibleReference(transformed, targetLandmarks, postWindow, this.params);

      if (afterRef) {
        const afterM = landmarkResidualM(transformed, afterRef);
        sumAfter += afterM;
        compatibleAfterCount++;
      } else {
        sumAfter += Math.max(beforeM + 0.25, this.params.unmatchedHeldOutPenaltyM);
      }
    }

    const beforeM = sumBefore / heldOutObs.length;
    const afterM = sumAfter / heldOutObs.length;

    if (compatibleAfterCount === 0) {
      return { valid: false, beforeM, afterM, reason: 'held_out_unmatched_after_correction' };
    }
    if (afterM > beforeM + 1e-6) {
      return { valid: false, beforeM, afterM, reason: 'held_out_residual_increased' };
    }
    if (afterM > this.params.maxHeldOutResidualAfterM) {
      return { valid: false, beforeM, afterM, reason: 'held_out_residual_too_large' };
    }

    return { valid: true, beforeM, afterM };
  }

  private wouldShiftHomeOrigin(
    fromKf: MutableKeyframe,
    observations: readonly LandmarkSignature[],
    dx: number,
    dy: number,
    dTheta: number,
  ): boolean {
    const tol = this.params.homeOriginToleranceM;
    for (const obs of observations) {
      if (obs.kind !== 'home') continue;
      const distBefore = Math.hypot(obs.center.x, obs.center.y);
      const shifted = transformPoint(obs.center, fromKf.pose, dx, dy, dTheta);
      const distAfter = Math.hypot(shifted.x, shifted.y);
      // If home was already anchored at (0, 0) and the transform pulls it away from (0, 0), reject!
      if (distBefore <= tol && distAfter > tol) {
        return true;
      }
    }
    return false;
  }

  private filterDistinctObservations(observations: readonly LandmarkSignature[]): LandmarkSignature[] {
    const distinct: LandmarkSignature[] = [];
    for (const obs of observations) {
      if (!isFiniteSignature(obs)) continue;
      const isBounceDuplicate = distinct.some(
        prev => prev.kind === obs.kind && !isIndependentEvidence(prev, obs, this.params),
      );
      if (!isBounceDuplicate) distinct.push(obs);
    }
    return distinct;
  }

  private finalizeProposal(_fromKf: MutableKeyframe, proposal: LoopClosureProposal): LoopClosureProposal {
    // Nothing moves here: the caller caps the proposal (`boundedPoseCorrection`) and reports what it
    // actually applied through `applyCorrection`, so keyframes follow the robot's real pose.
    return this.recordProposal(proposal);
  }

  /**
   * Records a bounded correction the localization path applied (translation only, ADR-037): shifts the
   * source keyframe by it and increments `frameEpoch`. Refused in diagnostic mode and for the origin.
   */
  applyCorrection(fromPoseIndex: number, dx: number, dy: number): boolean {
    if (this.modeValue !== 'boundedCorrection' || !Number.isFinite(dx) || !Number.isFinite(dy)) return false;
    const kf = this.keyframeList.find(k => k.index === fromPoseIndex);
    if (!kf || kf.index === 0) return false;
    this.frameEpochValue++;
    this.appliedCorrectionsValue++;
    kf.pose = { x: kf.pose.x + dx, y: kf.pose.y + dy, theta: kf.pose.theta };
    kf.epoch = this.frameEpochValue;
    return true;
  }

  private recordProposal(proposal: LoopClosureProposal): LoopClosureProposal {
    if (this.sawAmbiguity) proposal = { ...proposal, sawAmbiguity: true };
    this.proposalHistory.push(proposal);
    if (this.proposalHistory.length > this.params.maxProposals) {
      this.proposalHistory.shift();
    }
    return proposal;
  }

  private rejectedProposal(
    fromPoseIndex: number,
    toPoseIndex: number,
    diagnosticOnly: boolean,
    rejectedReason: string,
  ): LoopClosureProposal {
    return {
      accepted: false,
      diagnosticOnly,
      fromPoseIndex,
      toPoseIndex,
      dx: 0,
      dy: 0,
      dTheta: 0,
      heldOutResidualBeforeM: Infinity,
      heldOutResidualAfterM: Infinity,
      rejectedReason,
    };
  }
}

// --- Internal pure utilities ---

function resolveParams(overrides?: Partial<LoopClosureParams>): LoopClosureParams {
  if (!overrides) return LOOP_CLOSURE_PARAMS;
  return { ...LOOP_CLOSURE_PARAMS, ...overrides };
}

function wrapAxisModPi(rad: number): number {
  const w = wrapRad(rad);
  return w < 0 ? w + Math.PI : w >= Math.PI ? w - Math.PI : w;
}

function findReliabilityBand(bands: readonly ReliabilityBand[], rawIndex: number): ReliabilityBand | undefined {
  const idx = clamp01(rawIndex);
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i]!;
    const isLast = i === bands.length - 1;
    if (idx >= b.minIndex && (isLast ? idx <= b.maxIndex : idx < b.maxIndex)) return b;
  }
  return bands[bands.length - 1];
}

function isFiniteSignature(sig: LandmarkSignature): boolean {
  return (
    Number.isFinite(sig.center.x) &&
    Number.isFinite(sig.center.y) &&
    Number.isFinite(sig.primaryNormalRad) &&
    Number.isFinite(sig.primaryTangentRad) &&
    Number.isFinite(sig.primaryLengthM) &&
    Number.isFinite(sig.freeSideNormalRad) &&
    Number.isFinite(sig.observedAtMs) &&
    Number.isFinite(sig.independentCount)
  );
}

function isFiniteDriftWindow(w: DriftWindow): boolean {
  return (
    Number.isFinite(w.lateralM) &&
    Number.isFinite(w.longitudinalM) &&
    Number.isFinite(w.headingRad) &&
    w.lateralM >= 0 &&
    w.longitudinalM >= 0 &&
    w.headingRad >= 0
  );
}

function transformPoint(
  pt: Readonly<Waypoint>,
  pivot: Readonly<Pose>,
  dx: number,
  dy: number,
  dTheta: number,
): Waypoint {
  const c = Math.cos(dTheta);
  const s = Math.sin(dTheta);
  const rx = pt.x - pivot.x;
  const ry = pt.y - pivot.y;
  return {
    x: pivot.x + c * rx - s * ry + dx,
    y: pivot.y + s * rx + c * ry + dy,
  };
}

function transformSignature(
  sig: LandmarkSignature,
  pivot: Readonly<Pose>,
  dx: number,
  dy: number,
  dTheta: number,
): LandmarkSignature {
  const c = Math.cos(dTheta);
  const s = Math.sin(dTheta);
  const rotatedOpening = sig.nearbyOpeningOffset
    ? {
        x: c * sig.nearbyOpeningOffset.x - s * sig.nearbyOpeningOffset.y,
        y: s * sig.nearbyOpeningOffset.x + c * sig.nearbyOpeningOffset.y,
      }
    : undefined;
  return {
    ...sig,
    center: transformPoint(sig.center, pivot, dx, dy, dTheta),
    primaryNormalRad: wrapRad(sig.primaryNormalRad + dTheta),
    primaryTangentRad: wrapRad(sig.primaryTangentRad + dTheta),
    secondaryNormalRad: sig.secondaryNormalRad !== undefined ? wrapRad(sig.secondaryNormalRad + dTheta) : undefined,
    secondaryTangentRad: sig.secondaryTangentRad !== undefined ? wrapRad(sig.secondaryTangentRad + dTheta) : undefined,
    freeSideNormalRad: wrapRad(sig.freeSideNormalRad + dTheta),
    nearbyOpeningOffset: rotatedOpening,
  };
}

function landmarkResidualM(obs: LandmarkSignature, ref: LandmarkSignature): number {
  const dx = obs.center.x - ref.center.x;
  const dy = obs.center.y - ref.center.y;
  if (ref.kind === 'wall') {
    const nx = Math.cos(ref.primaryNormalRad);
    const ny = Math.sin(ref.primaryNormalRad);
    return Math.abs(dx * nx + dy * ny);
  }
  return Math.hypot(dx, dy);
}

function findClosestCompatibleReference(
  obs: LandmarkSignature,
  candidates: readonly LandmarkSignature[],
  driftWindow: DriftWindow,
  p: LoopClosureParams,
): LandmarkSignature | undefined {
  let best: LandmarkSignature | undefined;
  let bestScore = -1;
  for (const lm of candidates) {
    const ev = evaluateLandmarkPair(obs, lm, driftWindow, p);
    if (ev && ev.score > bestScore) {
      bestScore = ev.score;
      best = lm;
    }
  }
  return best;
}
