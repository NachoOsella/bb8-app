import { ASSUMED_WALL_PARAMS, blockedByAssumed, mappedAheadFraction, routeStart } from './assumedWalls';
import type { ChunkedGrid } from '../map/ChunkedGrid';
import type { Pose } from '../map/params';
import {
  FrontierBlacklist,
  FrontierTracker,
  PLANNING_PARAMS,
  planRoute,
  type CostMap,
  type PlanSuccess,
  type Waypoint,
} from '../planning';
import { direction, distance } from '../behaviors/motion';
import { frontierOptions } from '../behaviors/RlExplore';
import { chooseWallFollowSide } from '../behaviors/WallFollow';
import type { WallFollowSide } from '../behaviors/types';
import type { EvidencePointMeta } from './GeometryHints';
import {
  buildHomeRoutePlan,
  computePathGeometry,
  HOME_ROUTE_PARAMS,
  type HomePlan,
} from './HomeRoutePlan';
import {
  evaluateTwoStepLookahead,
  projectSweptDiskInfoGain,
  type LookaheadOptions,
  type LookaheadResult,
  type OpeningLookaheadInfo,
} from './Lookahead';
import {
  scoreActiveLocalizationCandidate,
  type ConfidenceCalibrationState,
} from './LoopClosure';
import type { ReliableReference, SessionMemory } from './SessionMemory';
import type { StructureHypotheses } from './StructureHypotheses';
import {
  clamp01,
  PHASE10_ACTIONS,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_PARAMS,
  type CandidateDropReason,
  type CandidateTrace,
  type Phase10Action,
  type Phase10Candidate,
  type Phase10Params,
  type Phase10Stage,
  type ReturnRouteMode,
} from './types';

const HOME: Waypoint = { x: 0, y: 0 };
const MAX_RAW_PROPOSALS = 32;
const ACTION_INDEX: Readonly<Record<Phase10Action, number>> = Object.fromEntries(
  PHASE10_ACTIONS.map((name, idx) => [name, idx]),
) as Record<Phase10Action, number>;

/** Versioned normalized scoring weights matching Section 4.4. */
export type Phase11ScoringWeights = Readonly<{
  version: number;
  wInfo: number;
  wNewZone: number;
  wUncertaintyRed: number;
  wContinuity: number;
  wNovelty: number;
  wTaskClosure: number;
  wTime: number;
  wContactRisk: number;
  wRepetition: number;
  wExtraHomeCost: number;
  wTurns: number;
  hysteresisBonus: number;
}>;

export const PHASE11_SCORING_WEIGHTS: Phase11ScoringWeights = {
  version: 2,
  wInfo: 0.30,
  wNewZone: 0.22,
  wUncertaintyRed: 0.16,
  wContinuity: 0.12,
  wNovelty: 0.10,
  wTaskClosure: 0.10,
  wTime: 0.19,
  wContactRisk: 0.16,
  wRepetition: 0.15,
  wExtraHomeCost: 0.11,
  wTurns: 0.09,
  hysteresisBonus: 0.08,
};

export type ActiveTargetContext = Readonly<{
  action: Phase10Action;
  target: Waypoint;
  makingProgress: boolean;
}>;

export type CandidatePlanInput = Readonly<{
  pose: Readonly<Pose>;
  grid: ChunkedGrid;
  costMap: CostMap;
  nowMs: number;
  budgetMs: number;
  batteryLow: boolean;
  returnRequested?: boolean;
  atContact: boolean;
  impactDirRad: number;
  memory: SessionMemory;
  hypotheses: StructureHypotheses;
  tracker: FrontierTracker;
  blacklist: FrontierBlacklist;
  useUnifiedHomePlan?: boolean;
  frameEpoch?: number;
  nextPlanId?: () => number;
  /** Enable bounded depth-2 lookahead over top 3-4 finalists (default true; disable for A/B ablations). */
  useLookahead?: boolean;
  /**
   * Route through ZoneGraph passage chains (default true): ReturnToZone heads for the first passage
   * on the graph route and the home plan gets Route C. False aims ReturnToZone at the zone anchor and
   * drops Route C (ablation, doc 25).
   */
  useZoneGraphRouting?: boolean;
  lookaheadOptions?: LookaheadOptions;
  /** Optional versioned scoring weight overrides for ablations. */
  scoringWeights?: Partial<Phase11ScoringWeights>;
  /** Optional currently executing target for task hysteresis (reduces A->B->A oscillation). */
  activeTarget?: ActiveTargetContext;
  /** Optional anisotropic uncertainty calibration state for active localization scoring. */
  localizationCalibration?: ConfidenceCalibrationState;
  /** Optional (targetKey, approachSide) cooldown checker from RecoveryLadder. */
  isApproachOnCooldown?: (targetKey: string, approachSide: string) => boolean;
}>;

export type CandidatePlanOutput = Readonly<{
  stage: Phase10Stage;
  candidates: readonly Phase10Candidate[];
  /** Per-slot geometric evidence points matching `candidates` 1:1 (`null` for ReturnHome). */
  evidencePoints: readonly (EvidencePointMeta | null)[];
  frontiers: readonly Waypoint[];
  returnEtaS: number;
  remainingS: number;
  homeEtaRawS: number | null;
  homeEtaUpperS: number | null;
  reserveS: number;
  reserveRatio: number;
  mustReturnHome: boolean;
  returnReason: string | null;
  homePlan?: HomePlan;
  routeId: number | null;
  routeMode: string;
  candidateTraces: readonly CandidateTrace[];
  lookahead?: LookaheadResult;
}>;

type HomeEvalResult = {
  mode: ReturnRouteMode;
  etaS: number;
  rawEtaS: number | null;
  upperS: number;
  directRoute?: PlanSuccess;
  homePlan?: HomePlan;
  routeId: number | null;
  routeMode: string;
};

type RawProposal = {
  action: Phase10Action;
  target: Waypoint;
  evidencePoint: Waypoint | null;
  approach?: Waypoint;
  route?: PlanSuccess;
  side?: WallFollowSide;
  immediateContact?: boolean;
  returnMode?: ReturnRouteMode;
  zoneId?: number;
  referenceId?: number;
  hypothesisId?: number;
  expectedAreaM2: number;
  baseInfoGain: number;
  newZoneValue: number;
  uncertaintyReduction: number;
  uncertainty: number;
  taskClosure: number;
  expectedContacts: number;
  confidence: number;
  stageBonus: number;
  /** Optional explicit localization utility boost/gate from scoreActiveLocalizationCandidate. */
  localizationUtility?: number;
};

type ScoredEntry = {
  candidate: Phase10Candidate;
  evidencePoint: Waypoint | null;
  sweptCells: ReadonlySet<number>;
  returnFromTargetUpperS: number | null;
  preTruncRank: number;
};

function candidateTraceId(
  action: Phase10Action,
  target: Waypoint,
  ids: { hypothesisId?: number; referenceId?: number; zoneId?: number },
): string {
  const ref = ids.hypothesisId !== undefined
    ? `h${ids.hypothesisId}`
    : ids.referenceId !== undefined
      ? `r${ids.referenceId}`
      : ids.zoneId !== undefined
        ? `z${ids.zoneId}`
        : 'pt';
  return `${action}:${ref}:${Math.round(target.x * 100)},${Math.round(target.y * 100)}`;
}

export function candidateApproachTargetKey(
  action: Phase10Action,
  target: Waypoint,
  ids: { hypothesisId?: number; referenceId?: number; zoneId?: number } = {},
): string {
  const ref = ids.hypothesisId !== undefined
    ? `h${ids.hypothesisId}`
    : ids.referenceId !== undefined
      ? `r${ids.referenceId}`
      : ids.zoneId !== undefined
        ? `z${ids.zoneId}`
        : `${Math.round(target.x * 5)},${Math.round(target.y * 5)}`;
  return `${action}:${ref}`;
}

