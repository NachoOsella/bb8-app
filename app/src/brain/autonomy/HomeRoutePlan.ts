import { wrapRad } from '../../shared/angles';
import { CHUNK_SIZE, type ChunkedGrid } from '../map/ChunkedGrid';
import type { Pose } from '../map/params';
import { planRoute, type CostMap, type PlanSuccess, type Waypoint } from '../planning';
import { direction, distance } from '../behaviors/motion';
import type { TrustedBreadcrumb } from './SessionMemory';
import { PHASE10_PARAMS } from './types';

const DEFAULT_HOME: Waypoint = { x: 0, y: 0 };
const DEFAULT_HOME_HEADING_RAD = Math.PI / 2;

export type ReturnLegSource = 'known' | 'trail' | 'graph' | 'relaxed' | 'approach';
export type HomePlanMode = 'known' | 'trail' | 'graph' | 'relaxed';

export type ReturnLeg = Readonly<{
  target: Waypoint;
  waypoints: readonly Waypoint[];
  lengthM: number;
  turnRad: number;
  unknownM: number;
  source: ReturnLegSource;
  /** Optional verified A* route reused directly by GoTo without duplicating search. */
  route?: PlanSuccess;
}>;

export type HomePlanFailure = Readonly<{
  ok: false;
  reason: 'unreachable' | 'search-limit' | 'stale-frame';
}>;

export type HomePlanSuccess = Readonly<{
  ok: true;
  id: number;
  epoch: number;
  builtAtMs: number;
  mode: HomePlanMode;
  approachTarget: Waypoint;
  legs: readonly ReturnLeg[];
  lengthM: number;
  turnRad: number;
  unknownM: number;
  expectedS: number;
  upperS: number;
  assumptions: readonly string[];
  /** Chunk revisions along traversed cells for optional staleness detection. */
  chunkRevisions?: ReadonlyArray<readonly [cx: number, cy: number, revision: number]>;
}>;

export type HomePlan = HomePlanFailure | HomePlanSuccess;

export type HomeRouteParams = Readonly<{
  homeZoneRadiusM: number;
  approachRadiusM: number;
  approachDirections: number;
  effectiveLinearSpeedMps: number;
  effectiveAngularSpeedRadPs: number;
  approachDurationS: number;
  uncertaintyMultiplier: number;
  lowConfidenceMultiplier: number;
  relaxedMultiplier: number;
  calibratedReserveS: number;
  lowConfidenceThreshold: number;
  maxShortcutAttempts: number;
  maxTrailGapM: number;
  maxTrailTimeGapMs: number;
  maxTrailBreadcrumbsBeforeWrap: number;
  minBreadcrumbConfidence: number;
  turnKeepRad: number;
  maxAttachCandidates: number;
  attachSearchNodeLimit: number;
  legSearchNodeLimit: number;
}>;

export const HOME_ROUTE_PARAMS: HomeRouteParams = {
  homeZoneRadiusM: PHASE10_PARAMS.homeZoneRadiusM,
  approachRadiusM: 0.20,
  approachDirections: 16,
  effectiveLinearSpeedMps: PHASE10_PARAMS.returnConservativeSpeedMps,
  effectiveAngularSpeedRadPs: Math.PI / 2,
  approachDurationS: 5.0,
  uncertaintyMultiplier: 1.35,
  lowConfidenceMultiplier: 1.55,
  relaxedMultiplier: 1.65,
  calibratedReserveS: PHASE10_PARAMS.returnReserveBufferS,
  lowConfidenceThreshold: PHASE10_PARAMS.lowConfidenceThreshold,
  maxShortcutAttempts: 8,
  maxTrailGapM: 0.65,
  maxTrailTimeGapMs: 12_000,
  maxTrailBreadcrumbsBeforeWrap: PHASE10_PARAMS.maxBreadcrumbs,
  minBreadcrumbConfidence: PHASE10_PARAMS.breadcrumbMinConfidence,
  turnKeepRad: (40 * Math.PI) / 180,
  maxAttachCandidates: 4,
  attachSearchNodeLimit: 6_000,
  legSearchNodeLimit: 12_000,
};

export type HomeRoutePlanInput = Readonly<{
  pose: Readonly<Pose>;
  costMap: CostMap;
  grid?: ChunkedGrid;
  anchor?: Waypoint;
  anchorHeadingRad?: number;
  breadcrumbs?: readonly TrustedBreadcrumb[];
  /** Optional portal / passage waypoints to preserve during trail pruning. */
  portalWaypoints?: readonly Waypoint[];
  /** Optional graph passage chains (Route C), ordered from current zone toward home. */
  graphPassageRoutes?: readonly (readonly Waypoint[])[];
  confidence?: number;
  frameEpoch?: number;
  expectedEpoch?: number;
  builtAtMs?: number;
  planId?: number;
  /** True when the caller knows the breadcrumb buffer wrapped past capacity. */
  breadcrumbsWrapped?: boolean;
}>;

type CandidateRoute = {
  mode: HomePlanMode;
  approachTarget: Waypoint;
  legs: ReturnLeg[];
  lengthM: number;
  turnRad: number;
  unknownM: number;
  expectedS: number;
  upperS: number;
  assumptions: string[];
};

const MODE_PRIORITY: Readonly<Record<HomePlanMode, number>> = {
  known: 0,
  graph: 1,
  trail: 2,
  relaxed: 3,
};

/**
 * Computes exact geometric length (m) and wrapped heading change (rad) over smoothed waypoints,
 * counting the starting pose exactly once.
 */
