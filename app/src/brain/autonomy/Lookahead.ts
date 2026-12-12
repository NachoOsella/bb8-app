import type { ChunkedGrid } from '../map/ChunkedGrid';
import { MAP_PARAMS, type Pose } from '../map/params';
import { PLANNING_PARAMS, type CostMap, type Waypoint } from '../planning';
import { distance } from '../behaviors/motion';
import { clamp01, PHASE10_PARAMS, type Phase10Action, type Phase10Candidate } from './types';

// Packed integer cell key for zero-allocation deterministic cell deduplication (|i|, |j| < 32768).
const PACK_OFFSET = 1 << 15;
const PACK_SPAN = 1 << 16;

export function packGridCell(i: number, j: number): number {
  return (i + PACK_OFFSET) * PACK_SPAN + (j + PACK_OFFSET);
}

/** Options controlling contact-robot swept-disk information gain (Section 4.3). */
export type SweptDiskOptions = Readonly<{
  /** Robot disk radius plus contact margin (m; defaults to MAP_PARAMS.rRobot + 0.03). */
  diskRadiusM?: number;
  /** Maximum path distance projected for swept information gain (m; default 2.5). */
  maxSweepLengthM?: number;
  /** Cap on raw information gain accumulated per spatial block (0.5 m) to avoid resolution inflation. */
  perBlockCap?: number;
  /** Spatial block size (m; default 0.50). */
  blockSizeM?: number;
  /** Physical normalization scale for mapping raw gain into [0, 1] (default 14.0). */
  normGainScale?: number;
  /** Optional cell set to exclude (prevents double-counting cells already swept by step 1). */
  excludeCells?: ReadonlySet<number>;
  /** Optional visit-count lookup for per-cell novelty weighting without mutating memory. */
  visitCountAt?: (point: Waypoint) => number;
}>;

export type SweptDiskInfoGain = Readonly<{
  /** Normalized information gain in [0, 1]. */
  infoGain: number;
  /** Raw capped information gain before physical normalization. */
  rawScore: number;
  /** Packed grid cells swept by the projected robot disk (read-only set). */
  sweptCells: ReadonlySet<number>;
  /** Count of unique unknown-band cells touched by the projected disk. */
  uniqueUnknownCells: number;
  /** Total path length projected (m). */
  sweptLengthM: number;
}>;

const DEFAULT_DISK_RADIUS_M = MAP_PARAMS.rRobot + 0.03;
const DEFAULT_MAX_SWEEP_LENGTH_M = 2.5;
const DEFAULT_BLOCK_SIZE_M = 0.50;
const DEFAULT_PER_BLOCK_CAP = 4.0;
const DEFAULT_NORM_GAIN_SCALE = 14.0;

/**
 * Three-band cell uncertainty from observed log-odds (Section 4.3):
 * - Unknown band: |L| <= unknownMaxAbsL -> 1.0
 * - Mixed/uncertain band: |L| <= 0.70 -> 0.45
 * - Confirmed free/occupied: |L| > 0.70 -> 0.05
 */
export function cellUncertaintyBand(logOdds: number): number {
  const absL = Math.abs(logOdds);
  if (absL <= PLANNING_PARAMS.unknownMaxAbsL) return 1.0;
  if (absL <= 0.70) return 0.45;
  return 0.05;
}

/**
 * Projects the robot disk along a candidate's tentative path segments in read-only mode
 * over `ChunkedGrid`, accumulating `uncertainty * pathSurvival * novelty` ONCE per unique cell
 * and capping credit per 0.5 m block so correlated cells / resolution changes cannot inflate gain.
 */