function makeCandidateTrace(
  c: Phase10Candidate,
  preTruncRank: number | null,
  slot: number | null,
  dropReason: CandidateDropReason,
  returnFromTargetUpperS: number | null = null,
): CandidateTrace {
  return {
    id: candidateTraceId(c.action, c.target, c),
    action: c.action,
    target: [c.target.x, c.target.y],
    hypothesisId: c.hypothesisId ?? null,
    referenceId: c.referenceId ?? null,
    zoneId: c.zoneId ?? null,
    reachable: dropReason !== 'unreachable' && dropReason !== 'unsafe',
    distanceM: c.distanceM,
    travelTimeS: c.travelTimeS,
    homeCostS: c.homeCostS,
    returnFromTargetUpperS,
    infoGain: c.infoGain,
    expectedAreaM2: c.expectedAreaM2,
    uncertainty: c.uncertainty,
    novelty: c.novelty,
    heuristicScore: c.heuristicScore,
    preTruncRank,
    slot,
    dropReason,
  };
}

function makeRejectedTrace(
  pose: Readonly<Pose>,
  action: Phase10Action,
  target: Waypoint,
  dropReason: 'cooldown' | 'unreachable' | 'unsafe' | 'budget' | 'must-return' | 'duplicate',
  ids: { hypothesisId?: number; referenceId?: number; zoneId?: number } = {},
  returnFromTargetUpperS: number | null = null,
): CandidateTrace {
  const distM = Number.isFinite(target.x) && Number.isFinite(target.y) ? distance(pose, target) : 0;
  return {
    id: candidateTraceId(action, target, ids),
    action,
    target: [Number.isFinite(target.x) ? target.x : 0, Number.isFinite(target.y) ? target.y : 0],
    hypothesisId: ids.hypothesisId ?? null,
    referenceId: ids.referenceId ?? null,
    zoneId: ids.zoneId ?? null,
    reachable: dropReason === 'budget' || dropReason === 'must-return' || dropReason === 'duplicate',
    distanceM: distM,
    travelTimeS: distM / PHASE10_PARAMS.nominalMappingSpeedMps + 1.5,
    homeCostS: Number.isFinite(target.x) && Number.isFinite(target.y)
      ? distance(target, HOME) / PHASE10_PARAMS.returnConservativeSpeedMps
      : 0,
    returnFromTargetUpperS,
    infoGain: 0,
    expectedAreaM2: 0,
    uncertainty: 0,
    novelty: 0,
    heuristicScore: 0,
    preTruncRank: null,
    slot: null,
    dropReason,
  };
}

function isSafeProposal(prop: RawProposal, costMap: CostMap): boolean {
  if (!Number.isFinite(prop.target.x) || !Number.isFinite(prop.target.y)) return false;
  if (prop.action === 'ReturnHome' || prop.immediateContact) return true;
  const navPt = prop.action === 'InvestigateOpening' ? prop.target : (prop.approach ?? prop.target);
  if (!Number.isFinite(navPt.x) || !Number.isFinite(navPt.y)) return false;
  const [ni, nj] = costMap.worldToCell(navPt.x, navPt.y);
  // Reject any navigation endpoint that lands inside an inflated/hard-blocked obstacle cell.
  return Number.isFinite(costMap.traversalCost(ni, nj, false));
}

function compareCandidates(a: Phase10Candidate, b: Phase10Candidate): number {
  return (
    (b.heuristicScore - a.heuristicScore) ||
    (a.actionIndex - b.actionIndex) ||
    (a.target.x - b.target.x) ||
    (a.target.y - b.target.y)
  );
}

/**
 * Phase 11B candidate generation, safety/budget gating, swept-disk information gain,
 * normalized reproducible scoring with task hysteresis, active localization utility,
 * ZoneGraph integration, optional bounded depth-2 lookahead, and diversity-preserving
 * 12-slot selection preserving the 10-action / 304-float feature contract.
 */