export function computePathGeometry(
  startPose: Readonly<Pose>,
  waypoints: readonly Waypoint[],
): { lengthM: number; turnRad: number } {
  let lengthM = 0;
  let turnRad = 0;
  let prev: Waypoint = { x: startPose.x, y: startPose.y };
  let prevHeading = startPose.theta;

  for (const wp of waypoints) {
    const dx = wp.x - prev.x;
    const dy = wp.y - prev.y;
    const seg = Math.hypot(dx, dy);
    if (seg <= 1e-4) continue;
    const heading = Math.atan2(dy, dx);
    turnRad += Math.abs(wrapRad(heading - prevHeading));
    lengthM += seg;
    prev = wp;
    prevHeading = heading;
  }

  return { lengthM, turnRad };
}

/**
 * Computes expected and upper-bound return ETA (seconds) from geometric path length and turns.
 */
export function computeGeometricEta(
  lengthM: number,
  turnRad: number,
  unknownM: number,
  mode: HomePlanMode,
  confidence: number,
  inHomeZone: boolean,
  params: HomeRouteParams,
): { expectedS: number; upperS: number; assumptions: string[] } {
  const assumptions: string[] = [];
  const approachS = inHomeZone ? 2.0 : params.approachDurationS;
  const linearS = lengthM / Math.max(0.05, params.effectiveLinearSpeedMps);
  const angularS = turnRad / Math.max(0.2, params.effectiveAngularSpeedRadPs);
  const expectedS = linearS + angularS + approachS;

  let mult = params.uncertaintyMultiplier;
  if (mode === 'relaxed' || unknownM > 0) {
    mult = Math.max(mult, params.relaxedMultiplier);
    assumptions.push('relaxed-unknown-cells-allowed', 'uncertain-eta');
  } else {
    assumptions.push('known-free-verified');
  }
  if (confidence < params.lowConfidenceThreshold) {
    const deficit = Math.max(0, params.lowConfidenceThreshold - confidence);
    mult = Math.max(mult, params.lowConfidenceMultiplier + 0.3 * deficit);
    assumptions.push('low-confidence-margin');
  }
  if (!inHomeZone) {
    assumptions.push('final-docking-required');
  }

  const unknownPenaltyS = unknownM > 0 ? (unknownM / Math.max(0.05, params.effectiveLinearSpeedMps)) * 0.4 : 0;
  const upperS = (expectedS + unknownPenaltyS) * mult + params.calibratedReserveS;
  return { expectedS, upperS, assumptions };
}

/**
 * Checks whether a straight line between two world points stays strictly within passable cells
 * of the inflated CostMap (and known free cells when `safeRoute` is true) with NO diagonal
 * corner-cutting across blocked or unknown cells.
 */
export function isLineClearStrict(
  costMap: CostMap,
  from: Waypoint,
  to: Waypoint,
  safeRoute: boolean,
): boolean {
  const startCell = costMap.worldToCell(from.x, from.y);
  const endCell = costMap.worldToCell(to.x, to.y);
  if (!startCell.every(Number.isSafeInteger) || !endCell.every(Number.isSafeInteger)) return false;

  const passable = (i: number, j: number): boolean => Number.isFinite(costMap.traversalCost(i, j, safeRoute));
  let [i, j] = startCell;
  const [endI, endJ] = endCell;
  const di = Math.sign(endI - i);
  const dj = Math.sign(endJ - j);
  const x = from.x / costMap.res;
  const y = from.y / costMap.res;
  const dx = to.x / costMap.res - x;
  const dy = to.y / costMap.res - y;
  const onVerticalEdge = dx === 0 && dy !== 0 && x === i;
  const onHorizontalEdge = dy === 0 && dx !== 0 && y === j;
  const maxSteps = Math.abs(endI - i) + Math.abs(endJ - j) + 4;

  for (let step = 0; step <= maxSteps; step++) {
    if (!passable(i, j)) return false;
    if (onVerticalEdge && !passable(i - 1, j)) return false;
    if (onHorizontalEdge && !passable(i, j - 1)) return false;
    if (i === endI && j === endJ) return true;

    const crossX = i === endI ? Infinity : (i + (di > 0 ? 1 : 0) - x) / dx;
    const crossY = j === endJ ? Infinity : (j + (dj > 0 ? 1 : 0) - y) / dy;

    if (Math.abs(crossX - crossY) <= 1e-6) {
      // Exact or near-corner crossing: both flanking cells must be passable to prevent corner cutting.
      if (!passable(i + di, j) || !passable(i, j + dj)) return false;
      i += di;
      j += dj;
    } else if (crossX < crossY) {
      i += di;
    } else {
      j += dj;
    }
  }
  return false;
}

/**
 * Returns true if any cell along the grid line between `from` and `to` is an actual blocked obstacle
 * (used to reject home approach points that sit on the wrong side of a wall from the anchor).
 */
function hasBlockedCellOnLine(costMap: CostMap, from: Waypoint, to: Waypoint): boolean {
  const startCell = costMap.worldToCell(from.x, from.y);
  const endCell = costMap.worldToCell(to.x, to.y);
  if (!startCell.every(Number.isSafeInteger) || !endCell.every(Number.isSafeInteger)) return true;

  const isBlocked = (i: number, j: number): boolean => costMap.cellKind(i, j) === 'blocked';
  let [i, j] = startCell;
  const [endI, endJ] = endCell;
  const di = Math.sign(endI - i);
  const dj = Math.sign(endJ - j);
  const x = from.x / costMap.res;
  const y = from.y / costMap.res;
  const dx = to.x / costMap.res - x;
  const dy = to.y / costMap.res - y;
  const maxSteps = Math.abs(endI - i) + Math.abs(endJ - j) + 4;

  for (let step = 0; step <= maxSteps; step++) {
    if (i === endI && j === endJ) return false;
    if (isBlocked(i, j)) return true;

    const crossX = i === endI ? Infinity : (i + (di > 0 ? 1 : 0) - x) / dx;
    const crossY = j === endJ ? Infinity : (j + (dj > 0 ? 1 : 0) - y) / dy;

    if (Math.abs(crossX - crossY) <= 1e-6) {
      if (isBlocked(i + di, j) || isBlocked(i, j + dj)) return true;
      i += di;
      j += dj;
    } else if (crossX < crossY) {
      i += di;
    } else {
      j += dj;
    }
  }
  return true;
}