export function projectSweptDiskInfoGain(
  grid: ChunkedGrid,
  startPose: Readonly<Pose>,
  waypoints: readonly Waypoint[],
  options: SweptDiskOptions = {},
): SweptDiskInfoGain {
  const res = grid.res;
  const diskRadiusM = options.diskRadiusM ?? DEFAULT_DISK_RADIUS_M;
  const maxSweepLengthM = options.maxSweepLengthM ?? DEFAULT_MAX_SWEEP_LENGTH_M;
  const blockSizeM = options.blockSizeM ?? DEFAULT_BLOCK_SIZE_M;
  const perBlockCap = options.perBlockCap ?? DEFAULT_PER_BLOCK_CAP;
  const normScale = options.normGainScale ?? DEFAULT_NORM_GAIN_SCALE;
  const excludeCells = options.excludeCells;
  const visitCountAt = options.visitCountAt;

  const cellRadius = Math.max(1, Math.ceil(diskRadiusM / res));
  const radiusSqCells = (diskRadiusM / res) ** 2 + 1e-6;
  const stepM = Math.max(res * 0.75, 0.03);

  const sweptCells = new Set<number>();
  const blockAccum = new Map<number, number>();
  let rawScore = 0;
  let uniqueUnknownCells = 0;
  let traveledM = 0;

  // Build ordered sample points along polyline up to maxSweepLengthM
  let prev: Waypoint = { x: startPose.x, y: startPose.y };
  const pts: Waypoint[] = waypoints.length > 0 ? [...waypoints] : [{ x: startPose.x, y: startPose.y }];

  const sampleDiskAt = (wx: number, wy: number, cumDistM: number): void => {
    const ci = Math.floor(wx / res);
    const cj = Math.floor(wy / res);
    const baseSurvival = Math.max(0.15, Math.exp(-0.28 * cumDistM));
    const visits = visitCountAt ? visitCountAt({ x: wx, y: wy }) : 0;
    const novelty = 1 / (1 + 0.5 * Math.max(0, visits));

    for (let dj = -cellRadius; dj <= cellRadius; dj++) {
      for (let di = -cellRadius; di <= cellRadius; di++) {
        if (di * di + dj * dj > radiusSqCells) continue;
        const ni = ci + di;
        const nj = cj + dj;
        const key = packGridCell(ni, nj);
        if (sweptCells.has(key)) continue;
        sweptCells.add(key);
        if (excludeCells?.has(key)) continue;

        const l = grid.get(ni, nj);
        const uncertainty = cellUncertaintyBand(l);
        if (Math.abs(l) <= PLANNING_PARAMS.unknownMaxAbsL) {
          uniqueUnknownCells++;
        }
        // Slightly discount survival if an occupied cell lies directly at this disk cell
        const localSurvival = l > MAP_PARAMS.tauOcc ? baseSurvival * 0.65 : baseSurvival;
        const contrib = uncertainty * localSurvival * novelty;
        if (contrib <= 0) continue;

        const bi = Math.floor((ni * res) / blockSizeM);
        const bj = Math.floor((nj * res) / blockSizeM);
        const blockKey = packGridCell(bi, bj);
        const prevBlock = blockAccum.get(blockKey) ?? 0;
        const allowed = Math.max(0, perBlockCap - prevBlock);
        if (allowed <= 0) continue;
        const added = Math.min(contrib, allowed);
        blockAccum.set(blockKey, prevBlock + added);
        rawScore += added;
      }
    }
  };

  for (const wp of pts) {
    const segLen = distance(prev, wp);
    if (segLen <= 1e-4) {
      sampleDiskAt(wp.x, wp.y, traveledM);
      continue;
    }
    const remainingBudgetM = maxSweepLengthM - traveledM;
    if (remainingBudgetM <= 0) break;
    const effectiveLen = Math.min(segLen, remainingBudgetM);
    const steps = Math.max(1, Math.ceil(effectiveLen / stepM));
    for (let s = 1; s <= steps; s++) {
      const frac = (s / steps) * (effectiveLen / segLen);
      const wx = prev.x + (wp.x - prev.x) * frac;
      const wy = prev.y + (wp.y - prev.y) * frac;
      sampleDiskAt(wx, wy, traveledM + (s / steps) * effectiveLen);
    }
    traveledM += effectiveLen;
    prev = wp;
    if (traveledM >= maxSweepLengthM) break;
  }

  return {
    infoGain: clamp01(rawScore / Math.max(1, normScale)),
    rawScore,
    sweptCells,
    uniqueUnknownCells,
    sweptLengthM: traveledM,
  };
}