export function planPhase10Candidates(
  input: CandidatePlanInput,
  params: Phase10Params = PHASE10_PARAMS,
): CandidatePlanOutput {
  const {
    pose,
    grid,
    costMap,
    nowMs,
    budgetMs,
    batteryLow,
    atContact,
    impactDirRad,
    memory,
    hypotheses,
    tracker,
    blacklist,
  } = input;
  const useUnifiedHomePlan = input.useUnifiedHomePlan !== false;
  const useLookahead = input.useLookahead !== false;
  const useZoneGraphRouting = input.useZoneGraphRouting !== false;
  const manualReturn = Boolean(input.returnRequested);
  const frameEpoch = input.frameEpoch ?? memory.frameEpoch;
  const weights: Phase11ScoringWeights = input.scoringWeights
    ? { ...PHASE11_SCORING_WEIGHTS, ...input.scoringWeights }
    : PHASE11_SCORING_WEIGHTS;

  costMap.sync(grid);
  tracker.sync(grid);

  const { options } = frontierOptions(tracker.segments, grid, costMap, pose, blacklist, nowMs);
  const frontiers = options.map(o => o.target);
  const cooldownTargets = memory.failedAttempts
    .filter(f => f.cooldownUntilMs > nowMs)
    .map(f => ({ x: f.x, y: f.y }));
  hypotheses.sync(grid, memory, frontiers, nowMs);

  // Sync discovered untraversed openings into ZoneGraph's PassageTracker so geometric crossings
  // can be detected independent of the active action name (Section 5.3).
  const openingCenters: Waypoint[] = [];
  const openingsById = new Map<number, OpeningLookaheadInfo>();
  for (const opening of hypotheses.openingHypotheses) {
    const depth = distance(opening, opening.throughPoint);
    const nx = depth > 1e-4 ? (opening.throughPoint.x - opening.x) / depth : 1;
    const ny = depth > 1e-4 ? (opening.throughPoint.y - opening.y) / depth : 0;
    openingsById.set(opening.id, {
      widthM: opening.widthM,
      confidence: opening.confidence,
      throughPoint: opening.throughPoint,
      center: { x: opening.x, y: opening.y },
    });
    if (!opening.traversed) {
      openingCenters.push({ x: opening.x, y: opening.y });
      memory.zoneGraph.upsertPassage({
        center: { x: opening.x, y: opening.y },
        normal: { x: nx, y: ny },
        spanM: opening.widthM,
        zoneA: memory.activeZoneId,
        nowMs,
        epoch: frameEpoch,
      });
    }
  }

  memory.updateZoneCompletion(frontiers, costMap, nowMs, cooldownTargets, openingCenters);

  // Conservative return-home ETA and remaining budget reserve (wired with ZoneGraph Route C)
  const homeEval = evaluateReturnHome(
    pose,
    grid,
    costMap,
    memory,
    nowMs,
    params,
    useUnifiedHomePlan,
    frameEpoch,
    input.nextPlanId,
    useZoneGraphRouting,
  );
  const returnEtaS = homeEval.etaS;
  const elapsedS = memory.elapsedMs / 1000;
  const budgetS = Math.max(30, budgetMs / 1000);
  const remainingS = Math.max(0, budgetS - elapsedS);
  const requiredReserveS = homeEval.upperS;
  const remainingMarginS = budgetS - elapsedS - requiredReserveS;
  const forceReturn = manualReturn || batteryLow;
  const reserveRatio = forceReturn ? 0 : clamp01(remainingMarginS / Math.max(1, budgetS - params.returnReserveBufferS));
  const mustReturnHome = forceReturn || remainingMarginS <= 0;

  // Determine current multi-stage autonomy phase
  // With assumed walls the robot skips the deliberate "touch a known wall again" stage (ADR-050).
  const needsLocalization = !ASSUMED_WALL_PARAMS.enabled && (memory.localizationConfidence < params.lowConfidenceThreshold ||
    (memory.referenceAgeS >= params.maxReferenceAgeS && memory.traveledDistanceM >= params.closeLoopMinTravelM));
  const stage: Phase10Stage = mustReturnHome
    ? 'return'
    : needsLocalization
      ? 'localization'
      : !memory.perimeterClosed
        ? 'perimeter'
        : memory.pendingZones.length > 0
          ? 'revisit'
          : 'interior';

  // --- Stage 1: Generate internal bounded raw proposal pool (~32 across families) ---
  const rawProposals: RawProposal[] = [];
  const droppedBeforeScoring: CandidateTrace[] = [];
  const usedTargets: { action: Phase10Action; target: Waypoint }[] = [];

  const isCoolingDown = (
    action: Phase10Action,
    target: Waypoint,
    side?: WallFollowSide,
    ids: { hypothesisId?: number; referenceId?: number; zoneId?: number } = {},
  ): boolean => {
    if (memory.isCoolingDown(target, action, nowMs)) return true;
    if (input.isApproachOnCooldown) {
      const key = candidateApproachTargetKey(action, target, ids);
      if (input.isApproachOnCooldown(key, side ?? 'default')) return true;
    }
    return false;
  };

  const pushProposal = (proposal: RawProposal): void => {
    if (proposal.action !== 'ReturnHome' && rawProposals.length >= MAX_RAW_PROPOSALS - 1) {
      return;
    }
    // A target on an assumed wall, or past one, would only touch that wall again.
    if (proposal.action !== 'ReturnHome' && proposal.action !== 'ReturnToZone' &&
        blockedByAssumed(grid, pose, proposal.target)) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, proposal.action, proposal.target, 'unreachable', proposal));
      return;
    }
    const duplicate = usedTargets.some(
      u => u.action === proposal.action && distance(u.target, proposal.target) <= 0.25,
    );
    if (duplicate) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, proposal.action, proposal.target, 'duplicate', proposal));
      return;
    }
    usedTargets.push({ action: proposal.action, target: proposal.target });
    rawProposals.push(proposal);
  };

  // 1. TracePerimeter (up to 4 proposals)
  if (atContact) {
    let side: WallFollowSide = chooseWallFollowSide(pose, impactDirRad, frontiers);
    let skipKnown = false;
    if (ASSUMED_WALL_PARAMS.enabled) {
      // Trace toward the side the map does not hold yet; skip the trace when both sides are known.
      const tangentFor = (s: WallFollowSide) => impactDirRad + (s === 'left' ? -1 : 1) * (Math.PI / 2);
      const known = (s: WallFollowSide) =>
        mappedAheadFraction(grid, pose, impactDirRad, tangentFor(s)) >= ASSUMED_WALL_PARAMS.knownAheadFraction;
      if (known(side)) {
        const other: WallFollowSide = side === 'left' ? 'right' : 'left';
        if (!known(other)) side = other;
        else skipKnown = true;
      }
    }
    const awaySign = side === 'left' ? -1 : 1;
    const tangent = impactDirRad + awaySign * (Math.PI / 2);
    const lookTarget: Waypoint = { x: pose.x + 0.6 * Math.cos(tangent), y: pose.y + 0.6 * Math.sin(tangent) };
    if (skipKnown) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'TracePerimeter', lookTarget, 'duplicate'));
    } else if (!isCoolingDown('TracePerimeter', pose, side)) {
      pushProposal({
        action: 'TracePerimeter',
        target: lookTarget,
        evidencePoint: lookTarget,
        side,
        immediateContact: true,
        expectedAreaM2: memory.perimeterClosed ? 0.45 : 1.4,
        baseInfoGain: memory.perimeterClosed ? 0.35 : 0.85,
        newZoneValue: 0.15,
        uncertaintyReduction: 0.35,
        uncertainty: 0.45,
        taskClosure: memory.perimeterClosed ? 0.20 : 0.70,
        expectedContacts: 4.0,
        confidence: 0.85,
        stageBonus: stage === 'perimeter' ? 0.95 : 0.30,
      });
    } else {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'TracePerimeter', lookTarget, 'cooldown'));
    }
  } else {
    const wallTargets = findPerimeterEndpoints(pose, grid, costMap, hypotheses, memory, nowMs);
    let traceAdded = 0;
    for (const wt of wallTargets) {
      if (traceAdded >= 4) break;
      if (isCoolingDown('TracePerimeter', wt.endpoint, wt.side, { hypothesisId: wt.segmentId })) {
        droppedBeforeScoring.push(makeRejectedTrace(pose, 'TracePerimeter', wt.endpoint, 'cooldown', { hypothesisId: wt.segmentId }));
        continue;
      }
      const route = planRoute(costMap, routeStart(costMap, pose), wt.approach);
      if (!route.ok) {
        droppedBeforeScoring.push(makeRejectedTrace(pose, 'TracePerimeter', wt.endpoint, 'unreachable', { hypothesisId: wt.segmentId }));
        continue;
      }
      pushProposal({
        action: 'TracePerimeter',
        target: wt.endpoint,
        evidencePoint: wt.endpoint,
        approach: wt.approach,
        route,
        side: wt.side,
        hypothesisId: wt.segmentId,
        expectedAreaM2: memory.perimeterClosed ? 0.5 : 1.25,
        baseInfoGain: memory.perimeterClosed ? 0.35 : 0.80,
        newZoneValue: 0.15,
        uncertaintyReduction: 0.35,
        uncertainty: 0.50,
        taskClosure: memory.perimeterClosed ? 0.20 : 0.65,
        expectedContacts: 3.8,
        confidence: wt.confidence,
        stageBonus: stage === 'perimeter' ? 0.90 : 0.25,
      });
      traceAdded++;
    }
  }

  // 2. InvestigateOpening (up to 6 proposals; composite approach->center->exit intention, evidencePoint = doorway center)
  const allUntraversedOpenings = hypotheses.openingHypotheses
    .filter(o => !o.traversed)
    .sort((a, b) => b.widthM - a.widthM || distance(pose, a) - distance(pose, b) || a.id - b.id);
  let openingAdded = 0;
  for (const opening of allUntraversedOpenings.slice(0, 10)) {
    if (openingAdded >= 6) break;
    const depth = distance(opening, opening.throughPoint);
    if (depth <= 0.12) continue;
    const nx = (opening.throughPoint.x - opening.x) / depth;
    const ny = (opening.throughPoint.y - opening.y) / depth;
    const sideDot = (pose.x - opening.x) * nx + (pose.y - opening.y) * ny;
    if (sideDot > 0) continue;
    const approachSide: WallFollowSide = sideDot <= 0 ? 'left' : 'right';

    if (isCoolingDown('InvestigateOpening', opening.throughPoint, approachSide, { hypothesisId: opening.id })) {
      droppedBeforeScoring.push(
        makeRejectedTrace(pose, 'InvestigateOpening', opening.throughPoint, 'cooldown', { hypothesisId: opening.id }),
      );
      continue;
    }

    // Move beyond the opening plane (defensible exit on the far side).
    const probes = [0, -0.1, 0.1, -0.2, 0.2]
      .filter(offset => Math.abs(offset) < opening.widthM / 2)
      .map(offset => ({ x: opening.throughPoint.x - offset * ny, y: opening.throughPoint.y + offset * nx }));
    let target: Waypoint | undefined;
    let route: ReturnType<typeof planRoute> | undefined;
    for (const point of probes) {
      const attempt = planRoute(costMap, routeStart(costMap, pose), point);
      if (!attempt.ok) continue;
      target = point;
      route = attempt;
      break;
    }
    if (!target || !route?.ok) {
      droppedBeforeScoring.push(
        makeRejectedTrace(pose, 'InvestigateOpening', opening.throughPoint, 'unreachable', { hypothesisId: opening.id }),
      );
      continue;
    }

    const approach = findStandoff(costMap, opening, Math.atan2(-ny, -nx), 0.22);
    pushProposal({
      action: 'InvestigateOpening',
      target,
      evidencePoint: { x: opening.x, y: opening.y },
      approach,
      route,
      side: approachSide,
      hypothesisId: opening.id,
      expectedAreaM2: 2.2,
      baseInfoGain: 0.85,
      newZoneValue: 0.92,
      uncertaintyReduction: 0.30,
      uncertainty: 0.72,
      taskClosure: 0.55,
      expectedContacts: 2.0,
      confidence: opening.confidence,
      stageBonus: stage === 'revisit' ? 0.92 : stage === 'interior' ? 0.78 : 0.58,
    });
    openingAdded++;
  }

  // 3. ConfirmCorner (up to 3 proposals; evidencePoint = corner intersection)
  const unconfirmedCorners = hypotheses.cornerHypotheses
    .filter(c => !c.confirmed)
    .sort((a, b) => distance(pose, a) - distance(pose, b) || a.id - b.id);
  let cornerAdded = 0;
  for (const corner of unconfirmedCorners.slice(0, 6)) {
    if (cornerAdded >= 3) break;
    if (isCoolingDown('ConfirmCorner', corner, undefined, { hypothesisId: corner.id })) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'ConfirmCorner', corner, 'cooldown', { hypothesisId: corner.id }));
      continue;
    }
    const standoff = findStandoff(costMap, corner, corner.bisectorRad, 0.24);
    if (!standoff) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'ConfirmCorner', corner, 'unreachable', { hypothesisId: corner.id }));
      continue;
    }
    const route = planRoute(costMap, routeStart(costMap, pose), standoff);
    if (!route.ok) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'ConfirmCorner', corner, 'unreachable', { hypothesisId: corner.id }));
      continue;
    }
    pushProposal({
      action: 'ConfirmCorner',
      target: corner,
      evidencePoint: { x: corner.x, y: corner.y },
      approach: standoff,
      route,
      hypothesisId: corner.id,
      expectedAreaM2: 0.35,
      baseInfoGain: 0.50,
      newZoneValue: 0.10,
      uncertaintyReduction: 0.65,
      uncertainty: 0.75,
      taskClosure: 0.75,
      expectedContacts: 2.0,
      confidence: corner.confidence,
      stageBonus: stage === 'perimeter' ? 0.72 : 0.40,
    });
    cornerAdded++;
  }

  // 4. BridgeWallGap (up to 3 proposals; evidencePoint = gap midpoint)
  const validGaps = [...hypotheses.wallGaps]
    .sort((a, b) => distance(pose, a) - distance(pose, b) || a.id - b.id);
  let gapAdded = 0;
  for (const gap of validGaps.slice(0, 6)) {
    if (gapAdded >= 3) break;
    if (isCoolingDown('BridgeWallGap', gap, undefined, { hypothesisId: gap.id })) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'BridgeWallGap', gap, 'cooldown', { hypothesisId: gap.id }));
      continue;
    }
    const standoff = findStandoff(costMap, gap, gap.normalRad + Math.PI, 0.24);
    if (!standoff) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'BridgeWallGap', gap, 'unreachable', { hypothesisId: gap.id }));
      continue;
    }
    const route = planRoute(costMap, routeStart(costMap, pose), standoff);
    if (!route.ok) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'BridgeWallGap', gap, 'unreachable', { hypothesisId: gap.id }));
      continue;
    }
    pushProposal({
      action: 'BridgeWallGap',
      target: gap,
      evidencePoint: { x: gap.x, y: gap.y },
      approach: standoff,
      route,
      hypothesisId: gap.id,
      expectedAreaM2: 0.65,
      baseInfoGain: 0.62,
      newZoneValue: 0.45,
      uncertaintyReduction: 0.50,
      uncertainty: 0.65,
      taskClosure: 0.65,
      expectedContacts: 2.5,
      confidence: gap.confidence,
      stageBonus: stage === 'perimeter' ? 0.78 : 0.45,
    });
    gapAdded++;
  }

  // 5. ExploreInterior (up to 6 proposals; prefer corridors away from recent visits)
  const rankedFrontiers = [...options].sort((a, b) => {
    const visitA = memory.visitCountAt(a.target);
    const visitB = memory.visitCountAt(b.target);
    return (
      (Number(b.deep) - Number(a.deep)) ||
      (visitA - visitB) ||
      (b.gain - a.gain) ||
      (a.distance - b.distance)
    );
  });
  let interiorAdded = 0;
  for (const f of rankedFrontiers) {
    if (interiorAdded >= 6) break;
    if (isCoolingDown('ExploreInterior', f.target)) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'ExploreInterior', f.target, 'cooldown'));
      continue;
    }
    const route = planRoute(costMap, routeStart(costMap, pose), f.target);
    if (!route.ok) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'ExploreInterior', f.target, 'unreachable'));
      continue;
    }
    const areaM2 = Math.min(3.5, Math.max(0.25, f.size * grid.res * f.steps * grid.res * 2.5));
    const gainNorm = clamp01(Math.log1p(f.gain) / Math.log1p(1200));
    pushProposal({
      action: 'ExploreInterior',
      target: f.target,
      evidencePoint: { x: f.target.x, y: f.target.y },
      route,
      expectedAreaM2: areaM2,
      baseInfoGain: Math.max(0.35, gainNorm),
      newZoneValue: f.deep ? 0.42 : 0.18,
      uncertaintyReduction: 0.25,
      uncertainty: f.deep ? 0.70 : 0.45,
      taskClosure: 0.30,
      expectedContacts: 1.5,
      confidence: 0.80,
      stageBonus: stage === 'interior' ? 0.92 : stage === 'perimeter' ? 0.52 : 0.60,
    });
    interiorAdded++;
  }

  // 6. InspectObstacle (up to 3 proposals; evidencePoint = point on estimated obstacle surface)
  const uninspectedObs = hypotheses.isolatedObstacles
    .filter(o => !o.inspected)
    .sort((a, b) => b.unknownNeighborCount - a.unknownNeighborCount || distance(pose, a) - distance(pose, b) || a.id - b.id);
  let obstacleAdded = 0;
  for (const obs of uninspectedObs.slice(0, 6)) {
    if (obstacleAdded >= 3) break;
    if (isCoolingDown('InspectObstacle', obs, 'left', { hypothesisId: obs.id })) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'InspectObstacle', obs, 'cooldown', { hypothesisId: obs.id }));
      continue;
    }
    const approach = findApproachAround(costMap, obs, pose, obs.radiusM + 0.16);
    if (!approach) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'InspectObstacle', obs, 'unreachable', { hypothesisId: obs.id }));
      continue;
    }
    const route = planRoute(costMap, routeStart(costMap, pose), approach);
    if (!route.ok) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'InspectObstacle', obs, 'unreachable', { hypothesisId: obs.id }));
      continue;
    }
    // Project obstacle surface point facing the approach direction (Section 9.1)
    const approachDir = direction(obs, approach);
    const surfacePt: Waypoint = {
      x: obs.x + Math.max(0.04, obs.radiusM) * Math.cos(approachDir),
      y: obs.y + Math.max(0.04, obs.radiusM) * Math.sin(approachDir),
    };
    pushProposal({
      action: 'InspectObstacle',
      target: obs,
      evidencePoint: surfacePt,
      approach,
      route,
      side: 'left',
      hypothesisId: obs.id,
      expectedAreaM2: 0.60,
      baseInfoGain: 0.58,
      newZoneValue: 0.12,
      uncertaintyReduction: 0.45,
      uncertainty: 0.60,
      taskClosure: 0.70,
      expectedContacts: 3.0,
      confidence: 0.72,
      stageBonus: stage === 'interior' ? 0.76 : 0.35,
    });
    obstacleAdded++;
  }

  // 7. CloseLoop (up to 2 proposals, gated & scored via scoreActiveLocalizationCandidate)
  if (memory.distanceSinceReferenceM >= params.closeLoopMinTravelM) {
    const loopRefs = selectReferences(memory, pose, nowMs, true, 2);
    for (const loopRef of loopRefs) {
      if (isCoolingDown('CloseLoop', loopRef, undefined, { referenceId: loopRef.id })) {
        droppedBeforeScoring.push(makeRejectedTrace(pose, 'CloseLoop', loopRef, 'cooldown', { referenceId: loopRef.id }));
        continue;
      }
      const approach = findApproachAround(costMap, loopRef, pose, 0.22);
      if (!approach) continue;
      const route = planRoute(costMap, routeStart(costMap, pose), approach);
      if (!route.ok) continue;

      const locScore = evaluateReferenceUtility(
        loopRef,
        pose,
        route.cost * costMap.res,
        returnEtaS,
        memory,
        params,
        input.localizationCalibration,
      );
      // Do not reward pointless checks when confidence is high and utility is non-positive (Section 6.5)
      if (locScore.utility <= 0 && !needsLocalization) continue;

      pushProposal({
        action: 'CloseLoop',
        target: loopRef,
        evidencePoint: { x: loopRef.x, y: loopRef.y },
        approach,
        route,
        referenceId: loopRef.id,
        expectedAreaM2: 0.10,
        baseInfoGain: clamp01(0.20 + 0.55 * locScore.expectedErrorReduction),
        newZoneValue: 0.05,
        uncertaintyReduction: locScore.expectedErrorReduction,
        uncertainty: clamp01(1 - memory.localizationConfidence),
        taskClosure: 0.45,
        expectedContacts: 1.0,
        confidence: loopRef.confidence,
        stageBonus: stage === 'localization' ? 0.85 : 0.45,
        localizationUtility: locScore.utility,
      });
    }
  }

  // 8. RecoverLocalization (up to 2 proposals, scored via scoreActiveLocalizationCandidate)
  if (needsLocalization || memory.localizationConfidence < params.recoveredConfidenceThreshold) {
    const refs = selectReferences(memory, pose, nowMs, false, 2);
    for (const ref of refs) {
      if (isCoolingDown('RecoverLocalization', ref, undefined, { referenceId: ref.id })) {
        droppedBeforeScoring.push(makeRejectedTrace(pose, 'RecoverLocalization', ref, 'cooldown', { referenceId: ref.id }));
        continue;
      }
      const approach = findApproachAround(costMap, ref, pose, 0.22);
      if (!approach) continue;
      const route = planRoute(costMap, routeStart(costMap, pose), approach);
      if (!route.ok) continue;

      const locScore = evaluateReferenceUtility(
        ref,
        pose,
        route.cost * costMap.res,
        returnEtaS,
        memory,
        params,
        input.localizationCalibration,
      );
      if (locScore.utility <= -0.15 && memory.localizationConfidence >= params.lowConfidenceThreshold) continue;

      pushProposal({
        action: 'RecoverLocalization',
        target: ref,
        evidencePoint: { x: ref.x, y: ref.y },
        approach,
        route,
        referenceId: ref.id,
        expectedAreaM2: 0.05,
        baseInfoGain: clamp01(0.25 + 0.65 * locScore.expectedErrorReduction),
        newZoneValue: 0.05,
        uncertaintyReduction: Math.max(locScore.expectedErrorReduction, clamp01(1 - memory.localizationConfidence)),
        uncertainty: clamp01(1 - memory.localizationConfidence),
        taskClosure: 0.50,
        expectedContacts: 1.0,
        confidence: ref.confidence,
        stageBonus: stage === 'localization' ? 1.0 : 0.40,
        localizationUtility: locScore.utility,
      });
    }
  }

  // 9. ReturnToZone (up to 2 proposals; scored by remaining useful work behind the passage via ZoneGraph)
  const pendingZoneNodes = [...memory.zoneGraph.pendingZones]
    .filter(z => z.id !== memory.activeZoneId && z.state !== 'exhausted')
    .map(z => {
      const anchor = z.anchors[0] ?? HOME;
      const usefulWork = z.pendingFrontiers + z.pendingPassages + (z.entered ? 0 : 2);
      return { node: z, anchor, usefulWork };
    })
    .filter(item => item.usefulWork > 0)
    .sort((a, b) => b.usefulWork - a.usefulWork || distance(pose, a.anchor) - distance(pose, b.anchor) || a.node.id - b.node.id);

  let zoneAdded = 0;
  for (const item of pendingZoneNodes) {
    if (zoneAdded >= 2) break;
    const { node, anchor, usefulWork } = item;
    if (isCoolingDown('ReturnToZone', anchor, undefined, { zoneId: node.id })) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'ReturnToZone', anchor, 'cooldown', { zoneId: node.id }));
      continue;
    }

    const zoneRoutes = useZoneGraphRouting ? memory.planZoneRoutesTo(node.id, nowMs, costMap, pose, 1) : [];
    const firstStep = zoneRoutes[0]?.steps.find(s => distance(s.exitPoint, pose) > 0.25 || distance(s.center, pose) > 0.25);
    const rawDest: Waypoint = firstStep ? firstStep.exitPoint : anchor;
    const target = nearestTraversable(costMap, rawDest, pose);
    if (!target) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'ReturnToZone', rawDest, 'unreachable', { zoneId: node.id }));
      continue;
    }
    const route = planRoute(costMap, routeStart(costMap, pose), target);
    if (!route.ok) {
      droppedBeforeScoring.push(makeRejectedTrace(pose, 'ReturnToZone', target, 'unreachable', { zoneId: node.id }));
      continue;
    }

    const workNorm = clamp01(usefulWork / 5);
    pushProposal({
      action: 'ReturnToZone',
      target,
      evidencePoint: firstStep ? { x: firstStep.center.x, y: firstStep.center.y } : { x: target.x, y: target.y },
      route,
      zoneId: node.id,
      expectedAreaM2: 0.6 + 1.8 * workNorm,
      baseInfoGain: 0.35 + 0.55 * workNorm,
      newZoneValue: node.entered ? 0.55 * workNorm : 0.85,
      uncertaintyReduction: 0.25,
      uncertainty: 0.65,
      taskClosure: 0.50 * workNorm,
      expectedContacts: 2.0,
      confidence: 0.75,
      stageBonus: stage === 'revisit' ? 0.95 : 0.45,
    });
    zoneAdded++;
  }

  // 10. ReturnHome (ALWAYS generated and reserved in the 12 slots)
  const homeProposal: RawProposal = {
    action: 'ReturnHome',
    target: HOME,
    evidencePoint: null,
    route: homeEval.directRoute,
    returnMode: homeEval.mode,
    expectedAreaM2: 0,
    baseInfoGain: 0,
    newZoneValue: 0,
    uncertaintyReduction: 0,
    uncertainty: clamp01(1 - memory.localizationConfidence),
    taskClosure: 1.0,
    expectedContacts: 2.0,
    confidence: memory.localizationConfidence,
    stageBonus: stage === 'return' ? 1.0 : 0.0,
  };
  rawProposals.push(homeProposal);

  // --- Stage 2: Safety & budget gate BEFORE scoring (Section 4.4) ---
  const eligible: ScoredEntry[] = [];
  const filteredTraces: CandidateTrace[] = [...droppedBeforeScoring];
  let budgetDroppedCount = 0;
  let homeEntry: ScoredEntry | undefined;

  const visitLookup = (pt: Waypoint) => memory.visitCountAt(pt);

  for (const prop of rawProposals) {
    // 2a. Safety filter first: unsafe actions never enter scoring.
    if (!isSafeProposal(prop, costMap)) {
      filteredTraces.push(makeRejectedTrace(pose, prop.action, prop.target, 'unsafe', prop));
      continue;
    }

    // 2b. Compute physical travel geometry & swept-disk IG (read-only over grid)
    const pathWaypoints = prop.route && prop.route.waypoints.length > 0
      ? prop.route.waypoints
      : prop.approach
        ? [prop.approach, prop.target]
        : [prop.target];
    const distanceM = prop.route ? prop.route.cost * costMap.res : distance(pose, prop.target);
    const travelTimeS = prop.immediateContact
      ? 4.0
      : distanceM / params.nominalMappingSpeedMps + 1.5;

    // 2c. Return mandate & per-action budget gate before scoring (Section 3.6 & 4.4)
    let returnFromTargetUpperS: number | null = prop.action === 'ReturnHome' ? homeEval.upperS : null;
    if (prop.action !== 'ReturnHome') {
      if (mustReturnHome) {
        filteredTraces.push(makeRejectedTrace(pose, prop.action, prop.target, 'must-return', prop));
        continue;
      }

      if (useUnifiedHomePlan) {
        const quickDetourS =
          (distance(pose, prop.target) / HOME_ROUTE_PARAMS.effectiveLinearSpeedMps) *
          HOME_ROUTE_PARAMS.uncertaintyMultiplier;
        returnFromTargetUpperS = requiredReserveS + quickDetourS;

        if (travelTimeS + returnFromTargetUpperS > remainingS) {
          const targetPlan = buildHomeRoutePlan(
            {
              pose: { x: prop.target.x, y: prop.target.y, theta: direction(pose, prop.target) },
              costMap,
              grid,
              anchor: HOME,
              breadcrumbs: memory.trustedBreadcrumbs,
              confidence: memory.localizationConfidence,
              frameEpoch,
              builtAtMs: nowMs,
              planId: 0,
            },
            { legSearchNodeLimit: 6_000, attachSearchNodeLimit: 3_000 },
          );
          returnFromTargetUpperS = targetPlan.ok
            ? targetPlan.upperS
            : requiredReserveS + travelTimeS * HOME_ROUTE_PARAMS.uncertaintyMultiplier;
        }

        if (travelTimeS + returnFromTargetUpperS > remainingS) {
          budgetDroppedCount++;
          filteredTraces.push(
            makeRejectedTrace(pose, prop.action, prop.target, 'budget', prop, returnFromTargetUpperS),
          );
          continue;
        }
      }
    }

    // 2d. Swept-disk information gain (Section 4.3: count each cell ONCE, capped per block)
    const swept = prop.action === 'ReturnHome'
      ? { infoGain: 0, rawScore: 0, sweptCells: new Set<number>() as ReadonlySet<number>, uniqueUnknownCells: 0, sweptLengthM: 0 }
      : projectSweptDiskInfoGain(grid, pose, pathWaypoints, { visitCountAt: visitLookup });

    // Blend swept-disk observation gain with contact-discrimination / hypothesis info value
    const infoGain = prop.action === 'ReturnHome'
      ? 0
      : clamp01(0.55 * swept.infoGain + 0.45 * prop.baseInfoGain);

    // 2e. Normalized reproducible scoring (Section 4.4)
    const targetHomeDistM = distance(prop.target, HOME);
    const homeCostS = targetHomeDistM / params.returnConservativeSpeedMps;
    const attempts = memory.failedAttemptCount(prop.target, prop.action);
    const visits = memory.visitCountAt(prop.target);
    const novelty = clamp01(1 / (1 + 0.65 * visits + 0.9 * attempts));

    const pathGeom = computePathGeometry(pose, pathWaypoints);
    const turnsNorm = clamp01(pathGeom.turnRad / (2 * Math.PI));
    const timeNorm = clamp01(travelTimeS / params.normTravelTimeS);
    const contactRiskNorm = clamp01(prop.expectedContacts / params.normExpectedContacts);
    const repetitionNorm = clamp01(
      0.55 * clamp01(attempts / params.normAttempts) +
      0.45 * clamp01(visits / params.normVisits),
    );
    const extraHomeCostNorm = clamp01(
      Math.max(0, homeCostS - returnEtaS) / params.normHomeCostS,
    ) * (1 - 0.5 * reserveRatio);

    // Continuity combines stage alignment and low initial heading turn
    const continuity = clamp01(0.65 * prop.stageBonus + 0.35 * (1 - turnsNorm));

    // The swept disk ends at the short tangent target. A measured wall normal also
    // lets us continue sampling beyond it, with diminishing value on revisits.
    const traceOpportunity = prop.immediateContact && !memory.perimeterClosed ? novelty : 0;
    const benefit =
      weights.wInfo * (infoGain + traceOpportunity) +
      weights.wNewZone * clamp01(prop.newZoneValue) +
      weights.wUncertaintyRed * clamp01(prop.uncertaintyReduction) +
      weights.wContinuity * continuity +
      weights.wNovelty * novelty +
      weights.wTaskClosure * clamp01(prop.taskClosure);

    const cost =
      weights.wTime * timeNorm +
      weights.wContactRisk * contactRiskNorm +
      weights.wRepetition * repetitionNorm +
      weights.wExtraHomeCost * extraHomeCostNorm +
      weights.wTurns * turnsNorm;

    // Task hysteresis bonus when continuing active target while making progress (Section 4.4)
    const hysteresis =
      input.activeTarget &&
      input.activeTarget.makingProgress &&
      input.activeTarget.action === prop.action &&
      distance(input.activeTarget.target, prop.target) <= 0.35
        ? weights.hysteresisBonus
        : 0;

    let value = benefit - cost + hysteresis;

    // Modulate active localization actions by normalized Section 6.5 utility
    if (prop.localizationUtility !== undefined) {
      value += 0.30 * prop.localizationUtility;
    }

    if (prop.action === 'ReturnHome') {
      if (mustReturnHome) {
        value = 1.6;
      } else if (
        memory.perimeterClosed &&
        frontiers.length === 0 &&
        hypotheses.counts.openings === 0 &&
        memory.pendingZones.length === 0
      ) {
        value = 1.35;
      } else {
        value = 0.05 + 0.65 * Math.pow(1 - reserveRatio, 2);
      }
    }

    // Smooth monotonic mapping into (0, 1) with deterministic fixed center
    const heuristicScore = clamp01(1 / (1 + Math.exp(-3.4 * (value - 0.24))));

    const candidate: Phase10Candidate = {
      action: prop.action,
      actionIndex: ACTION_INDEX[prop.action],
      target: prop.target,
      approach: prop.approach,
      route: prop.route,
      side: prop.side,
      immediateContact: prop.immediateContact,
      returnMode: prop.returnMode,
      zoneId: prop.zoneId,
      referenceId: prop.referenceId,
      hypothesisId: prop.hypothesisId,
      distanceM,
      bearingRad: direction(pose, prop.target),
      expectedAreaM2: prop.expectedAreaM2,
      infoGain,
      uncertainty: clamp01(prop.uncertainty),
      travelTimeS,
      expectedContacts: prop.expectedContacts,
      homeCostS,
      attempts,
      visits,
      confidence: clamp01(prop.confidence),
      novelty,
      heuristicScore,
    };

    const entry: ScoredEntry = {
      candidate,
      evidencePoint: prop.evidencePoint,
      sweptCells: swept.sweptCells,
      returnFromTargetUpperS,
      preTruncRank: 0,
    };
    eligible.push(entry);
    if (prop.action === 'ReturnHome') homeEntry = entry;
  }

  // Deterministic pre-lookahead ranking
  eligible.sort((a, b) => compareCandidates(a.candidate, b.candidate));

  // --- Stage 3: Optional bounded depth-2 lookahead over top 3-4 finalists (Section 4.5) ---
  let lookaheadResult: LookaheadResult | undefined;
  const nonHomeCount = eligible.filter(e => e.candidate.action !== 'ReturnHome').length;
  if (useLookahead && !mustReturnHome && nonHomeCount >= 2) {
    const sweptMap = new Map<Phase10Candidate, ReadonlySet<number>>();
    for (const e of eligible) sweptMap.set(e.candidate, e.sweptCells);

    lookaheadResult = evaluateTwoStepLookahead(
      {
        pose,
        grid,
        costMap,
        candidates: eligible.map(e => e.candidate),
        remainingS,
        homeUpperS: homeEval.upperS,
        openingsById,
        candidateSweptCells: sweptMap,
        visitCountAt: visitLookup,
      },
      input.lookaheadOptions,
    );

    // Apply depth-2 scores cleanly without mutating the original candidate objects
    for (const e of eligible) {
      const score2 = lookaheadResult.scoresByCandidate.get(e.candidate);
      if (score2 !== undefined) {
        e.candidate = { ...e.candidate, heuristicScore: score2 };
      }
    }
    eligible.sort((a, b) => compareCandidates(a.candidate, b.candidate));
  }

  // Assign pre-truncation ranks after final scoring
  for (let rank = 0; rank < eligible.length; rank++) {
    eligible[rank]!.preTruncRank = rank;
  }

  // --- Stage 4: Diversity-preserving 12-slot selection (Section 4.2) ---
  // Always reserve 1 slot for ReturnHome; pick best reachable representative of each active
  // useful family first, then fill remaining slots by marginal value.
  const keptSet = new Set<ScoredEntry>();
  const keptEntries: ScoredEntry[] = [];

  if (homeEntry) {
    keptSet.add(homeEntry);
    keptEntries.push(homeEntry);
  }

  const nonHomeEligible = eligible.filter(e => e !== homeEntry);
  const seenFamilies = new Set<Phase10Action>();

  // Pass 1: best representative of each active useful family (no quota for empty families)
  for (const e of nonHomeEligible) {
    if (keptEntries.length >= PHASE10_CANDIDATE_SLOTS) break;
    if (seenFamilies.has(e.candidate.action)) continue;
    seenFamilies.add(e.candidate.action);
    keptSet.add(e);
    keptEntries.push(e);
  }

  // Pass 2: fill remaining slots up to 12 by marginal value (already sorted descending)
  for (const e of nonHomeEligible) {
    if (keptEntries.length >= PHASE10_CANDIDATE_SLOTS) break;
    if (keptSet.has(e)) continue;
    keptSet.add(e);
    keptEntries.push(e);
  }

  // Final deterministic ordering of the 12 slots by heuristicScore descending
  keptEntries.sort((a, b) => compareCandidates(a.candidate, b.candidate));
  const truncatedEntries = eligible.filter(e => !keptSet.has(e));

  const candidates = keptEntries.map(e => e.candidate);
  const evidencePoints: (EvidencePointMeta | null)[] = keptEntries.map((e, slot) => {
    const c = e.candidate;
    if (c.action === 'ReturnHome' || !e.evidencePoint) return null;
    const navTarget = c.action === 'InvestigateOpening' ? c.target : (c.approach ?? c.target);
    return {
      slot,
      navigationTarget: { x: navTarget.x, y: navTarget.y },
      evidencePoint: { x: e.evidencePoint.x, y: e.evidencePoint.y },
      action: c.action,
    };
  });

  const candidateTraces: CandidateTrace[] = [
    ...keptEntries.map((e, slot) => makeCandidateTrace(e.candidate, e.preTruncRank, slot, 'kept', e.returnFromTargetUpperS)),
    ...truncatedEntries.map(e => makeCandidateTrace(e.candidate, e.preTruncRank, null, 'truncated', e.returnFromTargetUpperS)),
    ...filteredTraces,
  ];

  const onlyHomeLeft = candidates.length === 1 && candidates[0]!.action === 'ReturnHome';
  const returnReason: string | null = manualReturn
    ? 'manual'
    : batteryLow
      ? 'battery-low'
      : mustReturnHome
        ? 'budget'
        : onlyHomeLeft
          ? (budgetDroppedCount > 0 ? 'budget-per-action' : 'no-alternative')
          : null;

  return {
    stage: onlyHomeLeft ? 'return' : stage,
    candidates,
    evidencePoints,
    frontiers,
    returnEtaS,
    remainingS,
    homeEtaRawS: homeEval.rawEtaS,
    homeEtaUpperS: homeEval.upperS,
    reserveS: remainingMarginS,
    reserveRatio,
    mustReturnHome,
    returnReason,
    homePlan: homeEval.homePlan,
    routeId: homeEval.routeId,
    routeMode: homeEval.routeMode,
    candidateTraces,
    lookahead: lookaheadResult,
  };
}

