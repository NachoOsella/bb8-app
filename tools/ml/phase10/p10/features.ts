import { wrapRad } from '../../../../app/src/shared/angles';
import type { Pose } from '../../../../app/src/brain/map/params';
import { batteryObservation } from '../../../../app/src/brain/behaviors/RlExplore';
import {
  clamp01,
  clampSigned,
  PHASE10_ACTION_COUNT,
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_PARAMS,
  type Phase10Candidate,
  type Phase10Decide,
  type Phase10Params,
} from './types';

export type Phase10GlobalInput = Readonly<{
  pose: Readonly<Pose>;
  elapsedMs: number;
  traveledDistanceM: number;
  returnEtaS: number;
  reserveRatio: number;
  confidence: number;
  referenceAgeS: number;
  contactConsistency: number;
  loopRate: number;
  coverageProgress: number;
  pendingZones: number;
  collisionAgeS: number;
  turnDriftDeg: number;
  batteryState: number | null;
}>;

/**
 * Fills the exact flattened Float32Array(304) and Uint8Array(12) mask matching app/src/shared/phase10.ts.
 *
 * Layout:
 * - features[0..15]: 16 normalized global state features
 * - features[16 + k*24 .. 16 + k*24 + 23]: 10-element action one-hot + 14 normalized candidate scalars
 * - mask[0..11]: 1 for valid candidate slot, 0 for zero-padded slot
 *
 * Allocation-free: writes directly into caller-provided typed arrays.
 */
export function buildPhase10Features(
  features: Float32Array,
  mask: Uint8Array,
  global: Phase10GlobalInput,
  candidates: readonly Phase10Candidate[],
  params: Phase10Params = PHASE10_PARAMS,
): void {
  if (features.length < PHASE10_FEATURE_DIM || mask.length < PHASE10_CANDIDATE_SLOTS) {
    throw new Error(`Phase 10 feature buffer too small: need ${PHASE10_FEATURE_DIM}/${PHASE10_CANDIDATE_SLOTS}`);
  }
  features.fill(0, 0, PHASE10_FEATURE_DIM);
  mask.fill(0, 0, PHASE10_CANDIDATE_SLOTS);

  const { pose } = global;
  const homeDistM = Math.hypot(pose.x, pose.y);
  const homeRelAngle = homeDistM > 1e-6 ? wrapRad(Math.atan2(-pose.y, -pose.x) - pose.theta) : 0;

  // Global 16 features in exact PHASE10_GLOBAL_FEATURES order
  features[0] = clamp01(global.elapsedMs / 1000 / params.normElapsedS);
  features[1] = clamp01(global.traveledDistanceM / params.normDistanceM);
  features[2] = clamp01(homeDistM / params.normHomeDistanceM);
  features[3] = clampSigned(Math.sin(homeRelAngle));
  features[4] = clampSigned(Math.cos(homeRelAngle));
  features[5] = clamp01(global.returnEtaS / params.normReturnEtaS);
  features[6] = clamp01(global.reserveRatio);
  features[7] = clamp01(global.confidence);
  features[8] = clamp01(global.referenceAgeS / params.normReferenceAgeS);
  features[9] = clamp01(global.contactConsistency);
  features[10] = clamp01(global.loopRate);
  features[11] = clamp01(global.coverageProgress);
  features[12] = clamp01(global.pendingZones / params.normPendingZones);
  features[13] = clamp01(global.collisionAgeS / params.normCollisionAgeS);
  features[14] = clamp01(Math.abs(global.turnDriftDeg) / params.normTurnDriftDeg);
  features[15] = clamp01(batteryObservation(global.batteryState));

  const count = Math.min(candidates.length, PHASE10_CANDIDATE_SLOTS);
  for (let slot = 0; slot < count; slot++) {
    const c = candidates[slot]!;
    mask[slot] = 1;
    const base = PHASE10_GLOBAL_DIM + slot * PHASE10_CANDIDATE_DIM;

    // 0..9: one-hot over PHASE10_ACTIONS
    if (c.actionIndex >= 0 && c.actionIndex < PHASE10_ACTION_COUNT) {
      features[base + c.actionIndex] = 1;
    }

    // 10..23: 14 normalized candidate scalars in exact PHASE10_CANDIDATE_SCALAR_FEATURES order
    const relBearing = wrapRad(c.bearingRad - pose.theta);
    features[base + 10] = clamp01(c.distanceM / params.normCandidateDistanceM);
    features[base + 11] = clampSigned(Math.sin(relBearing));
    features[base + 12] = clampSigned(Math.cos(relBearing));
    features[base + 13] = clamp01(c.expectedAreaM2 / params.normExpectedAreaM2);
    features[base + 14] = clamp01(c.infoGain);
    features[base + 15] = clamp01(c.uncertainty);
    features[base + 16] = clamp01(c.travelTimeS / params.normTravelTimeS);
    features[base + 17] = clamp01(c.expectedContacts / params.normExpectedContacts);
    features[base + 18] = clamp01(c.homeCostS / params.normHomeCostS);
    features[base + 19] = clamp01(c.attempts / params.normAttempts);
    features[base + 20] = clamp01(c.visits / params.normVisits);
    features[base + 21] = clamp01(c.confidence);
    features[base + 22] = clamp01(c.novelty);
    features[base + 23] = clamp01(c.heuristicScore);
  }
}

export type CandidateSelection = Readonly<{
  index: number;
  usedPolicy: boolean;
  fallback: boolean;
}>;

/**
 * Selects a candidate index in [0, candidates.length).
 * Always exposes `(features, mask)` to `decide` when provided (even without trained weights).
 * Any throw, NaN, out-of-range, or masked-out return falls back cleanly to the best heuristic candidate.
 */
export function selectPhase10Candidate(
  candidates: readonly Phase10Candidate[],
  features: Float32Array,
  mask: Uint8Array,
  decide?: Phase10Decide,
): CandidateSelection {
  if (candidates.length === 0) return { index: -1, usedPolicy: false, fallback: true };
  // Best heuristic candidate (candidates are sorted descending, verify explicitly for robustness)
  let bestIdx = 0;
  for (let i = 1; i < candidates.length && i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (mask[i] === 1 && candidates[i]!.heuristicScore > candidates[bestIdx]!.heuristicScore) {
      bestIdx = i;
    }
  }
  if (!decide) return { index: bestIdx, usedPolicy: false, fallback: false };

  try {
    const chosen = decide(features, mask);
    if (Number.isInteger(chosen) && chosen >= 0 && chosen < PHASE10_CANDIDATE_SLOTS &&
        chosen < candidates.length && mask[chosen] === 1) {
      return { index: chosen, usedPolicy: true, fallback: false };
    }
  } catch {
    // Fail closed to deterministic heuristic ranking
  }
  return { index: bestIdx, usedPolicy: false, fallback: true };
}