/**
 * Estimates meters of unknown cells traversed along a waypoint polyline.
 */
function measureUnknownMeters(costMap: CostMap, start: Waypoint, waypoints: readonly Waypoint[]): number {
  let unknownM = 0;
  let prev = start;
  for (const wp of waypoints) {
    const segLen = distance(prev, wp);
    if (segLen <= 1e-4) continue;
    const steps = Math.max(1, Math.ceil(segLen / (costMap.res * 0.5)));
    let unknownSamples = 0;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const [ci, cj] = costMap.worldToCell(prev.x + (wp.x - prev.x) * t, prev.y + (wp.y - prev.y) * t);
      if (!Number.isFinite(costMap.traversalCost(ci, cj, true)) &&
          Number.isFinite(costMap.traversalCost(ci, cj, false))) {
        unknownSamples++;
      }
    }
    unknownM += segLen * (unknownSamples / (steps + 1));
    prev = wp;
  }
  return unknownM;
}

/**
 * Validates whether a planned return leg is still traversable from `from` under the current CostMap.
 */
export function isReturnLegValid(
  costMap: CostMap,
  from: Waypoint,
  leg: ReturnLeg,
): boolean {
  if (leg.source === 'approach') return true;
  const safeRoute = leg.source !== 'relaxed';
  const [ti, tj] = costMap.worldToCell(leg.target.x, leg.target.y);
  if (!Number.isFinite(costMap.traversalCost(ti, tj, safeRoute))) return false;

  const wps = leg.waypoints.length > 0 ? leg.waypoints : [leg.target];
  for (let k = 1; k < wps.length; k++) {
    if (!isLineClearStrict(costMap, wps[k - 1]!, wps[k]!, safeRoute)) return false;
  }
  const first = wps[0]!;
  if (isLineClearStrict(costMap, from, first, safeRoute)) return true;
  // Allow a short local A* reconnection if odometry jitter shifted `from` slightly off the leg start.
  const local = planRoute(costMap, from, first, { safeRoute, maxExpandedNodes: 2_000 });
  return local.ok;
}

/**
 * Builds an immutable, versioned, unified HomePlan evaluating candidate routes:
 * - Route A ('known'): A* through known free cells to a valid home approach point
 * - Route B ('trail'): Safe breadcrumb pruning preserving origin, portals, and major turns
 * - Route C ('graph'): Validated passage-chain legs when graph waypoints are provided
 * - Route D ('relaxed'): Fallback route permitting unknown cells, explicitly marked uncertain
 */
export function buildHomeRoutePlan(
  input: HomeRoutePlanInput,
  overrides?: Partial<HomeRouteParams>,
): HomePlan {
  const params: HomeRouteParams = overrides ? { ...HOME_ROUTE_PARAMS, ...overrides } : HOME_ROUTE_PARAMS;
  const epoch = input.frameEpoch ?? 0;
  if (input.expectedEpoch !== undefined && epoch !== input.expectedEpoch) {
    return { ok: false, reason: 'stale-frame' };
  }

  const { pose, costMap, grid } = input;
  const anchor = input.anchor ?? DEFAULT_HOME;
  const anchorHeadingRad = input.anchorHeadingRad ?? DEFAULT_HOME_HEADING_RAD;
  const confidence = input.confidence ?? 1;
  const builtAtMs = input.builtAtMs ?? 0;
  const id = input.planId ?? 1;

  // Fast path only when physically within home zone AND unobstructed line of sight to anchor
  const distToAnchor = distance(pose, anchor);
  if (
    distToAnchor <= params.homeZoneRadiusM &&
    !hasBlockedCellOnLine(costMap, pose, anchor) &&
    isLineClearStrict(costMap, pose, anchor, false)
  ) {
    const geom = computePathGeometry(pose, [anchor]);
    const eta = computeGeometricEta(geom.lengthM, geom.turnRad, 0, 'known', confidence, true, params);
    const leg: ReturnLeg = {
      target: { x: anchor.x, y: anchor.y },
      waypoints: [{ x: anchor.x, y: anchor.y }],
      lengthM: geom.lengthM,
      turnRad: geom.turnRad,
      unknownM: 0,
      source: 'approach',
    };
    return {
      ok: true,
      id,
      epoch,
      builtAtMs,
      mode: 'known',
      approachTarget: { x: anchor.x, y: anchor.y },
      legs: [leg],
      lengthM: geom.lengthM,
      turnRad: geom.turnRad,
      unknownM: 0,
      expectedS: eta.expectedS,
      upperS: eta.upperS,
      assumptions: [...eta.assumptions, 'already-in-home-zone'],
      chunkRevisions: collectChunkRevisions(grid, costMap, pose, [leg]),
    };
  }

  let sawSearchLimit = false;
  const markLimit = () => {
    sawSearchLimit = true;
  };

  const knownApproachTargets = selectApproachTargets(costMap, anchor, anchorHeadingRad, pose, params, true);

  // Route A: A* through known free cells to a valid home approach point
  const routeA = buildKnownRoute(pose, costMap, anchor, knownApproachTargets, confidence, params, markLimit);

  // Route B: Safe breadcrumb trail pruning (preserving origin, portal endpoints, major turns)
  const routeB = buildTrailRoute(
    pose,
    costMap,
    anchor,
    knownApproachTargets,
    input.breadcrumbs,
    input.portalWaypoints,
    Boolean(input.breadcrumbsWrapped),
    confidence,
    params,
    markLimit,
  );

  // Route C: Graph passage waypoints (when supplied)
  const routeC = buildGraphRoute(
    pose,
    costMap,
    anchor,
    knownApproachTargets,
    input.graphPassageRoutes,
    confidence,
    params,
    markLimit,
  );

  const verifiedCandidates = [routeA, routeB, routeC].filter((c): c is CandidateRoute => c !== undefined);

  if (verifiedCandidates.length > 0) {
    const chosen = selectBestVerifiedRoute(verifiedCandidates, confidence, params);
    return finalizePlan(id, epoch, builtAtMs, chosen, grid, costMap, pose);
  }

  // Route D: Relaxed fallback (unknown cells permitted, explicitly marked uncertain)
  const relaxedTargets = selectApproachTargets(costMap, anchor, anchorHeadingRad, pose, params, false);
  const routeD = buildRelaxedRoute(pose, costMap, anchor, relaxedTargets, confidence, params, markLimit);
  if (routeD) {
    return finalizePlan(id, epoch, builtAtMs, routeD, grid, costMap, pose);
  }

  return { ok: false, reason: sawSearchLimit ? 'search-limit' : 'unreachable' };
}