/** Configuration for bounded deterministic depth-2 lookahead (Section 4.5). */
export type LookaheadOptions = Readonly<{
  /** Number of top non-ReturnHome finalists to evaluate (default 4, clamped to [1, 4]). */
  maxFinalists?: number;
  /** Maximum step-2 follow-up candidates considered per finalist (default 8). */
  maxSecondStepCandidates?: number;
  /** Hard deterministic expansion cap across the entire lookahead pass (default 32). */
  maxExpansions?: number;
  /** Discount factor for expected step-2 value (default 0.45). */
  discount?: number;
  /** Weight of model uncertainty penalty term (default 0.08). */
  modelUncertaintyPenaltyWeight?: number;
  /** Conservative prior probability that an opening is passable when neutral (default 0.45). */
  doorwayBasePassableProb?: number;
  /** Conservative prior probability that an opening is blocked when neutral (default 0.30). */
  doorwayBaseBlockedProb?: number;
  /** Maximum swept length (m) projected for each candidate (default 2.5). */
  maxSweepLengthM?: number;
}>;

export const DEFAULT_LOOKAHEAD_OPTIONS: Required<LookaheadOptions> = {
  maxFinalists: 4,
  maxSecondStepCandidates: 8,
  maxExpansions: 32,
  discount: 0.45,
  modelUncertaintyPenaltyWeight: 0.08,
  doorwayBasePassableProb: 0.45,
  doorwayBaseBlockedProb: 0.30,
  maxSweepLengthM: 2.5,
};

export type OpeningLookaheadInfo = Readonly<{
  widthM: number;
  confidence: number;
  throughPoint: Waypoint;
  center: Waypoint;
}>;

export type LookaheadInput = Readonly<{
  pose: Readonly<Pose>;
  grid: ChunkedGrid;
  costMap: CostMap;
  /** Eligible ranked candidates (sorted descending by step-1 score). */
  candidates: readonly Phase10Candidate[];
  /** Remaining mission budget in seconds. */
  remainingS: number;
  /** Current conservative return-home upper bound in seconds. */
  homeUpperS: number;
  /** Optional opening metadata keyed by hypothesisId for 3-outcome doorway projection. */
  openingsById?: ReadonlyMap<number, OpeningLookaheadInfo>;
  /** Optional precomputed step-1 swept cell sets (avoids duplicate disk projection). */
  candidateSweptCells?: ReadonlyMap<Phase10Candidate, ReadonlySet<number>>;
  /** Optional visit-count lookup for step-2 novelty without mutating SessionMemory. */
  visitCountAt?: (point: Waypoint) => number;
}>;

export type DoorwayOutcomeValues = Readonly<{
  pPassable: number;
  pBlocked: number;
  pUncertain: number;
  valPassable: number;
  valBlocked: number;
  valUncertain: number;
}>;

export type LookaheadEntry = Readonly<{
  candidate: Phase10Candidate;
  score1: number;
  score2: number;
  expectedStep2: number;
  uncertaintyPenalty: number;
  bestFollowUpAction: Phase10Action | null;
  doorwayOutcomes?: DoorwayOutcomeValues;
}>;

export type LookaheadResult = Readonly<{
  entries: readonly LookaheadEntry[];
  expansionsUsed: number;
  scoresByCandidate: ReadonlyMap<Phase10Candidate, number>;
}>;

function candidateWaypoints(c: Phase10Candidate): readonly Waypoint[] {
  if (c.route && c.route.waypoints.length > 0) return c.route.waypoints;
  if (c.approach) return [c.approach, c.target];
  return [c.target];
}

