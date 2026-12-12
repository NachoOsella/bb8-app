// Phase 10 autonomy ML contract shared across brain, runtime, and offline tools.
// Pure types and constants only — no runtime dependencies.

/** Ordered Phase 10 high-level action categories (one-hot indices 0..9 in each candidate). */
export const PHASE10_ACTIONS = [
  'TracePerimeter',
  'InvestigateOpening',
  'ConfirmCorner',
  'BridgeWallGap',
  'ExploreInterior',
  'InspectObstacle',
  'CloseLoop',
  'RecoverLocalization',
  'ReturnToZone',
  'ReturnHome',
] as const;

export type Phase10Action = (typeof PHASE10_ACTIONS)[number];

/** Ordered normalized global state features: features[0 .. 16). */
export const PHASE10_GLOBAL_FEATURES = [
  'elapsed',
  'distance',
  'homeDistance',
  'homeSin',
  'homeCos',
  'returnETA',
  'reserve',
  'confidence',
  'referenceAge',
  'contactConsistency',
  'loopRate',
  'coverageProgress',
  'pendingZones',
  'collisionAge',
  'turnDrift',
  'batteryState',
] as const;

export type Phase10GlobalFeature = (typeof PHASE10_GLOBAL_FEATURES)[number];

/**
 * Ordered per-candidate scalar features following the 10-element PHASE10_ACTIONS one-hot vector.
 * Each candidate slice has length 10 + 14 = 24 floats.
 */
export const PHASE10_CANDIDATE_SCALAR_FEATURES = [
  'distance',
  'sinBearing',
  'cosBearing',
  'expectedArea',
  'infoGain',
  'uncertainty',
  'travelTime',
  'expectedContacts',
  'homeCost',
  'attempts',
  'visits',
  'confidence',
  'novelty',
  'heuristicScore',
] as const;

export type Phase10CandidateScalarFeature = (typeof PHASE10_CANDIDATE_SCALAR_FEATURES)[number];

export const PHASE10_ACTION_COUNT = PHASE10_ACTIONS.length; // 10
export const PHASE10_GLOBAL_DIM = PHASE10_GLOBAL_FEATURES.length; // 16
export const PHASE10_CANDIDATE_SLOTS = 12;
export const PHASE10_CANDIDATE_DIM =
  PHASE10_ACTION_COUNT + PHASE10_CANDIDATE_SCALAR_FEATURES.length; // 24
export const PHASE10_FEATURE_DIM =
  PHASE10_GLOBAL_DIM + PHASE10_CANDIDATE_SLOTS * PHASE10_CANDIDATE_DIM; // 304
export const PHASE10_PRIVILEGED_DIM = 8;
export const PHASE10_CURRICULUM_STAGES = 10;

export const PHASE10_POLICY_SCHEMA = {
  modelId: 'phase10-policy',
  architecture: 'phase10-policy-gru-v1',
  featureVersion: 1,
  actionSetVersion: 1,
  globalDim: PHASE10_GLOBAL_DIM,
  candidateSlots: PHASE10_CANDIDATE_SLOTS,
  candidateDim: PHASE10_CANDIDATE_DIM,
  featureDim: PHASE10_FEATURE_DIM,
  actionCount: PHASE10_ACTION_COUNT,
  privilegedDim: PHASE10_PRIVILEGED_DIM,
  candidateEmbedDim: 32,
  gruHiddenDim: 64,
  scoreHiddenDim: 32,
} as const;

/** Ordered output channels of Map Completer v2 (NHWC [64, 64, 7]). */
export const PHASE10_MAP_V2_CHANNELS = [
  'wallProb',
  'wallCos2',
  'wallSin2',
  'cornerProb',
  'openingProb',
  'isolatedObstacleProb',
  'uncertainty',
] as const;

export type Phase10MapV2Channel = (typeof PHASE10_MAP_V2_CHANNELS)[number];

export const PHASE10_MAP_V2_SCHEMA = {
  modelId: 'map-completer-v2',
  architecture: 'map-completer-v2',
  featureVersion: 1,
  size: 64,
  inputChannels: 3,
  outputChannels: PHASE10_MAP_V2_CHANNELS.length, // 7
} as const;

/**
 * Policy decision callback contract.
 * - `features`: Float32Array of length 304 (16 globals + 12 * 24 candidate features), normalized.
 * - `mask`: Uint8Array of length 12, where 1 = valid candidate slot and 0 = invalid/masked.
 * Returns the selected candidate slot index in [0, 11], or -1 when failing closed.
 */
export type Phase10Decide = (features: Float32Array, mask: Uint8Array) => number;