function finalizePlan(
  id: number,
  epoch: number,
  builtAtMs: number,
  candidate: CandidateRoute,
  grid: ChunkedGrid | undefined,
  costMap: CostMap,
  pose: Readonly<Pose>,
): HomePlanSuccess {
  return {
    ok: true,
    id,
    epoch,
    builtAtMs,
    mode: candidate.mode,
    approachTarget: { x: candidate.approachTarget.x, y: candidate.approachTarget.y },
    legs: candidate.legs,
    lengthM: candidate.lengthM,
    turnRad: candidate.turnRad,
    unknownM: candidate.unknownM,
    expectedS: candidate.expectedS,
    upperS: candidate.upperS,
    assumptions: candidate.assumptions,
    chunkRevisions: collectChunkRevisions(grid, costMap, pose, candidate.legs),
  };
}

function selectBestVerifiedRoute(
  candidates: readonly CandidateRoute[],
  confidence: number,
  params: HomeRouteParams,
): CandidateRoute {
  const sorted = [...candidates].sort(
    (a, b) => a.expectedS - b.expectedS || MODE_PRIORITY[a.mode] - MODE_PRIORITY[b.mode],
  );
  const fastest = sorted[0]!;
  // When localization confidence is degraded, prefer a verified trail route if reasonably competitive.
  if (confidence < params.lowConfidenceThreshold && fastest.mode !== 'trail') {
    const trail = sorted.find(c => c.mode === 'trail');
    if (trail && trail.expectedS <= fastest.expectedS * 1.25) {
      trail.assumptions.push('low-confidence-trail-preferred');
      return trail;
    }
  }
  return fastest;
}

/**
 * Generates valid passable approach points in the home zone without conflating approach arrival
 * with final docking. Tries exact anchor if passable, plus the 16-direction approach ring matching
 * ReturnHome.ts (ordered to explore opposite quadrants early when walls bisect the home zone).
 */
function selectApproachTargets(
  costMap: CostMap,
  anchor: Waypoint,
  anchorHeadingRad: number,
  pose: Readonly<Pose>,
  params: HomeRouteParams,
  safeRoute: boolean,
): Waypoint[] {
  const targets: Waypoint[] = [];
  const isPassable = (pt: Waypoint): boolean => {
    const [i, j] = costMap.worldToCell(pt.x, pt.y);
    return Number.isFinite(costMap.traversalCost(i, j, safeRoute)) && !hasBlockedCellOnLine(costMap, pt, anchor);
  };

  // Evaluate exact anchor first if it is not inflated against a wall
  if (isPassable(anchor)) {
    targets.push({ x: anchor.x, y: anchor.y });
  }

  // Evaluate approach ring at approachRadiusM (matching ReturnHome.ts), starting facing pose then canonical order
  const facingAngle = direction(anchor, pose);
  const facingPt: Waypoint = {
    x: anchor.x + params.approachRadiusM * Math.cos(facingAngle),
    y: anchor.y + params.approachRadiusM * Math.sin(facingAngle),
  };
  if (isPassable(facingPt)) {
    targets.push(facingPt);
  }

  const dirs = params.approachDirections;
  // Probe cardinal quadrants first (0, 8, 4, 12), then remaining alternating steps
  const ringOrder: number[] = [];
  const seenStep = new Set<number>();
  for (const s of [0, Math.floor(dirs / 2), Math.floor(dirs / 4), Math.floor((3 * dirs) / 4)]) {
    if (s >= 0 && s < dirs && !seenStep.has(s)) {
      seenStep.add(s);
      ringOrder.push(s);
    }
  }
  for (let step = 0; step < dirs; step++) {
    if (!seenStep.has(step)) {
      seenStep.add(step);
      ringOrder.push(step);
    }
  }

  for (const step of ringOrder) {
    const turn = Math.ceil(step / 2) * (step % 2 === 0 ? -1 : 1);
    const theta = anchorHeadingRad + (turn * 2 * Math.PI) / dirs;
    const pt: Waypoint = {
      x: anchor.x + params.approachRadiusM * Math.cos(theta),
      y: anchor.y + params.approachRadiusM * Math.sin(theta),
    };
    if (!isPassable(pt)) continue;
    if (targets.some(t => distance(t, pt) < 0.05)) continue;
    targets.push(pt);
  }

  // Fallback narrower/wider ring inside dock zone (0.12 m, 0.24 m) if 0.20 m ring was fully occluded
  if (targets.length === 0) {
    for (const radius of [0.12, 0.24]) {
      for (let step = 0; step < 8; step++) {
        const theta = anchorHeadingRad + (step * Math.PI) / 4;
        const pt: Waypoint = { x: anchor.x + radius * Math.cos(theta), y: anchor.y + radius * Math.sin(theta) };
        if (isPassable(pt)) targets.push(pt);
      }
      if (targets.length > 0) break;
    }
  }

  return targets;
}

