import {
  PHASE10_ACTION_COUNT,
  PHASE10_ACTIONS,
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SCALAR_FEATURES,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_GLOBAL_FEATURES,
  type Phase10Action,
  type Phase10CueKind,
  type Phase10Decide,
} from '../../shared/phase10';
import type { PlanSuccess, Waypoint } from '../planning';
import type { WallFollowSide } from '../behaviors/types';
import type { GeometryHints } from './GeometryHints';

export {
  PHASE10_ACTION_COUNT,
  PHASE10_ACTIONS,
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SCALAR_FEATURES,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_GLOBAL_FEATURES,
  type Phase10Action,
  type Phase10CueKind,
  type Phase10Decide,
};

/** High-level execution stage for multi-stage autonomy. */
export type Phase10Stage = 'perimeter' | 'interior' | 'revisit' | 'localization' | 'return';

/**
 * Honest distinction of how home arrival is supported:
 * - `none`: not at home (or return failed / aborted)
 * - `estimated`: pose reached the home zone by odometry without independent physical confirmation
 * - `evidence`: home zone reached AND corroborated by orthogonal home-wall docking, active wall-line
 *   re-anchoring with consistent contacts, or high-confidence SLAM
 */
export type ArrivalConfidence = 'none' | 'estimated' | 'evidence';

/** How ReturnHome navigates back to the home approach area. */
export type ReturnRouteMode = 'direct' | 'breadcrumbs';

/** Subset of WallLineCorrector / localization state consumed by Phase 10 (pure data, no runtime coupling). */
export type Phase10LocalizationInput = Readonly<{
  active: boolean;
  bias: number;
  headingCorrectionRad: number;
  contacts: number;
  inlierFraction: number | null;
  sigmaDeg: number;
  establishedWalls: number;
  reanchors: number;
  lastReanchorAtMs: number | null;
}>;

export type Phase10HypothesisCounts = Readonly<{
  walls: number;
  corners: number;
  openings: number;
  gaps: number;
  obstacles: number;
}>;

export type Phase10TopCandidateSummary = Readonly<{
  action: Phase10Action;
  score: number;
  dropReason?: string;
  /** Score components (doc 23, 13B diagnostics). Raw units, copied once per decision. */
  infoGain?: number;
  travelTimeS?: number;
  homeCostS?: number;
  /** remainingS − travelTimeS − homeCostS at decision time; negative means it would eat the return reserve. */
  returnMarginS?: number;
  /** Candidate uncertainty in [0, 1], shown as risk. */
  risk?: number;
}>;

/**
 * Structural hypotheses as flat geometry for the HUD (13B). Rebuilt only when the hypotheses
 * change (`revision`), never per frame. Advisory: never confirmed occupancy.
 */
export type Phase10HypothesisGeometry = Readonly<{
  revision: number;
  /** [x0, y0, x1, y1, confidence] per inferred wall segment, meters. */
  walls: Float32Array;
  /** [xa, ya, xb, yb, traversed 0|1] per candidate opening threshold. */
  openings: Float32Array;
  /** [xa, ya, xb, yb] per wall gap. */
  gaps: Float32Array;
}>;

/** The home route as last planned at a decision (13B diagnostics). */
export type Phase10HomeSummary = Readonly<{
  routeMode: string;
  routeId: number | null;
  etaRawS: number | null;
  etaUpperS: number | null;
  reserveS: number;
  remainingS: number;
}>;

/** Read-only HUD / diagnostics snapshot published via RuntimeSnapshot. */
export type Phase10Status = Readonly<{
  stage: Phase10Stage;
  intent: Phase10Action;
  nextTarget: readonly [number, number] | null;
  pendingZones: number;
  confidence: number;
  arrivalConfidence: ArrivalConfidence;
  returnRouteMode: ReturnRouteMode | null;
  budgetReserve: number;
  loopRecoveries: number;
  usedPolicy: boolean;
  hypotheses: Phase10HypothesisCounts;
  topCandidates?: readonly Phase10TopCandidateSummary[];
  returnReason?: string | null;
  intentSummary?: string;
  frameEpoch?: number;
  activeZoneId?: number;
  recoveryLevel?: number;
  /** 13B: live return ETA (s), counted down from the last decision's conservative ETA. */
  homeEtaS?: number | null;
  home?: Phase10HomeSummary | null;
  hypothesisGeometry?: Phase10HypothesisGeometry;
  /** 13B: true while a recovery maneuver (ladder level > 0) drives the robot. */
  recovering?: boolean;
}>;

