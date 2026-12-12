import type { ChunkedGrid } from '../../../../app/src/brain/map/ChunkedGrid';
import type { Pose } from '../../../../app/src/brain/map/params';
import {
  FrontierBlacklist,
  FrontierTracker,
  PLANNING_PARAMS,
  planRoute,
  type CostMap,
  type PlanSuccess,
  type Waypoint,
} from '../../../../app/src/brain/planning';
import { direction, distance } from '../../../../app/src/brain/behaviors/motion';
import { frontierOptions } from '../../../../app/src/brain/behaviors/RlExplore';
import { chooseWallFollowSide } from '../../../../app/src/brain/behaviors/WallFollow';
import type { WallFollowSide } from '../../../../app/src/brain/behaviors/types';
import type { SessionMemory } from './SessionMemory';
import type { StructureHypotheses } from './StructureHypotheses';
import {
  clamp01,
  PHASE10_ACTIONS,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_PARAMS,
  type Phase10Action,
  type Phase10Candidate,
  type Phase10Params,
  type Phase10Stage,
  type ReturnRouteMode,
} from './types';

const HOME: Waypoint = { x: 0, y: 0 };
const ACTION_INDEX: Readonly<Record<Phase10Action, number>> = Object.fromEntries(
  PHASE10_ACTIONS.map((name, idx) => [name, idx]),
) as Record<Phase10Action, number>;

export type CandidatePlanInput = Readonly<{
  pose: Readonly<Pose>;
  grid: ChunkedGrid;
  costMap: CostMap;
  nowMs: number;
  budgetMs: number;
  batteryLow: boolean;
  atContact: boolean;
  impactDirRad: number;
  memory: SessionMemory;
  hypotheses: StructureHypotheses;
  tracker: FrontierTracker;
  blacklist: FrontierBlacklist;
}>;

export type CandidatePlanOutput = Readonly<{
  stage: Phase10Stage;
  candidates: readonly Phase10Candidate[];
  frontiers: readonly Waypoint[];
  returnEtaS: number;
  reserveRatio: number;
  mustReturnHome: boolean;
}>;

/**
 * Generates up to 12 concrete, valid, reachable Phase 10 candidates and ranks them deterministically
 * using information gain, uncertainty, travel time, expected new area, expected contacts, prior attempts,
 * visits, return-home detour cost, stage priority, and conservative remaining budget.
 */