/** Route A: A* through known free cells to a valid approach point. */
function buildKnownRoute(
  pose: Readonly<Pose>,
  costMap: CostMap,
  anchor: Waypoint,
  approachTargets: readonly Waypoint[],
  confidence: number,
  params: HomeRouteParams,
  onSearchLimit: () => void,
): CandidateRoute | undefined {
  let best: CandidateRoute | undefined;
  let attempts = 0;

  for (const target of approachTargets) {
    // Evaluate at most 4 passable approach points (or until we find a valid route plus 1 comparison)
    if (best && attempts >= 2) break;
    if (attempts >= 6) break;
    attempts++;

    const res = planRoute(costMap, pose, target, {
      safeRoute: true,
      maxExpandedNodes: params.legSearchNodeLimit,
    });
    if (!res.ok) {
      if (res.reason === 'node-limit') {
        onSearchLimit();
        break;
      }
      continue;
    }

    const waypoints = res.waypoints.map(wp => ({ x: wp.x, y: wp.y }));
    const geom = computePathGeometry(pose, waypoints);
    const eta = computeGeometricEta(geom.lengthM, geom.turnRad, 0, 'known', confidence, false, params);
    const assumptions = [...eta.assumptions];
    if (distance(target, anchor) > 0.02) assumptions.push('home-inflated-approach-ring');

    const leg: ReturnLeg = {
      target: { x: target.x, y: target.y },
      waypoints,
      lengthM: geom.lengthM,
      turnRad: geom.turnRad,
      unknownM: 0,
      source: 'known',
      route: res,
    };

    const candidate: CandidateRoute = {
      mode: 'known',
      approachTarget: target,
      legs: [leg],
      lengthM: geom.lengthM,
      turnRad: geom.turnRad,
      unknownM: 0,
      expectedS: eta.expectedS,
      upperS: eta.upperS,
      assumptions,
    };

    if (!best || candidate.expectedS < best.expectedS) {
      best = candidate;
    }
  }

  return best;
}

/** Route B: Safe breadcrumb trail pruning (Section 3.4). */
function buildTrailRoute(
  pose: Readonly<Pose>,
  costMap: CostMap,
  anchor: Waypoint,
  approachTargets: readonly Waypoint[],
  breadcrumbs: readonly TrustedBreadcrumb[] | undefined,
  portalWaypoints: readonly Waypoint[] | undefined,
  breadcrumbsWrapped: boolean,
  confidence: number,
  params: HomeRouteParams,
  onSearchLimit: () => void,
): CandidateRoute | undefined {
  if (!breadcrumbs || breadcrumbs.length < 2) return undefined;
  const approachTarget = approachTargets[0];
  if (!approachTarget) return undefined;

  const totalLen = breadcrumbs.length;
  const wrapped = breadcrumbsWrapped || totalLen >= params.maxTrailBreadcrumbsBeforeWrap;

  // Precompute cumulative trail distance from index 0 for attachment ranking
  const cumTrailM = new Float64Array(totalLen);
  for (let i = 1; i < totalLen; i++) {
    cumTrailM[i] = cumTrailM[i - 1]! + distance(breadcrumbs[i - 1]!, breadcrumbs[i]!);
  }

  // Select candidate attachment indices: always latest breadcrumb + best total-cost candidates
  // (reach estimate + remaining trail distance), avoiding picking only the nearest Euclidean point.
  const attachIndices = selectTrailAttachments(pose, breadcrumbs, cumTrailM, params);
  let best: CandidateRoute | undefined;

  for (const attachIdx of attachIndices) {
    const built = evaluateTrailFromAttachment(
      pose,
      costMap,
      anchor,
      approachTarget,
      breadcrumbs,
      attachIdx,
      portalWaypoints,
      wrapped,
      confidence,
      params,
      onSearchLimit,
    );
    if (!built) continue;
    if (!best || built.expectedS < best.expectedS) {
      best = built;
    }
  }

  return best;
}

function selectTrailAttachments(
  pose: Readonly<Pose>,
  breadcrumbs: readonly TrustedBreadcrumb[],
  cumTrailM: Float64Array,
  params: HomeRouteParams,
): number[] {
  const n = breadcrumbs.length;
  const scored: Array<{ idx: number; estCostM: number; reachM: number }> = [];
  for (let i = 1; i < n; i++) {
    const reachM = distance(pose, breadcrumbs[i]!);
    // Estimate total cost: reaching breadcrumb + following trail back to origin
    const estCostM = reachM + cumTrailM[i]!;
    scored.push({ idx: i, estCostM, reachM });
  }
  scored.sort((a, b) => a.estCostM - b.estCostM || a.reachM - b.reachM || b.idx - a.idx);

  const chosen: number[] = [];
  const addUnique = (idx: number) => {
    if (idx < 1 || idx >= n) return;
    if (chosen.some(c => Math.abs(c - idx) < 2)) return;
    chosen.push(idx);
  };

  // Always consider the most recent breadcrumb plus diverse low-total-cost attachments
  addUnique(n - 1);
  for (const s of scored) {
    if (chosen.length >= params.maxAttachCandidates) break;
    addUnique(s.idx);
  }
  return chosen;
}