function doorwayOutcomeProbabilities(
  candidate: Phase10Candidate,
  opening: OpeningLookaheadInfo | undefined,
  opts: Required<LookaheadOptions>,
): { pPassable: number; pBlocked: number; pUncertain: number } {
  // Conservative baseline priors modulated deterministically by width, confidence, and prior failures.
  const conf = clamp01(opening?.confidence ?? candidate.confidence);
  const widthFactor = opening ? clamp01((opening.widthM - 0.25) / 0.70) : 0.4;
  const failBoost = clamp01(candidate.attempts / 3);

  let pPassable = opts.doorwayBasePassableProb * (0.65 + 0.55 * conf) * (0.7 + 0.5 * widthFactor) * (1 - 0.55 * failBoost);
  let pBlocked = opts.doorwayBaseBlockedProb * (0.8 + 0.9 * failBoost) * (1.15 - 0.35 * widthFactor);
  let pUncertain = Math.max(0.10, (1 - opts.doorwayBasePassableProb - opts.doorwayBaseBlockedProb) * (1.25 - 0.6 * conf));

  const sum = pPassable + pBlocked + pUncertain;
  if (sum <= 1e-6) {
    return { pPassable: 0.4, pBlocked: 0.35, pUncertain: 0.25 };
  }
  pPassable /= sum;
  pBlocked /= sum;
  pUncertain /= sum;
  return { pPassable, pBlocked, pUncertain };
}

/**
 * Computes bounded deterministic depth-2 lookahead over the top 3-4 non-ReturnHome finalists
 * strictly from information already known to the robot, WITHOUT mutating `ChunkedGrid` or `CostMap`.
 *
 * Implements Section 4.5:
 *   valor2(a) = valor1(a) + (1 - valor1(a)) * discount * sum_s P(s | a) * bestFeasibleValue(s) - modelUncertaintyPenalty
 *
 * - For doorway actions (`InvestigateOpening`, `BridgeWallGap`), evaluates the 3 explicit outcomes:
 *   (1) passable -> unlocks new frontiers beyond the opening without double-counting swept cells,
 *   (2) blocked -> costs time + contact and falls back to the best non-overlapping step-2 alternative,
 *   (3) uncertain -> lateral probe value from known grid around the doorway plus fallback continuation.
 * - Avoids double-counting cells already swept by action 1 via explicit swept-cell set exclusion.
 * - Enforces a strict deterministic expansion cap (`maxExpansions`).
 */