/**
 * Meaningful autonomy transitions the brain emits for the personality layer (doc 23, doc 10 §13B).
 * Lives in `shared/` so the pure expression gate can read it without importing the brain.
 */
export const PHASE10_CUE_KINDS = [
  'openingSelected',
  'openingDiscovered',
  'cornerConfirmed',
  'obstacleProbed',
  'loopClosed',
  'localizationDegraded',
  'localizationRecovered',
  'loopRecovery',
  'recoveryResolved',
  'goalsExhausted',
  'returnHomeStarted',
  'arrivedHomeEvidence',
  'arrivedHomeEstimated',
] as const;
export type Phase10CueKind = (typeof PHASE10_CUE_KINDS)[number];

export type Phase10Split = 'train' | 'val' | 'test';

/** JSON-lines command sent from Python trainer to `bun tools/ml/phase10/bridge.ts`. */
export type Phase10BridgeResetCmd = {
  readonly cmd: 'reset';
  readonly seed: number;
  readonly stage: number;
  readonly split: Phase10Split;
};

export type Phase10BridgeStepCmd = {
  readonly cmd: 'step';
  readonly action: number;
};

export type Phase10BridgeCmd = Phase10BridgeResetCmd | Phase10BridgeStepCmd;

/** JSON-lines response emitted by `bun tools/ml/phase10/bridge.ts`. */
export type Phase10BridgeResponse = {
  readonly features: readonly number[];
  readonly mask: readonly number[];
  readonly privileged: readonly number[];
  readonly teacher: number;
  readonly reward: number;
  readonly dt: number;
  readonly done: boolean;
  readonly success: boolean;
  readonly metrics: Readonly<Record<string, unknown>>;
};

// ---------------------------------------------------------------------------------------------
// Phase 12A / Spatial Policy v2 observation and model contract (Section 9.3 & 9.4).
// Strictly versioned separately from v1 so existing v1 constants, features, and artifacts stay intact.

export const PHASE10_SPATIAL_V2_VERSION = 2 as const;

/** Ordered channels of the 32x32x8 local spatial patch (NHWC, 0.10 m/cell, 3.2 m x 3.2 m). */
export const PHASE10_SPATIAL_PATCH_CHANNELS = [
  'observedOccupied',
  'observedFree',
  'unknownOrOutOfCrop',
  'visitRecency',
  'trustedTrail',
  'openingSupport',
  'repeatContactsFailures',
  'reliableReferences',
] as const;

export type Phase10SpatialPatchChannel = (typeof PHASE10_SPATIAL_PATCH_CHANNELS)[number];

/** Coordinate frame orientation of the local spatial patch (Section 9.3). */
export type Phase10SpatialOrientation = 'world' | 'robot';

export const PHASE10_SPATIAL_GRID_SIZE = 32;
export const PHASE10_SPATIAL_CHANNELS = PHASE10_SPATIAL_PATCH_CHANNELS.length; // 8
export const PHASE10_SPATIAL_CELL_M = 0.10;
export const PHASE10_SPATIAL_PATCH_LEN =
  PHASE10_SPATIAL_GRID_SIZE * PHASE10_SPATIAL_GRID_SIZE * PHASE10_SPATIAL_CHANNELS; // 8192

/** Bounded zone-graph neighbor features (4 accessible neighbors x 8 floats) + distant summary (4 floats). */
export const PHASE10_GRAPH_NEIGHBORS = 4;
export const PHASE10_GRAPH_NEIGHBOR_FEATURES = [
  'costM',
  'sinBearing',
  'cosBearing',
  'utility',
  'unexploredBehind',
  'traversableConfidence',
  'failureCount',
  'etaLog',
] as const;
export type Phase10GraphNeighborFeature = (typeof PHASE10_GRAPH_NEIGHBOR_FEATURES)[number];
export const PHASE10_GRAPH_NEIGHBOR_DIM = PHASE10_GRAPH_NEIGHBOR_FEATURES.length; // 8

export const PHASE10_GRAPH_SUMMARY_FEATURES = [
  'distantPendingZones',
  'distantPendingWork',
  'minDistantReturnEtaLog',
  'graphConnectivity',
] as const;
export type Phase10GraphSummaryFeature = (typeof PHASE10_GRAPH_SUMMARY_FEATURES)[number];
export const PHASE10_GRAPH_SUMMARY_DIM = PHASE10_GRAPH_SUMMARY_FEATURES.length; // 4

/**
 * Ordered per-candidate scalar features for v2 following the 10-element PHASE10_ACTIONS one-hot vector.
 * Separates radial distance, route length, weighted route cost, turn count, log-compressed ETA with
 * explicit saturation/uncertainty flags, return risk, pending work behind opening, side failures,
 * and localization uncertainty reduction (Section 9.1 & 9.3).
 * Each v2 candidate slice has length 10 + 22 = 32 floats.
 */