function evaluateReferenceUtility(
  ref: ReliableReference,
  pose: Readonly<Pose>,
  routeDistM: number,
  currentHomeEtaS: number,
  memory: SessionMemory,
  params: Phase10Params,
  calibration?: ConfidenceCalibrationState,
) {
  const approachTimeS = routeDistM / params.nominalMappingSpeedMps + 1.5;
  const pReach = clamp01(Math.exp(-routeDistM / 5.0));

  // Discount association probability when another same-kind reference sits close by (ratio-test intuition)
  let nearbySimilar = 0;
  for (const other of memory.reliableReferences) {
    if (other.id !== ref.id && other.kind === ref.kind && distance(other, ref) <= 0.85) {
      nearbySimilar++;
    }
  }
  const pCorrectAssoc = clamp01(ref.confidence * (0.75 + 0.05 * Math.min(5, ref.touches)) / (1 + 0.35 * nearbySimilar));

  const confDeficit = clamp01(1 - memory.localizationConfidence);
  const ageFactor = clamp01(memory.referenceAgeS / params.maxReferenceAgeS);
  const maxReductionM = ref.kind === 'corner' ? 0.35 : 0.22;
  const expectedErrorReductionM = maxReductionM * Math.max(confDeficit, 0.55 * ageFactor * confDeficit);

  const refHomeCostS = distance(ref, HOME) / params.returnConservativeSpeedMps;
  const homeDetourS = Math.max(0, refHomeCostS - currentHomeEtaS);
  const attempts = memory.failedAttemptCount(ref);

  return scoreActiveLocalizationCandidate(
    {
      landmarkId: ref.id,
      kind: ref.kind,
      pReach,
      pCorrectAssoc,
      expectedErrorReductionM,
      approachTimeS,
      repeatContacts: attempts + 1,
      homeDetourS,
      normalRad: ref.normalRad,
    },
    calibration,
  );
}