export function planPhase10Candidates(
  input: CandidatePlanInput,
  params: Phase10Params = PHASE10_PARAMS,
): CandidatePlanOutput {
  const { pose, grid, costMap, nowMs, budgetMs, batteryLow, atContact, impactDirRad, memory, hypotheses, tracker, blacklist } = input;
  costMap.sync(grid);
  tracker.sync(grid);

  const { options } = frontierOptions(tracker.segments, grid, costMap, pose, blacklist, nowMs);
  const frontiers = options.map(o => o.target);
  memory.updateZoneCompletion(frontiers);
  hypotheses.sync(grid, memory, frontiers, nowMs);

  // Conservative return-home ETA and remaining budget reserve
  const homeEval = evaluateReturnHome(pose, costMap, memory, params);
  const returnEtaS = homeEval.etaS;
  const elapsedS = memory.elapsedMs / 1000;
  const budgetS = Math.max(30, budgetMs / 1000);
  const requiredReserveS = returnEtaS * 1.35 + params.returnReserveBufferS;
  const remainingMarginS = budgetS - elapsedS - requiredReserveS;
  const reserveRatio = batteryLow ? 0 : clamp01(remainingMarginS / Math.max(1, budgetS - params.returnReserveBufferS));
  const mustReturnHome = batteryLow || remainingMarginS <= 0;

  // Determine current multi-stage autonomy phase
  const needsLocalization = memory.localizationConfidence < params.lowConfidenceThreshold ||
    (memory.referenceAgeS >= params.maxReferenceAgeS && memory.traveledDistanceM >= params.closeLoopMinTravelM);
  const stage: Phase10Stage = mustReturnHome
    ? 'return'
    : needsLocalization
      ? 'localization'
      : !memory.perimeterClosed
        ? 'perimeter'
        : memory.pendingZones.length > 0
          ? 'revisit'
          : 'interior';

  const raw: Phase10Candidate[] = [];
  const usedTargets: { action: Phase10Action; target: Waypoint }[] = [];

  const pushUnique = (candidate: Phase10Candidate | undefined): void => {
    if (!candidate) return;
    const duplicate = usedTargets.some(
      u => u.action === candidate.action && distance(u.target, candidate.target) <= 0.25,
    );
    if (duplicate) return;
    usedTargets.push({ action: candidate.action, target: candidate.target });
    raw.push(candidate);
  };

  const scoreAndBuild = (spec: {
    action: Phase10Action;
    target: Waypoint;
    approach?: Waypoint;
    route?: PlanSuccess;
    side?: WallFollowSide;
    immediateContact?: boolean;
    returnMode?: ReturnRouteMode;
    zoneId?: number;
    referenceId?: number;
    hypothesisId?: number;
    expectedAreaM2: number;
    infoGain: number;
    uncertainty: number;
    expectedContacts: number;
    confidence: number;
    stageBonus: number;
  }): Phase10Candidate => {
    const distanceM = spec.route ? spec.route.cost * costMap.res : distance(pose, spec.target);
    const travelTimeS = spec.immediateContact
      ? 4.0
      : distanceM / params.nominalMappingSpeedMps + 1.5;
    const targetHomeDistM = distance(spec.target, HOME);
    const homeCostS = targetHomeDistM / params.returnConservativeSpeedMps;
    const attempts = memory.failedAttemptCount(spec.target, spec.action);
    const visits = memory.visitCountAt(spec.target);
    const novelty = clamp01(1 / (1 + 0.65 * visits + 0.9 * attempts));

    // Deterministic weighted utility combining all criteria, squashed into [0, 1]
    const areaTerm = clamp01(spec.expectedAreaM2 / params.normExpectedAreaM2);
    const timePenalty = clamp01(travelTimeS / params.normTravelTimeS);
    const contactPenalty = clamp01(spec.expectedContacts / params.normExpectedContacts);
    const homePenalty = clamp01(homeCostS / params.normHomeCostS) * (1 - 0.5 * reserveRatio);
    const attemptPenalty = clamp01(attempts / params.normAttempts);
    const visitPenalty = clamp01(visits / params.normVisits);

    let utility =
      0.34 * clamp01(spec.infoGain) +
      0.16 * areaTerm +
      0.12 * clamp01(spec.uncertainty) +
      0.12 * novelty +
      0.24 * spec.stageBonus -
      0.18 * timePenalty -
      0.10 * contactPenalty -
      0.10 * homePenalty -
      0.22 * attemptPenalty -
      0.10 * visitPenalty;

    if (spec.action === 'ReturnHome') {
      if (mustReturnHome) utility = 1.6;
      else if (memory.perimeterClosed && frontiers.length === 0 &&
          hypotheses.counts.openings === 0 && memory.pendingZones.length === 0) {
        utility = 1.35;
      } else {
        utility = 0.08 + 0.65 * Math.pow(1 - reserveRatio, 2);
      }
    } else if (mustReturnHome) {
      utility -= 0.75;
    }

    // Smooth monotonic mapping into (0, 1) with deterministic bounds
    const heuristicScore = clamp01(1 / (1 + Math.exp(-3.2 * (utility - 0.28))));

    return {
      action: spec.action,
      actionIndex: ACTION_INDEX[spec.action],
      target: spec.target,
      approach: spec.approach,
      route: spec.route,
      side: spec.side,
      immediateContact: spec.immediateContact,
      returnMode: spec.returnMode,
      zoneId: spec.zoneId,
      referenceId: spec.referenceId,
      hypothesisId: spec.hypothesisId,
      distanceM,
      bearingRad: direction(pose, spec.target),
      expectedAreaM2: spec.expectedAreaM2,
      infoGain: clamp01(spec.infoGain),
      uncertainty: clamp01(spec.uncertainty),
      travelTimeS,
      expectedContacts: spec.expectedContacts,
      homeCostS,
      attempts,
      visits,
      confidence: clamp01(spec.confidence),
      novelty,
      heuristicScore,
    };
  };

  // 1. TracePerimeter (doc 22a sawtooth trace: immediate if at wall, else route to untraced wall endpoint or perimeter frontier)
  if (atContact) {
    const side: WallFollowSide = chooseWallFollowSide(pose, impactDirRad, frontiers);
    const awaySign = side === 'left' ? -1 : 1;
    const tangent = impactDirRad + awaySign * (Math.PI / 2);
    const lookTarget: Waypoint = { x: pose.x + 0.6 * Math.cos(tangent), y: pose.y + 0.6 * Math.sin(tangent) };
    if (!memory.isCoolingDown(pose, 'TracePerimeter', nowMs)) {
      pushUnique(scoreAndBuild({
        action: 'TracePerimeter',
        target: lookTarget,
        side,
        immediateContact: true,
        expectedAreaM2: memory.perimeterClosed ? 0.45 : 1.4,
        infoGain: memory.perimeterClosed ? 0.35 : 0.88,
        uncertainty: 0.45,
        expectedContacts: 4.5,
        confidence: 0.85,
        stageBonus: stage === 'perimeter' ? 1.0 : 0.3,
      }));
    }
  } else {
    // Find best wall endpoint adjacent to unknown space to resume perimeter sawtooth trace
    const wallTargets = findPerimeterEndpoints(pose, grid, costMap, hypotheses, memory, nowMs);
    for (const wt of wallTargets.slice(0, 2)) {
      const route = planRoute(costMap, pose, wt.approach);
      if (!route.ok) continue;
      pushUnique(scoreAndBuild({
        action: 'TracePerimeter',
        target: wt.endpoint,
        approach: wt.approach,
        route,
        side: wt.side,
        hypothesisId: wt.segmentId,
        expectedAreaM2: memory.perimeterClosed ? 0.5 : 1.25,
        infoGain: memory.perimeterClosed ? 0.35 : 0.82,
        uncertainty: 0.50,
        expectedContacts: 4.0,
        confidence: wt.confidence,
        stageBonus: stage === 'perimeter' ? 0.92 : 0.25,
      }));
    }
  }

  // 2. InvestigateOpening (doorways / gaps into unexplored connected zones)
  const untraversedOpenings = hypotheses.openingHypotheses
    .filter(o => !o.traversed && !memory.isCoolingDown(o.throughPoint, 'InvestigateOpening', nowMs))
    .sort((a, b) => b.widthM - a.widthM || distance(pose, a) - distance(pose, b));
  let openingCandidates = 0;
  for (const opening of untraversedOpenings.slice(0, 8)) {
    if (openingCandidates >= 2) break;
    const depth = distance(opening, opening.throughPoint);
    if (depth <= 0.12) continue;
    const nx = (opening.throughPoint.x - opening.x) / depth;
    const ny = (opening.throughPoint.y - opening.y) / depth;
    if ((pose.x - opening.x) * nx + (pose.y - opening.y) * ny > 0) continue;
    // Move beyond the opening plane. A route to the lip cannot confirm a crossing.
    const probes = [0, -0.1, 0.1, -0.2, 0.2]
      .filter(offset => Math.abs(offset) < opening.widthM / 2)
      .map(offset => ({ x: opening.throughPoint.x - offset * ny, y: opening.throughPoint.y + offset * nx }));
    let target: Waypoint | undefined;
    let route: ReturnType<typeof planRoute> | undefined;
    for (const point of probes) {
      const attempt = planRoute(costMap, pose, point);
      if (!attempt.ok) continue;
      target = point;
      route = attempt;
      break;
    }
    if (!target || !route?.ok) continue;
    pushUnique(scoreAndBuild({
      action: 'InvestigateOpening',
      target,
      route,
      hypothesisId: opening.id,
      expectedAreaM2: 2.2,
      infoGain: 0.90,
      uncertainty: 0.72,
      expectedContacts: 2.0,
      confidence: opening.confidence,
      stageBonus: stage === 'revisit' ? 0.95 : stage === 'interior' ? 0.78 : 0.55,
    }));
    openingCandidates++;
  }

  // 3. ConfirmCorner (unconfirmed orthogonal wall intersections)
  const unconfirmedCorners = hypotheses.cornerHypotheses
    .filter(c => !c.confirmed && !memory.isCoolingDown(c, 'ConfirmCorner', nowMs))
    .sort((a, b) => distance(pose, a) - distance(pose, b));
  for (const corner of unconfirmedCorners.slice(0, 1)) {
    const standoff = findStandoff(costMap, corner, corner.bisectorRad, 0.24);
    if (!standoff) continue;
    const route = planRoute(costMap, pose, standoff);
    if (!route.ok) continue;
    pushUnique(scoreAndBuild({
      action: 'ConfirmCorner',
      target: corner,
      approach: standoff,
      route,
      hypothesisId: corner.id,
      expectedAreaM2: 0.35,
      infoGain: 0.55,
      uncertainty: 0.75,
      expectedContacts: 2.0,
      confidence: corner.confidence,
      stageBonus: stage === 'perimeter' ? 0.72 : 0.40,
    }));
  }

  // 4. BridgeWallGap (collinear wall segments with unknown gap between them)
  const validGaps = hypotheses.wallGaps
    .filter(g => !memory.isCoolingDown(g, 'BridgeWallGap', nowMs))
    .sort((a, b) => distance(pose, a) - distance(pose, b));
  for (const gap of validGaps.slice(0, 1)) {
    const standoff = findStandoff(costMap, gap, gap.normalRad + Math.PI, 0.24);
    if (!standoff) continue;
    const route = planRoute(costMap, pose, standoff);
    if (!route.ok) continue;
    pushUnique(scoreAndBuild({
      action: 'BridgeWallGap',
      target: gap,
      approach: standoff,
      route,
      hypothesisId: gap.id,
      expectedAreaM2: 0.65,
      infoGain: 0.68,
      uncertainty: 0.65,
      expectedContacts: 2.5,
      confidence: gap.confidence,
      stageBonus: stage === 'perimeter' ? 0.80 : 0.45,
    }));
  }

  // 5. ExploreInterior (deep frontiers into unknown space)
  const rankedFrontiers = [...options]
    .filter(o => !memory.isCoolingDown(o.target, 'ExploreInterior', nowMs))
    .sort((a, b) => (Number(b.deep) - Number(a.deep)) || b.gain - a.gain || a.distance - b.distance);
  let interiorAdded = 0;
  for (const f of rankedFrontiers) {
    if (interiorAdded >= 3) break;
    const route = planRoute(costMap, pose, f.target);
    if (!route.ok) continue;
    const areaM2 = Math.min(3.5, Math.max(0.25, f.size * grid.res * f.steps * grid.res * 2.5));
    const gainNorm = clamp01(Math.log1p(f.gain) / Math.log1p(1200));
    pushUnique(scoreAndBuild({
      action: 'ExploreInterior',
      target: f.target,
      route,
      expectedAreaM2: areaM2,
      infoGain: Math.max(0.35, gainNorm),
      uncertainty: f.deep ? 0.70 : 0.45,
      expectedContacts: 1.5,
      confidence: 0.80,
      stageBonus: stage === 'interior' ? 0.95 : stage === 'perimeter' ? 0.52 : 0.60,
    }));
    interiorAdded++;
  }

  // 6. InspectObstacle (compact isolated obstacle with unknown cells around it)
  const uninspectedObs = hypotheses.isolatedObstacles
    .filter(o => !o.inspected && !memory.isCoolingDown(o, 'InspectObstacle', nowMs))
    .sort((a, b) => b.unknownNeighborCount - a.unknownNeighborCount || distance(pose, a) - distance(pose, b));
  for (const obs of uninspectedObs.slice(0, 1)) {
    const approach = findApproachAround(costMap, obs, pose, obs.radiusM + 0.16);
    if (!approach) continue;
    const route = planRoute(costMap, pose, approach);
    if (!route.ok) continue;
    pushUnique(scoreAndBuild({
      action: 'InspectObstacle',
      target: obs,
      approach,
      route,
      side: 'left',
      hypothesisId: obs.id,
      expectedAreaM2: 0.60,
      infoGain: 0.62,
      uncertainty: 0.60,
      expectedContacts: 3.0,
      confidence: 0.72,
      stageBonus: stage === 'interior' ? 0.78 : 0.35,
    }));
  }

  // 7. CloseLoop (revisit an older reliable reference after traveling far enough)
  if (memory.distanceSinceReferenceM >= params.closeLoopMinTravelM) {
    const loopRef = selectReference(memory, pose, nowMs, true);
    if (loopRef && !memory.isCoolingDown(loopRef, 'CloseLoop', nowMs)) {
      const approach = findApproachAround(costMap, loopRef, pose, 0.22);
      if (approach) {
        const route = planRoute(costMap, pose, approach);
        if (route.ok) {
          pushUnique(scoreAndBuild({
            action: 'CloseLoop',
            target: loopRef,
            approach,
            route,
            referenceId: loopRef.id,
            expectedAreaM2: 0.10,
            infoGain: clamp01(0.30 + 0.55 * (1 - memory.localizationConfidence)),
            uncertainty: clamp01(1 - memory.localizationConfidence),
            expectedContacts: 1.0,
            confidence: loopRef.confidence,
            stageBonus: stage === 'localization' ? 0.82 : 0.55,
          }));
        }
      }
    }
  }

  // 8. RecoverLocalization (active localization touch on nearest reliable reference)
  if (needsLocalization || memory.localizationConfidence < params.recoveredConfidenceThreshold) {
    const ref = selectReference(memory, pose, nowMs, false);
    if (ref && !memory.isCoolingDown(ref, 'RecoverLocalization', nowMs)) {
      const approach = findApproachAround(costMap, ref, pose, 0.22);
      if (approach) {
        const route = planRoute(costMap, pose, approach);
        if (route.ok) {
          pushUnique(scoreAndBuild({
            action: 'RecoverLocalization',
            target: ref,
            approach,
            route,
            referenceId: ref.id,
            expectedAreaM2: 0.05,
            infoGain: clamp01(0.40 + 0.60 * (1 - memory.localizationConfidence)),
            uncertainty: clamp01(1 - memory.localizationConfidence),
            expectedContacts: 1.0,
            confidence: ref.confidence,
            stageBonus: stage === 'localization' ? 1.05 : 0.45,
          }));
        }
      }
    }
  }

  // 9. ReturnToZone (revisit pending/incomplete connected zones)
  const pending = [...memory.pendingZones]
    .filter(z => !memory.isCoolingDown(z.anchor, 'ReturnToZone', nowMs))
    .sort((a, b) => b.frontierCount - a.frontierCount || distance(pose, a.anchor) - distance(pose, b.anchor));
  for (const zone of pending.slice(0, 1)) {
    const via = memory.passagesTo(zone.id).find(point => distance(point, pose) > .25);
    const target = nearestTraversable(costMap, via ?? zone.anchor, pose);
    if (!target) continue;
    const route = planRoute(costMap, pose, target);
    if (!route.ok) continue;
    pushUnique(scoreAndBuild({
      action: 'ReturnToZone',
      target,
      route,
      zoneId: zone.id,
      expectedAreaM2: 1.8,
      infoGain: 0.80,
      uncertainty: 0.65,
      expectedContacts: 2.0,
      confidence: 0.75,
      stageBonus: stage === 'revisit' ? 0.98 : 0.50,
    }));
  }

  // 10. ReturnHome (always valid & reachable: direct safe route vs trusted reverse breadcrumbs)
  pushUnique(scoreAndBuild({
    action: 'ReturnHome',
    target: HOME,
    route: homeEval.directRoute,
    returnMode: homeEval.mode,
    expectedAreaM2: 0,
    infoGain: 0,
    uncertainty: clamp01(1 - memory.localizationConfidence),
    expectedContacts: 2.0,
    confidence: memory.localizationConfidence,
    stageBonus: stage === 'return' ? 1.1 : 0.0,
  }));

  // Stable deterministic sort: heuristicScore desc, actionIndex asc, target x/y asc
  raw.sort((a, b) =>
    (b.heuristicScore - a.heuristicScore) ||
    (a.actionIndex - b.actionIndex) ||
    (a.target.x - b.target.x) ||
    (a.target.y - b.target.y),
  );

  // Budget exhaustion is a constraint even if the learned policy prefers another slot.
  const home = raw.find(c => c.action === 'ReturnHome')!;
  const candidates = mustReturnHome ? [home] : raw.slice(0, PHASE10_CANDIDATE_SLOTS);
  if (!candidates.includes(home)) candidates[PHASE10_CANDIDATE_SLOTS - 1] = home;
  return { stage, candidates, frontiers, returnEtaS, reserveRatio, mustReturnHome };
}