export const PHASE10_CANDIDATE_SCALAR_FEATURES_V2 = [
  'radialDistance',
  'routeLength',
  'routeCost',
  'turnCount',
  'sinBearing',
  'cosBearing',
  'expectedArea',
  'infoGain',
  'segmentUncertainty',
  'etaLog',
  'etaSaturated',
  'etaUncertain',
  'returnRisk',
  'pendingWorkBehind',
  'sideFailures',
  'uncertaintyReduction',
  'attempts',
  'visits',
  'confidence',
  'novelty',
  'heuristicScore',
  'evidenceSupport',
] as const;

export type Phase10CandidateScalarFeatureV2 = (typeof PHASE10_CANDIDATE_SCALAR_FEATURES_V2)[number];

export const PHASE10_CANDIDATE_V2_DIM =
  PHASE10_ACTION_COUNT + PHASE10_CANDIDATE_SCALAR_FEATURES_V2.length; // 32

/** Float32 weight design budget in bytes (500 KB, Section 9.4). */
export const PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES = 500_000;

export const PHASE10_LOG_ETA_DEFAULT_MAX_S = 180;

/**
 * Log-compresses an ETA in seconds to [0, 1]: `log(1 + max(0, etaS)) / log(1 + tMaxS)`.
 * Handles saturation cleanly without collapsing differences between 60 s and 180 s (Section 9.3).
 */
export function encodeLogEta(etaS: number, tMaxS: number = PHASE10_LOG_ETA_DEFAULT_MAX_S): number {
  if (!Number.isFinite(etaS)) return etaS === Number.NEGATIVE_INFINITY ? 0 : 1;
  if (!Number.isFinite(tMaxS) || tMaxS <= 0) return etaS > 0 ? 1 : 0;
  const clampedEta = Math.max(0, etaS);
  const ratio = Math.log1p(clampedEta) / Math.log1p(tMaxS);
  return Math.min(1, Math.max(0, ratio));
}

export type LogEtaEncoding = Readonly<{
  readonly etaLog: number;
  readonly etaSaturated: 0 | 1;
  readonly etaUncertain: 0 | 1;
}>;

/** Log-compressed ETA together with explicit saturation and uncertainty flag bits (Section 9.3). */
export function encodeLogEtaWithFlags(
  etaS: number,
  etaUncertain: boolean,
  tMaxS: number = PHASE10_LOG_ETA_DEFAULT_MAX_S,
): LogEtaEncoding {
  const validEta = Number.isFinite(etaS) && etaS >= 0;
  const validMax = Number.isFinite(tMaxS) && tMaxS > 0;
  const etaLog = encodeLogEta(etaS, tMaxS);
  const etaSaturated: 0 | 1 = !validEta || !validMax || etaS >= tMaxS ? 1 : 0;
  const uncertainBit: 0 | 1 = etaUncertain || !validEta ? 1 : 0;
  return { etaLog, etaSaturated, etaUncertain: uncertainBit };
}

export const PHASE10_SPATIAL_POLICY_V2_SCHEMA = {
  modelId: 'phase10-spatial-policy-v2',
  architecture: 'phase10-spatial-policy-v2',
  version: PHASE10_SPATIAL_V2_VERSION,
  featureVersion: PHASE10_SPATIAL_V2_VERSION,
  actionSetVersion: PHASE10_SPATIAL_V2_VERSION,
  gridSize: PHASE10_SPATIAL_GRID_SIZE,
  spatialChannels: PHASE10_SPATIAL_CHANNELS,
  cellM: PHASE10_SPATIAL_CELL_M,
  spatialPatchLen: PHASE10_SPATIAL_PATCH_LEN,
  spatialConv0Out: 12,
  spatialSep1Out: 16,
  spatialSep2Out: 24,
  spatialQuadrants: 4, // 2x2 quadrants on 4x4x24 -> 96
  spatialEmbedDim: 32,
  globalDim: PHASE10_GLOBAL_DIM, // 16
  candidateSlots: PHASE10_CANDIDATE_SLOTS, // 12
  candidateDim: PHASE10_CANDIDATE_V2_DIM, // 32
  candidateEmbedDim: 32,
  graphNeighbors: PHASE10_GRAPH_NEIGHBORS, // 4
  graphNeighborDim: PHASE10_GRAPH_NEIGHBOR_DIM, // 8
  graphEmbedDim: 16,
  graphSummaryDim: PHASE10_GRAPH_SUMMARY_DIM, // 4
  gruHiddenDim: 64,
  scoreHiddenDim: 32,
  maxWeightBytes: PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES,
} as const;