function evaluateReturnHome(
  pose: Readonly<Pose>,
  grid: ChunkedGrid,
  costMap: CostMap,
  memory: SessionMemory,
  nowMs: number,
  params: Phase10Params,
  useUnifiedHomePlan: boolean,
  frameEpoch: number,
  nextPlanId?: () => number,
  useZoneGraphRouting = true,
): HomeEvalResult {
  if (!useUnifiedHomePlan) {
    return evaluateReturnHomeLegacy(pose, costMap, memory, params);
  }

  // Wire ZoneGraph.planZoneRoute passage chains into HomeRoutePlan Route C (Section 5.6)
  const zoneRoutes = useZoneGraphRouting && memory.activeZoneId !== 0
    ? memory.planZoneRoutesTo(0, nowMs, costMap, pose, 2)
    : [];
  const graphPassageRoutes: Waypoint[][] = zoneRoutes
    .map(r => r.steps.map(s => ({ x: s.center.x, y: s.center.y })))
    .filter(chain => chain.length > 0);
  const portalWaypoints: Waypoint[] = memory.passageTracker
    .getPassages(frameEpoch)
    .filter(p => p.state !== 'rejected')
    .map(p => ({ x: p.center.x, y: p.center.y }));

  const homePlan = buildHomeRoutePlan({
    pose,
    costMap,
    grid,
    anchor: HOME,
    breadcrumbs: memory.trustedBreadcrumbs,
    portalWaypoints: portalWaypoints.length > 0 ? portalWaypoints : undefined,
    graphPassageRoutes: graphPassageRoutes.length > 0 ? graphPassageRoutes : undefined,
    confidence: memory.localizationConfidence,
    frameEpoch,
    builtAtMs: nowMs,
    planId: nextPlanId ? nextPlanId() : 1,
  });

  if (homePlan.ok) {
    const returnMode: ReturnRouteMode = homePlan.mode === 'trail' ? 'breadcrumbs' : 'direct';
    const singleLegRoute = homePlan.legs.length === 1 ? homePlan.legs[0]?.route : undefined;
    return {
      mode: returnMode,
      etaS: homePlan.expectedS,
      rawEtaS: homePlan.expectedS,
      upperS: homePlan.upperS,
      directRoute: singleLegRoute,
      homePlan,
      routeId: homePlan.id,
      routeMode: homePlan.mode,
    };
  }

  // Fallback when no verified or relaxed route was found: never claim straight-line is guaranteed
  const straightM = distance(pose, HOME);
  const fallbackEtaS = (straightM * params.returnDetourFactor) / params.returnConservativeSpeedMps + 8.0;
  const fallbackUpperS = fallbackEtaS * HOME_ROUTE_PARAMS.relaxedMultiplier + HOME_ROUTE_PARAMS.calibratedReserveS;
  return {
    mode: 'direct',
    etaS: fallbackEtaS,
    rawEtaS: null,
    upperS: fallbackUpperS,
    homePlan,
    routeId: null,
    routeMode: homePlan.reason,
  };
}