export function evaluateTwoStepLookahead(
  input: LookaheadInput,
  options: LookaheadOptions = {},
): LookaheadResult {
  const opts: Required<LookaheadOptions> = {
    maxFinalists: Math.max(1, Math.min(4, Math.floor(options.maxFinalists ?? DEFAULT_LOOKAHEAD_OPTIONS.maxFinalists))),
    maxSecondStepCandidates: Math.max(1, Math.floor(options.maxSecondStepCandidates ?? DEFAULT_LOOKAHEAD_OPTIONS.maxSecondStepCandidates)),
    maxExpansions: Math.max(1, Math.floor(options.maxExpansions ?? DEFAULT_LOOKAHEAD_OPTIONS.maxExpansions)),
    discount: clamp01(options.discount ?? DEFAULT_LOOKAHEAD_OPTIONS.discount),
    modelUncertaintyPenaltyWeight: Math.max(0, options.modelUncertaintyPenaltyWeight ?? DEFAULT_LOOKAHEAD_OPTIONS.modelUncertaintyPenaltyWeight),
    doorwayBasePassableProb: clamp01(options.doorwayBasePassableProb ?? DEFAULT_LOOKAHEAD_OPTIONS.doorwayBasePassableProb),
    doorwayBaseBlockedProb: clamp01(options.doorwayBaseBlockedProb ?? DEFAULT_LOOKAHEAD_OPTIONS.doorwayBaseBlockedProb),
    maxSweepLengthM: Math.max(0.5, options.maxSweepLengthM ?? DEFAULT_LOOKAHEAD_OPTIONS.maxSweepLengthM),
  };

  const { pose, grid, costMap, candidates, remainingS, openingsById, candidateSweptCells, visitCountAt } = input;
  const exploreCandidates = candidates.filter(c => c.action !== 'ReturnHome');
  const finalists = exploreCandidates.slice(0, opts.maxFinalists);

  // Cache swept cells per candidate purely in local temporary memory (never touches grid/costMap).
  const sweptCache = new Map<Phase10Candidate, ReadonlySet<number>>();
  const getSweptCells = (c: Phase10Candidate): ReadonlySet<number> => {
    const provided = candidateSweptCells?.get(c);
    if (provided) return provided;
    const cached = sweptCache.get(c);
    if (cached) return cached;
    const proj = projectSweptDiskInfoGain(grid, pose, candidateWaypoints(c), {
      maxSweepLengthM: opts.maxSweepLengthM,
      visitCountAt,
    });
    sweptCache.set(c, proj.sweptCells);
    return proj.sweptCells;
  };

  const entries: LookaheadEntry[] = [];
  const scoresByCandidate = new Map<Phase10Candidate, number>();
  let expansionsUsed = 0;

  for (const a of finalists) {
    if (expansionsUsed >= opts.maxExpansions) break;

    const swept1 = getSweptCells(a);
    const endPose: Pose = { x: a.target.x, y: a.target.y, theta: a.bearingRad };

    // Evaluate feasible step-2 follow-up candidates from action 1's end pose without double-counting swept1.
    let bestFallbackVal = 0;
    let bestFollowUpAction: Phase10Action | null = null;
    let secondChecked = 0;

    for (const b of exploreCandidates) {
      if (b === a) continue;
      if (secondChecked >= opts.maxSecondStepCandidates || expansionsUsed >= opts.maxExpansions) break;
      secondChecked++;
      expansionsUsed++;

      // Skip near-duplicate targets at the same spot
      if (b.action === a.action && distance(a.target, b.target) <= 0.30) continue;

      // Conservative step-2 travel time & remaining budget feasibility check
      const leg2DistM = distance(endPose, b.target);
      const leg2TimeS = leg2DistM / PHASE10_PARAMS.nominalMappingSpeedMps + 1.5;
      const totalNeededS = a.travelTimeS + leg2TimeS + b.homeCostS * 1.25;
      if (totalNeededS > remainingS) continue;

      // Avoid double-counting cells already swept by action 1
      const swept2 = getSweptCells(b);
      let novelCells = 0;
      if (swept2.size > 0) {
        for (const cellKey of swept2) {
          if (!swept1.has(cellKey)) novelCells++;
        }
      }
      const nonOverlapFrac = swept2.size > 0 ? novelCells / swept2.size : 1.0;

      // Penalize same-corridor redundancy and extra travel time from endPose
      const marginalFactor = 0.25 + 0.75 * nonOverlapFrac;
      const travelPenalty = 0.16 * clamp01(leg2TimeS / PHASE10_PARAMS.normTravelTimeS);
      const step2Val = Math.max(0, b.heuristicScore * marginalFactor - travelPenalty);

      if (step2Val > bestFallbackVal) {
        bestFallbackVal = step2Val;
        bestFollowUpAction = b.action;
      }
    }

    const isDoorwayAction = a.action === 'InvestigateOpening' || a.action === 'BridgeWallGap';
    let expectedStep2 = bestFallbackVal;
    let uncertaintyPenalty = opts.modelUncertaintyPenaltyWeight * 0.5 * (1 - clamp01(a.confidence));
    let doorwayOutcomes: DoorwayOutcomeValues | undefined;

    if (isDoorwayAction && expansionsUsed < opts.maxExpansions) {
      expansionsUsed++;
      const opening = a.hypothesisId !== undefined ? openingsById?.get(a.hypothesisId) : undefined;
      const { pPassable, pBlocked, pUncertain } = doorwayOutcomeProbabilities(a, opening, opts);

      // Direction through the doorway
      const doorCenter = opening?.center ?? a.target;
      const throughPt = opening?.throughPoint ?? a.target;
      const dirLen = distance(doorCenter, throughPt);
      const nx = dirLen > 1e-4 ? (throughPt.x - doorCenter.x) / dirLen : Math.cos(a.bearingRad);
      const ny = dirLen > 1e-4 ? (throughPt.y - doorCenter.y) / dirLen : Math.sin(a.bearingRad);
      const tx = -ny;
      const ty = nx;

      // Outcome 1 (passable): virtual continuation into unknown space beyond the doorway,
      // strictly read-only over known grid and excluding cells already swept by action 1.
      const passableFeasible = a.travelTimeS + 6.0 + a.homeCostS * 1.25 <= remainingS;
      let valPassable = bestFallbackVal;
      if (passableFeasible) {
        const probeEnd: Waypoint = {
          x: throughPt.x + 0.65 * nx,
          y: throughPt.y + 0.65 * ny,
        };
        const [pi, pj] = costMap.worldToCell(probeEnd.x, probeEnd.y);
        const notKnownBlocked = costMap.cellKind(pi, pj) !== 'blocked';
        if (notKnownBlocked) {
          const beyondSweep = projectSweptDiskInfoGain(
            grid,
            { x: throughPt.x, y: throughPt.y, theta: Math.atan2(ny, nx) },
            [
              probeEnd,
              { x: probeEnd.x + 0.35 * tx, y: probeEnd.y + 0.35 * ty },
              { x: probeEnd.x - 0.35 * tx, y: probeEnd.y - 0.35 * ty },
            ],
            {
              maxSweepLengthM: 1.5,
              excludeCells: swept1,
              visitCountAt,
            },
          );
          const unlockedValue = clamp01(0.35 + 0.65 * beyondSweep.infoGain);
          valPassable = Math.max(bestFallbackVal, unlockedValue);
        }
      }

      // Outcome 2 (blocked): costs time + contact, then falls back to best non-overlapping step-2 action
      const blockedCost = clamp01(
        0.16 + 0.08 * Math.min(3, a.attempts) + 0.12 * clamp01(a.travelTimeS / 30),
      );
      const valBlocked = Math.max(-0.35, bestFallbackVal * 0.75 - blockedCost);

      // Outcome 3 (uncertain): lateral probe around doorway jambs (excluding swept1) + fallback
      const lateralSweep = projectSweptDiskInfoGain(
        grid,
        { x: doorCenter.x, y: doorCenter.y, theta: Math.atan2(ty, tx) },
        [
          { x: doorCenter.x + 0.30 * tx, y: doorCenter.y + 0.30 * ty },
          { x: doorCenter.x - 0.30 * tx, y: doorCenter.y - 0.30 * ty },
        ],
        {
          maxSweepLengthM: 0.9,
          excludeCells: swept1,
          visitCountAt,
        },
      );
      const valUncertain = Math.max(0, 0.55 * bestFallbackVal + 0.30 * lateralSweep.infoGain - 0.05);

      expectedStep2 = pPassable * valPassable + pBlocked * valBlocked + pUncertain * valUncertain;
      uncertaintyPenalty = opts.modelUncertaintyPenaltyWeight * (1 - clamp01(a.confidence)) * (0.5 + 0.5 * pUncertain);
      doorwayOutcomes = {
        pPassable,
        pBlocked,
        pUncertain,
        valPassable,
        valBlocked,
        valUncertain,
      };
    }

    const score1 = a.heuristicScore;
    // Spend only the remaining score range so strong first steps do not all tie at 1.
    const score2 = clamp01(score1 + (1 - score1) * opts.discount * expectedStep2 - uncertaintyPenalty);

    entries.push({
      candidate: a,
      score1,
      score2,
      expectedStep2,
      uncertaintyPenalty,
      bestFollowUpAction,
      doorwayOutcomes,
    });
    scoresByCandidate.set(a, score2);
  }

  return {
    entries,
    expansionsUsed,
    scoresByCandidate,
  };
}
