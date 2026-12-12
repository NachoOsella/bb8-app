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