function evaluateReturnHomeLegacy(
  pose: Readonly<Pose>,
  costMap: CostMap,
  memory: SessionMemory,
  params: Phase10Params,
): HomeEvalResult {
  const straightM = distance(pose, HOME);
  if (straightM <= params.homeZoneRadiusM) {
    const etaS = 2.0;
    return {
      mode: 'direct',
      etaS,
      rawEtaS: etaS,
      upperS: etaS * 1.35 + params.returnReserveBufferS,
      routeId: null,
      routeMode: 'direct',
    };
  }

  const approachTargets: Waypoint[] = [
    HOME,
    { x: 0, y: 0.20 },
    { x: 0.20, y: 0 },
    { x: 0, y: -0.20 },
    { x: -0.20, y: 0 },
  ];
  let safeRoute: PlanSuccess | undefined;
  let anyRoute: PlanSuccess | undefined;
  for (const target of approachTargets) {
    if (!safeRoute) {
      const r = planRoute(costMap, routeStart(costMap, pose), target, { safeRoute: true });
      if (r.ok) safeRoute = r;
    }
    if (!anyRoute) {
      const r = planRoute(costMap, routeStart(costMap, pose), target, { safeRoute: false });
      if (r.ok) anyRoute = r;
    }
    if (safeRoute) break;
  }

  const breadcrumbs = memory.trustedBreadcrumbs;
  let breadcrumbDistM = 0;
  for (let i = 1; i < breadcrumbs.length; i++) {
    breadcrumbDistM += distance(breadcrumbs[i - 1]!, breadcrumbs[i]!);
  }
  const hasUsefulBreadcrumbs = breadcrumbs.length >= 3 && straightM >= 0.6;

  const useBreadcrumbs = hasUsefulBreadcrumbs && (
    !safeRoute ||
    (memory.localizationConfidence < params.lowConfidenceThreshold && breadcrumbDistM <= (safeRoute.cost * costMap.res) * 1.5)
  );

  if (useBreadcrumbs) {
    const lastCrumb = breadcrumbs[breadcrumbs.length - 1]!;
    const totalM = distance(pose, lastCrumb) + breadcrumbDistM;
    const etaS = totalM / params.returnConservativeSpeedMps + 6.0;
    return {
      mode: 'breadcrumbs',
      etaS,
      rawEtaS: etaS,
      upperS: etaS * 1.35 + params.returnReserveBufferS,
      directRoute: safeRoute ?? anyRoute,
      routeId: null,
      routeMode: 'breadcrumbs',
    };
  }

  const chosenRoute = safeRoute ?? anyRoute;
  const distM = chosenRoute ? chosenRoute.cost * costMap.res : straightM * params.returnDetourFactor;
  const etaS = distM / params.returnConservativeSpeedMps + 5.0;
  return {
    mode: 'direct',
    etaS,
    rawEtaS: etaS,
    upperS: etaS * 1.35 + params.returnReserveBufferS,
    directRoute: chosenRoute,
    routeId: null,
    routeMode: 'direct',
  };
}