function isSuspiciousTrailGap(
  older: TrustedBreadcrumb,
  newer: TrustedBreadcrumb,
  olderIndex: number,
  totalLen: number,
  wrapped: boolean,
  params: HomeRouteParams,
): boolean {
  if (olderIndex === 0 && wrapped) return true;
  const euclid = distance(older, newer);
  if (euclid > params.maxTrailGapM) return true;
  const travelDelta = newer.distanceFromStartM - older.distanceFromStartM;
  if (Number.isFinite(travelDelta) && travelDelta > params.maxTrailGapM * 1.5) return true;
  const dtMs = newer.tMs - older.tMs;
  if (Number.isFinite(dtMs) && dtMs > params.maxTrailTimeGapMs) return true;
  if (older.confidence < params.minBreadcrumbConfidence || newer.confidence < params.minBreadcrumbConfidence) {
    return true;
  }
  return false;
}

function evaluateTrailFromAttachment(
  pose: Readonly<Pose>,
  costMap: CostMap,
  anchor: Waypoint,
  approachTarget: Waypoint,
  breadcrumbs: readonly TrustedBreadcrumb[],
  attachIdx: number,
  portalWaypoints: readonly Waypoint[] | undefined,
  wrapped: boolean,
  confidence: number,
  params: HomeRouteParams,
  onSearchLimit: () => void,
): CandidateRoute | undefined {
  // 1. Validate reachability from current pose to attachment breadcrumb (NEVER jump through walls!)
  const attachPt: Waypoint = { x: breadcrumbs[attachIdx]!.x, y: breadcrumbs[attachIdx]!.y };
  let reachWaypoints: Waypoint[] = [];
  let reachRoute: PlanSuccess | undefined;

  if (distance(pose, attachPt) > 0.05) {
    if (isLineClearStrict(costMap, pose, attachPt, true)) {
      reachWaypoints = [attachPt];
    } else {
      const r = planRoute(costMap, pose, attachPt, {
        safeRoute: true,
        maxExpandedNodes: params.attachSearchNodeLimit,
      });
      if (!r.ok) {
        if (r.reason === 'node-limit') onSearchLimit();
        return undefined;
      }
      reachRoute = r;
      reachWaypoints = r.waypoints.map(wp => ({ x: wp.x, y: wp.y }));
    }
  }

  // 2. Build reverse trail sequence from attachIdx down to index 0 (ending at approachTarget)
  const revCrumbs: TrustedBreadcrumb[] = [];
  const revOrigIdx: number[] = [];
  for (let i = attachIdx; i >= 0; i--) {
    revCrumbs.push(breadcrumbs[i]!);
    revOrigIdx.push(i);
  }
  const revPts: Waypoint[] = revCrumbs.map(c => ({ x: c.x, y: c.y }));
  // Preserve origin by targeting the verified approach point in the home zone
  revPts[revPts.length - 1] = { x: approachTarget.x, y: approachTarget.y };

  // 3. Identify mandatory anchors: attachment, origin, portal endpoints (both sides), major turns, gap boundaries
  const mandatory = new Set<number>([0, revPts.length - 1]);

  // Mark portal endpoints (both sides of each confirmed portal)
  if (portalWaypoints && portalWaypoints.length > 0) {
    for (const portal of portalWaypoints) {
      let bestIdx = -1;
      let bestD = 0.40;
      for (let k = 0; k < revPts.length; k++) {
        const d = distance(revPts[k]!, portal);
        if (d <= bestD) {
          bestD = d;
          bestIdx = k;
        }
      }
      if (bestIdx >= 0) {
        mandatory.add(bestIdx);
        if (bestIdx > 0) mandatory.add(bestIdx - 1);
        if (bestIdx + 1 < revPts.length) mandatory.add(bestIdx + 1);
      }
    }
  }

  // Mark major turns
  for (let k = 1; k < revPts.length - 1; k++) {
    const d1 = distance(revPts[k - 1]!, revPts[k]!);
    const d2 = distance(revPts[k]!, revPts[k + 1]!);
    if (d1 <= 0.04 || d2 <= 0.04) continue;
    const turn = Math.abs(wrapRad(direction(revPts[k - 1]!, revPts[k]!) - direction(revPts[k]!, revPts[k + 1]!)));
    if (turn >= params.turnKeepRad) {
      mandatory.add(k);
    }
  }

  // Mark gap boundaries so gaps are explicitly validated and never assumed connected
  let hadGap = false;
  for (let k = 0; k < revCrumbs.length - 1; k++) {
    // revCrumbs[k] is newer, revCrumbs[k + 1] is older
    const olderIdx = revOrigIdx[k + 1]!;
    if (isSuspiciousTrailGap(revCrumbs[k + 1]!, revCrumbs[k]!, olderIdx, breadcrumbs.length, wrapped, params)) {
      hadGap = true;
      mandatory.add(k);
      mandatory.add(k + 1);
    }
  }

  const anchors = Array.from(mandatory).sort((a, b) => a - b);

  // 4. Bounded safe shortcut pruning within each span between consecutive mandatory anchors
  let shortcutAttempts = 0;
  let shortcutsAccepted = 0;
  const prunedIndices: number[] = [0];

  for (let a = 0; a < anchors.length - 1; a++) {
    const spanStart = anchors[a]!;
    const spanEnd = anchors[a + 1]!;
    let cur = spanStart;

    while (cur < spanEnd) {
      if (spanEnd - cur === 1) {
        prunedIndices.push(spanEnd);
        cur = spanEnd;
        break;
      }

      let jumped = false;
      let jumpTarget = spanEnd;
      while (jumpTarget > cur + 1 && shortcutAttempts < params.maxShortcutAttempts) {
        shortcutAttempts++;
        if (isLineClearStrict(costMap, revPts[cur]!, revPts[jumpTarget]!, true)) {
          prunedIndices.push(jumpTarget);
          cur = jumpTarget;
          shortcutsAccepted++;
          jumped = true;
          break;
        }
        jumpTarget = Math.floor((cur + jumpTarget) / 2);
      }

      if (!jumped) {
        cur = cur + 1;
        prunedIndices.push(cur);
      }
    }
  }

  // 5. Validate EVERY segment in the pruned trail through inflated CostMap + known cells
  // Never assume consecutive breadcrumbs are free just because they are adjacent in the buffer!
  const legs: ReturnLeg[] = [];
  let cursorPose: Pose = { x: pose.x, y: pose.y, theta: pose.theta };

  if (reachWaypoints.length > 0) {
    const g = computePathGeometry(cursorPose, reachWaypoints);
    const target = reachWaypoints[reachWaypoints.length - 1]!;
    legs.push({
      target,
      waypoints: reachWaypoints,
      lengthM: g.lengthM,
      turnRad: g.turnRad,
      unknownM: 0,
      source: 'trail',
      route: reachRoute,
    });
    cursorPose = advancePoseAlong(cursorPose, reachWaypoints);
  }

  // Group validated segments between mandatory indices into executable legs
  let currentLegWps: Waypoint[] = [];
  let currentLegRoute: PlanSuccess | undefined;

  const flushLeg = (target: Waypoint) => {
    if (currentLegWps.length === 0) return;
    const g = computePathGeometry(cursorPose, currentLegWps);
    legs.push({
      target: { x: target.x, y: target.y },
      waypoints: currentLegWps,
      lengthM: g.lengthM,
      turnRad: g.turnRad,
      unknownM: 0,
      source: 'trail',
      route: currentLegRoute,
    });
    cursorPose = advancePoseAlong(cursorPose, currentLegWps);
    currentLegWps = [];
    currentLegRoute = undefined;
  };

  for (let k = 0; k < prunedIndices.length - 1; k++) {
    const idxA = prunedIndices[k]!;
    const idxB = prunedIndices[k + 1]!;
    const fromPt = revPts[idxA]!;
    const toPt = revPts[idxB]!;

    if (distance(fromPt, toPt) <= 1e-3) {
      if (mandatory.has(idxB) && currentLegWps.length > 0) flushLeg(toPt);
      continue;
    }

    if (isLineClearStrict(costMap, fromPt, toPt, true)) {
      currentLegWps.push({ x: toPt.x, y: toPt.y });
      currentLegRoute = undefined;
    } else {
      // Original or gap step is not directly line-clear -> must be validated by safe A*
      const bridge = planRoute(costMap, fromPt, toPt, {
        safeRoute: true,
        maxExpandedNodes: params.attachSearchNodeLimit,
      });
      if (!bridge.ok) {
        if (bridge.reason === 'node-limit') onSearchLimit();
        return undefined;
      }
      for (const wp of bridge.waypoints) {
        currentLegWps.push({ x: wp.x, y: wp.y });
      }
      currentLegRoute = currentLegWps.length === bridge.waypoints.length ? bridge : undefined;
    }

    if (mandatory.has(idxB) && currentLegWps.length > 0) {
      flushLeg(toPt);
    }
  }
  if (currentLegWps.length > 0) {
    flushLeg(currentLegWps[currentLegWps.length - 1]!);
  }
  if (legs.length === 0) return undefined;

  const allWaypoints = legs.flatMap(l => l.waypoints);
  const totalGeom = computePathGeometry(pose, allWaypoints);
  const eta = computeGeometricEta(totalGeom.lengthM, totalGeom.turnRad, 0, 'trail', confidence, false, params);
  const assumptions = [...eta.assumptions, 'trail-pruned'];
  if (shortcutsAccepted > 0) assumptions.push('trail-shortcuts-validated');
  if (hadGap) assumptions.push('trail-gaps-verified');
  if (distance(approachTarget, anchor) > 0.02) assumptions.push('home-inflated-approach-ring');

  return {
    mode: 'trail',
    approachTarget,
    legs,
    lengthM: totalGeom.lengthM,
    turnRad: totalGeom.turnRad,
    unknownM: 0,
    expectedS: eta.expectedS,
    upperS: eta.upperS,
    assumptions,
  };
}