export type Phase10Stats = {
  decisions: number;
  policyDecisions: number;
  fallbacks: number;
  loopRecoveries: number;
  timeouts: number;
  actions: number[];
};

export type CandidateDropReason =
  | 'kept'
  | 'duplicate'
  | 'cooldown'
  | 'unreachable'
  | 'unsafe'
  | 'budget'
  | 'must-return'
  | 'truncated';

/** Pre- and post-truncation candidate diagnostic record emitted in DecisionTrace. */
export type CandidateTrace = Readonly<{
  id: string;
  action: Phase10Action;
  target: readonly [number, number];
  hypothesisId: number | null;
  referenceId: number | null;
  zoneId: number | null;
  reachable: boolean;
  distanceM: number;
  travelTimeS: number;
  homeCostS: number;
  returnFromTargetUpperS: number | null;
  infoGain: number;
  expectedAreaM2: number;
  uncertainty: number;
  novelty: number;
  heuristicScore: number;
  preTruncRank: number | null;
  slot: number | null;
  dropReason: CandidateDropReason;
}>;

export type DecisionSelector = 'heuristic' | 'policy' | 'fallback' | 'controller';

/** Read-only per-decision diagnostic trace (M0 instrumentation, raw unsaturated scalars). */
export type DecisionTrace = Readonly<{
  missionId: string;
  sequence: number;
  tMs: number;
  frameEpoch: number;
  mapRevision: number;
  pose: readonly [number, number, number];
  confidence: number;
  activeZone: number | null;
  remainingS: number;
  homeEtaRawS: number | null;
  homeEtaUpperS: number | null;
  /** Remaining exploration margin in seconds (remainingS - requiredReturnS); <= 0 triggers budget return. */
  reserveS: number;
  routeId: number | null;
  routeMode: string;
  legalCount: number;
  selectedSlot: number | null;
  selectedAction: Phase10Action | null;
  selectedBy: DecisionSelector;
  returnReason: string | null;
  candidates: readonly CandidateTrace[];
}>;

export type DecisionObserver = (trace: DecisionTrace) => void;

export type Phase10ExploreOptions = {
  decide?: Phase10Decide;
  budgetMs?: number;
  onDecision?: DecisionObserver;
  useUnifiedHomePlan?: boolean;
  missionId?: string;
  useLookahead?: boolean;
  /** ZoneGraph passage routing for ReturnToZone and home Route C (default true; ablation switch). */
  useZoneGraphRouting?: boolean;
  /** RecoveryLadder directives and approach cooldowns (default true; ablation switch, doc 25). */
  useRecoveryLadder?: boolean;
  useEvidencePoints?: boolean;
  loopClosureMode?: 'diagnostic' | 'boundedCorrection';
  geometryHints?: GeometryHints;
};

/** Concrete reachable candidate produced by CandidatePlanner and exposed to heuristic or Phase10Decide. */
export type Phase10Candidate = Readonly<{
  action: Phase10Action;
  actionIndex: number;
  target: Waypoint;
  approach?: Waypoint;
  route?: PlanSuccess;
  side?: WallFollowSide;
  immediateContact?: boolean;
  returnMode?: ReturnRouteMode;
  zoneId?: number;
  referenceId?: number;
  hypothesisId?: number;
  /** Raw physical quantities (units documented in docs/23-autonomy.md). */
  distanceM: number;
  bearingRad: number;
  expectedAreaM2: number;
  infoGain: number;
  uncertainty: number;
  travelTimeS: number;
  expectedContacts: number;
  homeCostS: number;
  attempts: number;
  visits: number;
  confidence: number;
  novelty: number;
  /** Deterministic heuristic utility normalized into [0, 1]. */
  heuristicScore: number;
}>;