function findPerimeterEndpoints(
  pose: Readonly<Pose>,
  grid: ChunkedGrid,
  costMap: CostMap,
  hypotheses: StructureHypotheses,
  memory: SessionMemory,
  nowMs: number,
): Array<{ endpoint: Waypoint; approach: Waypoint; side: WallFollowSide; segmentId: number; confidence: number }> {
  const results: Array<{ endpoint: Waypoint; approach: Waypoint; side: WallFollowSide; segmentId: number; confidence: number; score: number }> = [];
  for (const seg of hypotheses.wallSegments) {
    const ends: ReadonlyArray<{ pt: Waypoint; side: WallFollowSide }> = [
      { pt: { x: seg.x0, y: seg.y0 }, side: 'right' },
      { pt: { x: seg.x1, y: seg.y1 }, side: 'left' },
    ];
    for (const { pt, side } of ends) {
      if (memory.isCoolingDown(pt, 'TracePerimeter', nowMs)) continue;
      const ci = Math.floor(pt.x / grid.res);
      const cj = Math.floor(pt.y / grid.res);
      let unknown = 0;
      for (let dj = -3; dj <= 3; dj++) {
        for (let di = -3; di <= 3; di++) {
          if (Math.abs(grid.get(ci + di, cj + dj)) <= PLANNING_PARAMS.unknownMaxAbsL) unknown++;
        }
      }
      if (unknown < 4) continue;
      const approach = findStandoff(costMap, pt, seg.normalRad + Math.PI, 0.22);
      if (!approach) continue;
      const d = distance(pose, approach);
      results.push({
        endpoint: pt, approach, side, segmentId: seg.id, confidence: seg.confidence,
        score: unknown / (1 + d),
      });
    }
  }
  results.sort((a, b) => b.score - a.score || a.segmentId - b.segmentId);
  return results;
}