/** Route C: Graph passage waypoints validated leg-by-leg with visibility / safe A*. */
function buildGraphRoute(
  pose: Readonly<Pose>,
  costMap: CostMap,
  anchor: Waypoint,
  approachTargets: readonly Waypoint[],
  graphPassageRoutes: readonly (readonly Waypoint[])[] | undefined,
  confidence: number,
  params: HomeRouteParams,
  onSearchLimit: () => void,
): CandidateRoute | undefined {
  if (!graphPassageRoutes || graphPassageRoutes.length === 0) return undefined;
  const approachTarget = approachTargets[0];
  if (!approachTarget) return undefined;

  let best: CandidateRoute | undefined;

  for (const chain of graphPassageRoutes) {
    if (chain.length === 0) continue;
    const nodes: Waypoint[] = [];
    for (const wp of chain) {
      if (distance(pose, wp) <= 0.12) continue;
      if (distance(wp, approachTarget) <= 0.12) continue;
      nodes.push({ x: wp.x, y: wp.y });
    }
    nodes.push({ x: approachTarget.x, y: approachTarget.y });

    const legs: ReturnLeg[] = [];
    let cursor: Pose = { x: pose.x, y: pose.y, theta: pose.theta };
    let valid = true;

    for (const target of nodes) {
      if (distance(cursor, target) <= 0.04) continue;
      let waypoints: Waypoint[];
      let route: PlanSuccess | undefined;

      if (isLineClearStrict(costMap, cursor, target, true)) {
        waypoints = [{ x: target.x, y: target.y }];
      } else {
        const res = planRoute(costMap, cursor, target, {
          safeRoute: true,
          maxExpandedNodes: params.legSearchNodeLimit,
        });
        if (!res.ok) {
          if (res.reason === 'node-limit') onSearchLimit();
          valid = false;
          break;
        }
        route = res;
        waypoints = res.waypoints.map(wp => ({ x: wp.x, y: wp.y }));
      }

      const geom = computePathGeometry(cursor, waypoints);
      legs.push({
        target: { x: target.x, y: target.y },
        waypoints,
        lengthM: geom.lengthM,
        turnRad: geom.turnRad,
        unknownM: 0,
        source: 'graph',
        route,
      });
      cursor = advancePoseAlong(cursor, waypoints);
    }

    if (!valid || legs.length === 0) continue;
    const allWaypoints = legs.flatMap(l => l.waypoints);
    const totalGeom = computePathGeometry(pose, allWaypoints);
    const eta = computeGeometricEta(totalGeom.lengthM, totalGeom.turnRad, 0, 'graph', confidence, false, params);
    const assumptions = [...eta.assumptions, 'graph-passages-validated'];
    if (distance(approachTarget, anchor) > 0.02) assumptions.push('home-inflated-approach-ring');

    const candidate: CandidateRoute = {
      mode: 'graph',
      approachTarget,
      legs,
      lengthM: totalGeom.lengthM,
      turnRad: totalGeom.turnRad,
      unknownM: 0,
      expectedS: eta.expectedS,
      upperS: eta.upperS,
      assumptions,
    };

    if (!best || candidate.expectedS < best.expectedS) {
      best = candidate;
    }
  }

  return best;
}