export const PHASE10_PARAMS = {
  /** Nominal conservative exploration budget (ms) when battery state is OK/unknown. */
  defaultBudgetMs: 240_000,
  /** Extra safety margin (s) reserved on top of conservative return ETA. */
  returnReserveBufferS: 20,
  /** Detour multiplier applied to straight-line return ETA when no direct A* route exists. */
  returnDetourFactor: 1.45,
  /** Conservative average return speed (m/s) used for return ETA calculation. */
  returnConservativeSpeedMps: 0.20,
  /** Nominal exploration travel speed (m/s) used for candidate travel time estimation. */
  nominalMappingSpeedMps: 0.25,

  // SessionMemory bounds
  visitCellSizeM: 0.25,
  maxVisitCells: 512,
  maxContacts: 200,
  maxFailedAttempts: 64,
  maxUnexpectedObstacles: 64,
  maxBreadcrumbs: 256,
  breadcrumbSpacingM: 0.30,
  breadcrumbMinConfidence: 0.45,
  maxReferences: 48,
  maxZones: 16,
  loopWindowSize: 24,
  loopPoseSpacingM: 0.15,
  loopRevisitRadiusM: 0.32,
  loopRateTrigger: 0.65,
  failedAttemptRadiusM: 0.28,
  failedAttemptCooldownMs: 35_000,

  // StructureHypotheses bounds & geometry
  maxWallSegments: 64,
  maxCorners: 32,
  maxWallGaps: 24,
  maxOpenings: 24,
  maxIsolatedObstacles: 24,
  wallLinkMinM: 0.05,
  wallLinkMaxM: 0.45,
  wallNormalTolRad: 22 * Math.PI / 180,
  wallLineLateralTolM: 0.12,
  cornerOrthoMinRad: 65 * Math.PI / 180,
  cornerOrthoMaxRad: 115 * Math.PI / 180,
  cornerEndpointMaxM: 0.45,
  cornerConfirmRadiusM: 0.22,
  gapMinM: 0.18,
  gapMaxM: 1.25,
  openingMinM: 0.30,
  openingMaxM: 1.50,
  openingProbeDepthM: 0.45,
  isolatedObstacleMaxDiameterM: 0.70,
  isolatedObstacleMinCells: 2,
  isolatedObstacleMaxCells: 40,

  // Active localization & loop closure thresholds
  lowConfidenceThreshold: 0.48,
  recoveredConfidenceThreshold: 0.62,
  maxReferenceAgeS: 38,
  closeLoopMinTravelM: 2.2,
  evidenceConfidenceThreshold: 0.72,
  evidenceReanchorFreshMs: 35_000,

  // Task execution timeouts & limits
  redecideIntervalMs: 8_000,
  navTaskTimeoutMs: 25_000,
  touchTimeoutMs: 4_500,
  touchMaxTravelM: 0.45,
  backoffMs: 350,
  homeZoneRadiusM: 0.18,

  // Feature normalization scales (exact units in docs/23-autonomy.md)
  normElapsedS: 300,
  normDistanceM: 40,
  normHomeDistanceM: 10,
  normReturnEtaS: 60,
  normReferenceAgeS: 60,
  normPendingZones: 8,
  normCollisionAgeS: 30,
  normTurnDriftDeg: 45,
  normCandidateDistanceM: 10,
  normExpectedAreaM2: 4,
  normTravelTimeS: 60,
  normExpectedContacts: 10,
  normHomeCostS: 60,
  normAttempts: 5,
  normVisits: 5,
} as const;

export type Phase10Params = Readonly<{ [K in keyof typeof PHASE10_PARAMS]: number }>;

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

export function clampSigned(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value <= -1 ? -1 : value >= 1 ? 1 : value;
}