function selectReferences(
  memory: SessionMemory,
  pose: Readonly<Pose>,
  nowMs: number,
  preferOlder: boolean,
  maxCount: number,
): ReliableReference[] {
  // Home is an odometry origin, not a physical surface to touch.
  const refs = memory.reliableReferences.filter(r => r.touches >= 1 && r.kind !== 'home');
  const scored = refs.map(ref => {
    const d = distance(pose, ref);
    const ageS = Math.max(0, (nowMs - ref.lastVerifiedAtMs) / 1000);
    const score = preferOlder
      ? (ref.confidence * (1 + Math.min(3, ageS / 20))) / (1 + 0.5 * d)
      : (ref.confidence * (1 + 0.2 * Math.min(5, ref.touches))) / (1 + d);
    return { ref, score };
  });
  scored.sort((a, b) => b.score - a.score || a.ref.id - b.ref.id);
  return scored.slice(0, maxCount).map(s => s.ref);
}

function findStandoff(costMap: CostMap, anchor: Waypoint, headingRad: number, radiusM: number): Waypoint | undefined {
  for (let step = 0; step < 12; step++) {
    const offset = Math.ceil(step / 2) * (step % 2 === 0 ? 1 : -1) * (Math.PI / 8);
    const theta = headingRad + offset;
    const pt: Waypoint = { x: anchor.x + radiusM * Math.cos(theta), y: anchor.y + radiusM * Math.sin(theta) };
    const [i, j] = costMap.worldToCell(pt.x, pt.y);
    if (Number.isFinite(costMap.traversalCost(i, j))) return pt;
  }
  return undefined;
}

function findApproachAround(costMap: CostMap, anchor: Waypoint, pose: Waypoint, radiusM: number): Waypoint | undefined {
  return findStandoff(costMap, anchor, direction(anchor, pose), radiusM);
}

function nearestTraversable(costMap: CostMap, target: Waypoint, pose: Waypoint): Waypoint | undefined {
  const [ti, tj] = costMap.worldToCell(target.x, target.y);
  if (Number.isFinite(costMap.traversalCost(ti, tj))) return target;
  return findApproachAround(costMap, target, pose, costMap.res * 3);
}