/** Route D: Relaxed fallback (permits unknown cells; explicitly flagged uncertain). */
function buildRelaxedRoute(
  pose: Readonly<Pose>,
  costMap: CostMap,
  anchor: Waypoint,
  approachTargets: readonly Waypoint[],
  confidence: number,
  params: HomeRouteParams,
  onSearchLimit: () => void,
): CandidateRoute | undefined {
  let best: CandidateRoute | undefined;
  let attempts = 0;

  for (const target of approachTargets) {
    if (best && attempts >= 2) break;
    if (attempts >= 6) break;
    attempts++;

    const res = planRoute(costMap, pose, target, {
      safeRoute: false,
      maxExpandedNodes: params.legSearchNodeLimit,
    });
    if (!res.ok) {
      if (res.reason === 'node-limit') {
        onSearchLimit();
        break;
      }
      continue;
    }

    const waypoints = res.waypoints.map(wp => ({ x: wp.x, y: wp.y }));
    const geom = computePathGeometry(pose, waypoints);
    const unknownM = measureUnknownMeters(costMap, pose, waypoints);
    const eta = computeGeometricEta(geom.lengthM, geom.turnRad, unknownM, 'relaxed', confidence, false, params);
    const assumptions = [...eta.assumptions];
    if (distance(target, anchor) > 0.02) assumptions.push('home-inflated-approach-ring');

    const leg: ReturnLeg = {
      target: { x: target.x, y: target.y },
      waypoints,
      lengthM: geom.lengthM,
      turnRad: geom.turnRad,
      unknownM,
      source: 'relaxed',
      route: res,
    };

    const candidate: CandidateRoute = {
      mode: 'relaxed',
      approachTarget: target,
      legs: [leg],
      lengthM: geom.lengthM,
      turnRad: geom.turnRad,
      unknownM,
      expectedS: eta.expectedS,
      upperS: eta.upperS,
      assumptions,
    };

    if (!best || candidate.expectedS < best.expectedS) {
      best = candidate;
    }
  }

  return best;
}

function advancePoseAlong(start: Readonly<Pose>, waypoints: readonly Waypoint[]): Pose {
  let x = start.x;
  let y = start.y;
  let theta = start.theta;
  for (const wp of waypoints) {
    const dx = wp.x - x;
    const dy = wp.y - y;
    if (Math.hypot(dx, dy) > 1e-4) {
      theta = Math.atan2(dy, dx);
      x = wp.x;
      y = wp.y;
    }
  }
  return { x, y, theta };
}

function collectChunkRevisions(
  grid: ChunkedGrid | undefined,
  costMap: CostMap,
  pose: Readonly<Pose>,
  legs: readonly ReturnLeg[],
): ReadonlyArray<readonly [cx: number, cy: number, revision: number]> | undefined {
  if (!grid) return undefined;
  const seen = new Map<string, readonly [number, number, number]>();
  const touch = (pt: Waypoint) => {
    const [ci, cj] = costMap.worldToCell(pt.x, pt.y);
    const cx = Math.floor(ci / CHUNK_SIZE);
    const cy = Math.floor(cj / CHUNK_SIZE);
    const key = `${cx},${cy}`;
    if (!seen.has(key)) {
      seen.set(key, [cx, cy, grid.chunkRevision(cx, cy) ?? 0]);
    }
  };
  touch(pose);
  for (const leg of legs) {
    for (const wp of leg.waypoints) touch(wp);
  }
  return Array.from(seen.values());
}