function evaluateReturnHome(
  pose: Readonly<Pose>,
  costMap: CostMap,
  memory: SessionMemory,
  params: Phase10Params,
): { mode: ReturnRouteMode; etaS: number; directRoute?: PlanSuccess } {
  const straightM = distance(pose, HOME);
  if (straightM <= params.homeZoneRadiusM) {
    return { mode: 'direct', etaS: 2.0 };
  }

  // Try direct safe route (known free cells only) first, then relaxed A*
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
      const r = planRoute(costMap, pose, target, { safeRoute: true });
      if (r.ok) safeRoute = r;
    }
    if (!anyRoute) {
      const r = planRoute(costMap, pose, target, { safeRoute: false });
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

  // Prefer reverse trusted breadcrumbs when direct safe route is unavailable or localization confidence is degraded
  const useBreadcrumbs = hasUsefulBreadcrumbs && (
    !safeRoute ||
    (memory.localizationConfidence < params.lowConfidenceThreshold && breadcrumbDistM <= (safeRoute.cost * costMap.res) * 1.5)
  );

  if (useBreadcrumbs) {
    const lastCrumb = breadcrumbs[breadcrumbs.length - 1]!;
    const totalM = distance(pose, lastCrumb) + breadcrumbDistM;
    return {
      mode: 'breadcrumbs',
      etaS: totalM / params.returnConservativeSpeedMps + 6.0,
      directRoute: safeRoute ?? anyRoute,
    };
  }

  const chosenRoute = safeRoute ?? anyRoute;
  const distM = chosenRoute ? chosenRoute.cost * costMap.res : straightM * params.returnDetourFactor;
  return {
    mode: 'direct',
    etaS: distM / params.returnConservativeSpeedMps + 5.0,
    directRoute: chosenRoute,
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
      // Check if unknown cells exist near this endpoint (worth extending the perimeter)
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

function selectReference(
  memory: SessionMemory,
  pose: Readonly<Pose>,
  nowMs: number,
  preferOlder: boolean,
) {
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
  return scored[0]?.ref;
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
