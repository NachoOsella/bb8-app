import { GeometryHints } from '../../../app/src/brain/autonomy/GeometryHints';
import { Phase10Explore } from '../../../app/src/brain/autonomy/Phase10Explore';
import { SpatialObservationV2Builder } from '../../../app/src/brain/autonomy/spatialObservationV2';
import type { Phase10ExploreOptions } from '../../../app/src/brain/autonomy/types';
import { Phase10Explore as P10Explore } from './p10/Phase10Explore';
import type { CandidateTrace, DecisionTrace } from '../../../app/src/brain/autonomy/types';
import type { Phase10MapCompleterModel } from '../../../app/src/brain/ml/phase10Index';
import type { Phase10Decide, Phase10SpatialOrientation } from '../../../app/src/shared/phase10';
import { wrapRad } from '../../../app/src/shared/angles';
import { CHUNK_SIZE } from '../../../app/src/brain/map/ChunkedGrid';
import { LOG_ODDS_SCALE } from '../../../app/src/shared/mapPalette';
import { loadRewardConfig, runEpisode, type EpisodeView, type EpisodeOptions } from '../rl/env';
import {
  evaluateTruthZoneVisits,
  isPortalOpenAt,
  pointInPolygon,
  pointToSegmentDistance,
  scenario,
  segmentIntersectsPortal,
  type Point,
  type Scenario,
  type TrajectorySample,
  type TruthLayout,
  type TruthPortal,
  type TruthZoneMetric,
} from './scenarios';

export const REWARD_VERSION = 3;
const reward = loadRewardConfig();
const clip = (x: number) => Math.max(0, Math.min(1, x));

export const CAUSAL_FAILURE_CODES = [
  'NONE',
  'MISS_STRUCTURE',
  'MISS_CANDIDATE',
  'PRUNED',
  'NOT_SELECTED',
  'EXEC_FAILED',
  'CROSS_UNRECORDED',
  'WRONG_ZONE',
  'BUDGET_FORCED',
  'NO_ALTERNATIVE',
  'FALSE_HOME',
] as const;

export type CausalFailureCode = (typeof CAUSAL_FAILURE_CODES)[number];

export type PortalFunnelRecord = {
  readonly portalId: number;
  readonly from: number;
  readonly to: number;
  readonly hadEvidence: boolean;
  readonly hadHypothesis: boolean;
  readonly hadCandidate: boolean;
  readonly survivedTop12: boolean;
  readonly selected: boolean;
  readonly crossed: boolean;
  readonly recordedInMemory: boolean;
};

export type DoorwayFunnelSummary = {
  readonly totalPortals: number;
  readonly hadEvidence: number;
  readonly hadHypothesis: number;
  readonly hadCandidate: number;
  readonly survivedTop12: number;
  readonly selected: number;
  readonly crossed: number;
  readonly recordedInMemory: number;
  readonly perPortal: readonly PortalFunnelRecord[];
};

export type RawHomeEtaSummary = {
  readonly count: number;
  readonly maxS: number | null;
  readonly minS: number | null;
  readonly firstReturnS: number | null;
  readonly gt60Count: number;
  readonly reserveMinS: number | null;
};

export type TutorDecision = {
  readonly action: number;
  readonly usedBranching: boolean;
  readonly branchReason: string | null;
  readonly slotScores: readonly number[];
  readonly margin: number;
  readonly bestOutsideMask: boolean;
  readonly missingPortalId: number | null;
};

export type TutorSummary = {
  readonly totalDecisions: number;
  readonly branchedDecisions: number;
  readonly bestOutsideMaskCount: number;
  readonly meanMargin: number;
};

export type DecisionTraceSummary = {
  readonly count: number;
  readonly returnDecisions: number;
  readonly maxHomeEtaRawS: number | null;
  readonly minReserveS: number | null;
  readonly lastReturnReason: string | null;
  readonly selectedActionCounts: Record<string, number>;
};

export type MissionDiagnostics = {
  readonly familyId: string;
  readonly canonicalSignature: string;
  readonly rotationDeg: number;
  readonly reflected: boolean;
  readonly primaryFailureCode: CausalFailureCode;
  readonly secondaryFailureFlags: readonly CausalFailureCode[];
  readonly doorwayFunnel: DoorwayFunnelSummary;
  readonly visitedZones: readonly number[];
  readonly usefulZones: readonly number[];
  readonly perZone: readonly TruthZoneMetric[];
  readonly usefulZonesAndHome: boolean;
  readonly rawHomeEtaS: RawHomeEtaSummary;
  readonly tutorSummary: TutorSummary;
  readonly traceSummary: DecisionTraceSummary;
  readonly decisionTraces?: readonly DecisionTrace[];
};

export type PredictedDoorObject = {
  readonly x: number;
  readonly y: number;
  readonly widthM?: number;
  readonly angleRad?: number;
  readonly score?: number;
  readonly reachable?: boolean;
};

export type DoorMatchTolerances = {
  readonly maxCenterDistanceM?: number;
  readonly maxAngleDiffRad?: number;
  readonly minWidthOverlap?: number;
};

export type DoorObjectMatch = {
  readonly predIndex: number;
  readonly portalId: number;
  readonly centerErrorM: number;
};

export type DoorObjectEvaluation = {
  readonly tp: number;
  readonly fp: number;
  readonly duplicates: number;
  readonly fn: number;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly f1: number | null;
  readonly falseDoorsPerMission: number;
  readonly reachableTruthRecall: number | null;
  readonly matches: readonly DoorObjectMatch[];
};

/**
 * 1-to-1 object-level doorway matcher (Guide Section 7.6).
 * Multiple predictions near the same truth portal count at most one TP; extras are counted as FP & duplicates.
 */
export function evaluateDoorObjects(
  predictedCenters: readonly (Point | PredictedDoorObject)[],
  truthPortals: readonly TruthPortal[],
  tolerances: DoorMatchTolerances = {},
): DoorObjectEvaluation {
  const maxCenterDist = tolerances.maxCenterDistanceM ?? 0.45;
  const maxAngleDiff = tolerances.maxAngleDiffRad ?? Math.PI / 4;
  const minWidthOverlap = tolerances.minWidthOverlap ?? 0.25;

  const preds: PredictedDoorObject[] = predictedCenters.map(item =>
    Array.isArray(item) ? { x: item[0]!, y: item[1]! } : (item as PredictedDoorObject),
  );

  const portalGeom = truthPortals.map(p => {
    const [a, b] = p.endpoints;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    return {
      portal: p,
      cx: (a[0] + b[0]) / 2,
      cy: (a[1] + b[1]) / 2,
      widthM: Math.hypot(dx, dy),
      angleRad: Math.atan2(dy, dx),
    };
  });

  const compatible = (pred: PredictedDoorObject, pg: (typeof portalGeom)[number]): { ok: boolean; dist: number } => {
    const dist = Math.hypot(pred.x - pg.cx, pred.y - pg.cy);
    if (dist > maxCenterDist) return { ok: false, dist };
    if (pred.angleRad !== undefined && Number.isFinite(pred.angleRad)) {
      // Undirected orientation difference mod PI
      let diff = Math.abs(wrapRad(pred.angleRad - pg.angleRad));
      if (diff > Math.PI / 2) diff = Math.PI - diff;
      if (diff > maxAngleDiff) return { ok: false, dist };
    }
    if (pred.widthM !== undefined && Number.isFinite(pred.widthM) && pg.widthM > 1e-6) {
      // 1D overlap ratio along the doorway span assuming projected centers
      const halfA = pred.widthM / 2;
      const halfB = pg.widthM / 2;
      const lo = Math.max(-halfA, -halfB + dist * 0.5);
      const hi = Math.min(halfA, halfB + dist * 0.5);
      const inter = Math.max(0, Math.min(pred.widthM, pg.widthM) - Math.max(0, dist - Math.abs(halfA - halfB)));
      const union = pred.widthM + pg.widthM - inter;
      const overlap = union > 1e-6 ? Math.max(0, Math.min(hi - lo, inter)) / union : 0;
      const ratioOverlap = Math.min(pred.widthM, pg.widthM) / Math.max(pred.widthM, pg.widthM);
      if (Math.max(overlap, ratioOverlap) < minWidthOverlap) return { ok: false, dist };
    }
    return { ok: true, dist };
  };

  type Pair = { predIndex: number; portalIndex: number; dist: number; score: number };
  const pairs: Pair[] = [];
  const predMatchesAnyPortal = new Uint8Array(preds.length);
  for (let pi = 0; pi < preds.length; pi++) {
    const pred = preds[pi]!;
    for (let ti = 0; ti < portalGeom.length; ti++) {
      const check = compatible(pred, portalGeom[ti]!);
      if (check.ok) {
        predMatchesAnyPortal[pi] = 1;
        pairs.push({
          predIndex: pi,
          portalIndex: ti,
          dist: check.dist,
          score: pred.score ?? -check.dist,
        });
      }
    }
  }

  // Greedy 1-to-1 assignment: highest score first, then smallest center distance.
  pairs.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.dist - b.dist));
  const usedPred = new Uint8Array(preds.length);
  const usedPortal = new Uint8Array(portalGeom.length);
  const matches: DoorObjectMatch[] = [];
  let reachableTp = 0;

  for (const pair of pairs) {
    if (usedPred[pair.predIndex] || usedPortal[pair.portalIndex]) continue;
    usedPred[pair.predIndex] = 1;
    usedPortal[pair.portalIndex] = 1;
    const pg = portalGeom[pair.portalIndex]!;
    matches.push({ predIndex: pair.predIndex, portalId: pg.portal.id, centerErrorM: pair.dist });
    if (preds[pair.predIndex]!.reachable !== false) reachableTp++;
  }

  const tp = matches.length;
  let duplicates = 0;
  let fp = 0;
  for (let pi = 0; pi < preds.length; pi++) {
    if (usedPred[pi]) continue;
    fp++;
    if (predMatchesAnyPortal[pi]) duplicates++;
  }
  const fn = truthPortals.length - tp;
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = truthPortals.length > 0 ? tp / truthPortals.length : null;
  const f1 = precision !== null && recall !== null
    ? (precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0)
    : null;
  const reachableTruthRecall = truthPortals.length > 0 ? reachableTp / truthPortals.length : null;

  return {
    tp,
    fp,
    duplicates,
    fn,
    precision,
    recall,
    f1,
    falseDoorsPerMission: fp,
    reachableTruthRecall,
    matches,
  };
}

/** Includes mapped obstacles outside the truth raster as errors. Match coverage's one-cell tolerance. */
function mapQuality({ mapper, truth, coverage }: EpisodeView) {
  const { cells, minI, minJ, width, height } = truth;
  let walls = 0;
  let falseWalls = 0;
  mapper.grid.forEachChunk((cx, cy, _rev, data) => {
    for (let k = 0; k < data.length; k++) {
      if (data[k]! <= mapper.params.tauOcc * LOG_ODDS_SCALE) continue;
      walls++;
      const x = cx * CHUNK_SIZE + k % CHUNK_SIZE - minI;
      const y = cy * CHUNK_SIZE + Math.floor(k / CHUNK_SIZE) - minJ;
      let match = false;
      for (let j = Math.max(0, y - 1); j <= Math.min(y + 1, height - 1) && !match; j++) {
        for (let i = Math.max(0, x - 1); i <= Math.min(x + 1, width - 1); i++) {
          if (cells[j * width + i]) { match = true; break; }
        }
      }
      if (!match) falseWalls++;
    }
  });
  const { covered, surface } = coverage.exactCount();
  return {
    coverage: covered / Math.max(1, surface),
    precision: walls ? 1 - falseWalls / walls : 0,
    falseWalls,
    free: coverage.freeCells() / Math.max(1, coverage.truthFree),
  };
}

export type Frame = {
  features: number[];
  mask: number[];
  teacher: number;
  privileged: number[];
  reward: number;
  dt: number;
  done: boolean;
  success: boolean;
  metrics: Record<string, number>;
  diagnostics?: MissionDiagnostics;
  /** Packed Spatial Policy v2 observation (SPATIAL_V2_PACKED_LAYOUT), only when `observationV2` is set. */
  obsV2?: Float32Array;
};

export function bestCandidate(features: ArrayLike<number>, mask: ArrayLike<number>) {
  let best = -1;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] && (best < 0 || features[16 + i * 24 + 23]! > features[16 + best * 24 + 23]!)) best = i;
  }
  return best;
}

function polygonCentroid(polygon: readonly Point[]): Point {
  if (polygon.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (const [x, y] of polygon) {
    sx += x;
    sy += y;
  }
  return [sx / polygon.length, sy / polygon.length];
}

function portalMidpointAndWidth(portal: TruthPortal): { mid: Point; gap: number } {
  const [a, b] = portal.endpoints;
  return {
    mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
    gap: Math.hypot(b[0] - a[0], b[1] - a[1]),
  };
}

/** Pick nearest open truth portal connecting a visited room to an unvisited room (axis-agnostic). */
function selectFrontierTruthPortal(
  pose: Point,
  truthLayout: TruthLayout,
  visitedZones: ReadonlySet<number>,
  currentRoomId: number | null,
  nowMs: number,
): { portal: TruthPortal; target: Point; mid: Point; gap: number } | undefined {
  let best: { portal: TruthPortal; target: Point; mid: Point; gap: number; score: number } | undefined;
  for (const portal of truthLayout.portals) {
    if (!isPortalOpenAt(portal, nowMs)) continue;
    const fromVisited = visitedZones.has(portal.from);
    const toVisited = visitedZones.has(portal.to);
    if (fromVisited === toVisited) continue;
    const destId = fromVisited ? portal.to : portal.from;
    const srcId = fromVisited ? portal.from : portal.to;
    const destRoom = truthLayout.rooms.find(r => r.id === destId);
    if (!destRoom) continue;
    const { mid, gap } = portalMidpointAndWidth(portal);
    const [cx, cy] = polygonCentroid(destRoom.polygon);
    // Outward normal from portal midpoint toward destination room centroid
    const [a, b] = portal.endpoints;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    let nx = -dy / len;
    let ny = dx / len;
    if (nx * (cx - mid[0]) + ny * (cy - mid[1]) < 0) {
      nx = -nx;
      ny = -ny;
    }
    const target: Point = [mid[0] + 0.2 * nx, mid[1] + 0.2 * ny];
    const dist = Math.hypot(mid[0] - pose[0], mid[1] - pose[1]);
    // Prefer portals directly incident to the robot's current room
    const priorityPenalty = currentRoomId !== null && srcId === currentRoomId ? 0 : 2.5;
    const rank = dist + priorityPenalty;
    if (!best || rank < best.score) best = { portal, target, mid, gap, score: rank };
  }
  return best;
}

function candidateActionIndex(features: Float32Array, slot: number): number {
  const o = 16 + slot * 24;
  for (let a = 0; a < 10; a++) {
    if (features[o + a]! > 0.5) return a;
  }
  return -1;
}

export type PrivilegedTutorInput = {
  readonly view: EpisodeView;
  readonly features: Float32Array;
  readonly mask: Uint8Array;
  readonly coverage: number;
  readonly truthLayout: TruthLayout;
  readonly visitedZones: ReadonlySet<number>;
  readonly currentRoomId: number | null;
  readonly candidates?: readonly CandidateTrace[];
  readonly config?: EpisodeOptions;
  readonly prefix?: readonly number[];
  readonly useSelectiveBranching?: boolean;
  readonly forceBranching?: boolean;
  readonly justEnteredRoom?: boolean;
  readonly horizonMs?: number;
  /** Planner and switches the branch rollouts replay (defaults to the full Phase 11 planner). */
  readonly planner?: PlannerChoice;
  readonly map?: MissionOptions['map'];
};

/**
 * Axis-agnostic privileged tutor (Guide Section 10.1):
 * - Strictly chooses ONLY among legal slots in `mask`.
 * - Records `bestOutsideMask` when an open frontier truth portal had no aligned/targeting slot in the 12-slot mask.
 * - Uses fast raycast scoring in routine states and selective 25 s prefix-replay branching on top 2-3 distinct
 *   candidates when triggered by ambiguity, first room entry, low localization confidence, or tight return reserve.
 */
export function selectPrivilegedTutorAction(input: PrivilegedTutorInput): TutorDecision {
  const { view, features, mask, coverage, truthLayout, visitedZones, currentRoomId } = input;
  const { simulator, truth, mapper, batteryRuntimeMs } = view;
  const { x, y, theta } = simulator.truePose;
  const lost = Math.hypot(x - mapper.pose.x, y - mapper.pose.y) > 0.18;
  const urgent = features[6]! < 0.025 || batteryRuntimeMs * 0.85 - simulator.nowMs < 15_000 + 10_000 * Math.hypot(x, y);
  const frontier = selectFrontierTruthPortal([x, y], truthLayout, visitedZones, currentRoomId, simulator.nowMs);

  const slotScores = Array<number>(mask.length).fill(-1e9);
  const legalSlots: number[] = [];
  let anySlotTargetsPortal = false;

  for (let k = 0; k < mask.length; k++) {
    if (!mask[k]) continue;
    legalSlots.push(k);
    const o = 16 + k * 24;
    const angle = theta + Math.atan2(features[o + 11]!, features[o + 12]!);
    let gain = 0;
    let clearM = 3;
    for (let d = truth.res; d < 3; d += truth.res) {
      const i = Math.floor((x + Math.cos(angle) * d) / truth.res);
      const j = Math.floor((y + Math.sin(angle) * d) / truth.res);
      const u = i - truth.minI;
      const v = j - truth.minJ;
      if (u < 0 || v < 0 || u >= truth.width || v >= truth.height) break;
      const l = mapper.grid.get(i, j);
      if (truth.cells[v * truth.width + u]) {
        clearM = d;
        gain += l <= mapper.params.tauOcc ? 0.45 : -0.3;
        break;
      }
      if (Math.abs(l) < 0.15) gain += 0.005;
    }

    let towardDoor = 0;
    if (frontier) {
      const [tx, ty] = frontier.target;
      const doorDistance = Math.hypot(tx - x, ty - y);
      const alignment = Math.cos(angle - Math.atan2(ty - y, tx - x));
      const reachesDoor = clearM >= Math.min(3, doorDistance)
        && doorDistance * Math.sqrt(Math.max(0, 1 - alignment * alignment)) < frontier.gap / 2;
      const isOpeningAction = features[o + 1]! > 0.5 || features[o + 3]! > 0.5;
      const traceCandidate = input.candidates?.find(c => c.slot === k);
      const traceTargetsPortal = traceCandidate !== undefined && (
        Math.hypot(traceCandidate.target[0] - frontier.mid[0], traceCandidate.target[1] - frontier.mid[1]) <= Math.max(0.9, frontier.gap + 0.35)
        || segmentIntersectsPortal([x, y], [traceCandidate.target[0], traceCandidate.target[1]], frontier.portal, simulator.nowMs)
      );
      if ((reachesDoor && alignment > 0.65) || (isOpeningAction && traceTargetsPortal)) {
        anySlotTargetsPortal = true;
      }
      towardDoor = Math.max(0, alignment) ** 4 * (reachesDoor || traceTargetsPortal ? (features[o + 1]! > 0.5 ? 1.2 : 0.65) : 0.15);
    }

    const reference = features[o + 7]! || features[o + 6]!;
    const score = features[o + 9]!
      ? (urgent || (!frontier && coverage >= 0.9) ? 10 : -10)
      : features[o + 23]! + gain + towardDoor + (lost && reference ? 1.2 : 0)
        - 0.8 * features[o + 19]! - 0.35 * features[o + 20]! - 0.25 * features[o + 17]!;
    slotScores[k] = Number.isFinite(score) ? score : -1e6;
  }

  if (legalSlots.length === 0) {
    return {
      action: -1,
      usedBranching: false,
      branchReason: null,
      slotScores,
      margin: 0,
      bestOutsideMask: Boolean(frontier && !urgent),
      missingPortalId: frontier && !urgent ? frontier.portal.id : null,
    };
  }

  legalSlots.sort((a, b) => slotScores[b]! - slotScores[a]!);
  let best = legalSlots[0]!;
  let margin = legalSlots.length >= 2 ? slotScores[legalSlots[0]!]! - slotScores[legalSlots[1]!]! : 0;
  const bestOutsideMask = Boolean(frontier && !anySlotTargetsPortal && !urgent);
  const missingPortalId = bestOutsideMask && frontier ? frontier.portal.id : null;

  // Selective prefix-replay branching (Guide Section 10.1): short 25 s horizon on top 2-3 distinct candidates
  let usedBranching = false;
  let branchReason: string | null = null;
  if ((input.useSelectiveBranching || input.forceBranching) && input.config && input.prefix && legalSlots.length >= 2) {
    if (input.forceBranching) branchReason = 'forced';
    else if (input.justEnteredRoom) branchReason = 'first-room-entry';
    else if (features[7]! < 0.55 || lost) branchReason = 'low-confidence';
    else if (features[6]! < 0.15) branchReason = 'tight-reserve';
    else if (margin < 0.25) branchReason = 'ambiguous';

    if (branchReason !== null) {
      const branchSet: number[] = [];
      const seenActions = new Set<number>();
      for (const slot of legalSlots) {
        if (branchSet.length >= 3) break;
        const act = candidateActionIndex(features, slot);
        if (branchSet.length === 0 || !seenActions.has(act)) {
          branchSet.push(slot);
          seenActions.add(act);
        }
      }
      // Fill up to 2 candidates if all top slots shared the same action class
      for (const slot of legalSlots) {
        if (branchSet.length >= Math.min(2, legalSlots.length)) break;
        if (!branchSet.includes(slot)) branchSet.push(slot);
      }
      // Include ReturnHome candidate when reserve is tight
      if (branchReason === 'tight-reserve') {
        const returnSlot = legalSlots.find(s => features[16 + s * 24 + 9]! > 0.5);
        if (returnSlot !== undefined && !branchSet.includes(returnSlot)) {
          if (branchSet.length >= 3) branchSet[branchSet.length - 1] = returnSlot;
          else branchSet.push(returnSlot);
        }
      }

      const horizonMs = input.horizonMs ?? 25_000;
      const branchedScores = new Map<number, number>();
      let allValid = true;
      for (const candidateSlot of branchSet) {
        const res = runBranchRollout(
          input.config, simulator.nowMs, input.prefix, mask, features, candidateSlot,
          truthLayout, horizonMs, input.planner ?? plannerChoice({}), input.map,
        );
        if (!res.valid) {
          allValid = false;
          break;
        }
        branchedScores.set(candidateSlot, res.score);
      }

      if (allValid && branchedScores.size >= 2) {
        usedBranching = true;
        // Write branch scores back into the per-slot score distribution while keeping illegal slots at -1e9
        for (const [slot, val] of branchedScores) slotScores[slot] = val;
        const rankedBranched = [...branchedScores.entries()].sort((a, b) => b[1] - a[1]);
        best = rankedBranched[0]![0];
        margin = rankedBranched.length >= 2 ? rankedBranched[0]![1] - rankedBranched[1]![1] : 0;
      }
    }
  }

  return {
    action: best,
    usedBranching,
    branchReason,
    slotScores,
    margin,
    bestOutsideMask,
    missingPortalId,
  };
}

function runBranchRollout(
  config: EpisodeOptions,
  t: number,
  prefix: readonly number[],
  expectedMask: Uint8Array,
  expectedFeatures: Float32Array,
  branchAction: number,
  truthLayout: TruthLayout,
  horizonMs: number,
  planner: PlannerChoice,
  map?: MissionOptions['map'],
): { valid: boolean; score: number } {
  let index = 0;
  let valid = true;
  const traj: TrajectorySample[] = [];
  const { metrics: m } = runEpisode({
    ...config,
    maxDurationMs: t + horizonMs,
    onTick: ({ simulator }) => {
      traj.push({ x: simulator.truePose.x, y: simulator.truePose.y, t: simulator.nowMs });
    },
    start: controller => {
      startPlanner(controller, planner, {
        geometryHints: map && new GeometryHints(map),
        decide: (features: Float32Array, legal: Uint8Array) => {
          const k = index++;
          if (k < prefix.length) return prefix[k]!;
          if (k === prefix.length) {
            // Verify state alignment at branch point (Guide Section 10.1 step 2)
            for (let s = 0; s < expectedMask.length; s++) {
              if (legal[s] !== expectedMask[s]) valid = false;
            }
            if (!features.every((value, i) => value === expectedFeatures[i])) valid = false;
            if (!legal[branchAction]) {
              valid = false;
              return bestCandidate(features, legal);
            }
            return branchAction;
          }
          return bestCandidate(features, legal);
        },
      });
    },
  });
  const zoneEval = evaluateTruthZoneVisits(traj, truthLayout);
  const visitedCount = zoneEval.visitedZones.size;
  const usefulCount = zoneEval.usefulZones.size;
  const score = 12 * m.wallCoverage
    + 2 * (visitedCount - 1)
    + 1.0 * usefulCount
    + (visitedCount >= 3 ? 2 : 0)
    - 0.025 * m.exploreContacts
    - 0.10 * m.knownContacts
    - m.ate
    + (m.returnedHome && m.finalTrueDistance <= 0.15 && m.wallCoverage >= 0.5 ? 3 : m.endReason === 'timeCap' ? 0 : -2);
  return { valid: valid && index > prefix.length, score };
}

type PortalTracker = {
  portal: TruthPortal;
  mid: Point;
  gap: number;
  hadEvidence: boolean;
  hadHypothesis: boolean;
  hadCandidate: boolean;
  survivedTop12: boolean;
  selected: boolean;
};

function candidateMatchesPortal(
  candidate: CandidateTrace,
  pose: readonly [number, number, number],
  tracker: PortalTracker,
  tMs: number,
): boolean {
  const isPortalAction = candidate.action === 'InvestigateOpening'
    || candidate.action === 'BridgeWallGap'
    || candidate.action === 'ReturnToZone';
  const distToMid = Math.hypot(candidate.target[0] - tracker.mid[0], candidate.target[1] - tracker.mid[1]);
  const radius = Math.max(0.95, tracker.gap + 0.35);
  if (isPortalAction && distToMid <= radius) return true;
  if (segmentIntersectsPortal([pose[0], pose[1]], [candidate.target[0], candidate.target[1]], tracker.portal, tMs)) {
    return true;
  }
  return false;
}

function classifyMissionFailure(params: {
  truthLayout: TruthLayout;
  visitedZones: ReadonlySet<number>;
  allZonesVisited: boolean;
  actualHome: boolean;
  returned: boolean;
  success: boolean;
  forcedReserve: number;
  forcedNoOptions: number;
  portalRecords: readonly PortalFunnelRecord[];
  decisionTraces: readonly DecisionTrace[];
  wrongZoneDetected: boolean;
}): { primary: CausalFailureCode; secondary: CausalFailureCode[] } {
  const {
    truthLayout, visitedZones, allZonesVisited, actualHome, returned, success,
    forcedReserve, forcedNoOptions, portalRecords, decisionTraces, wrongZoneDetected,
  } = params;

  const secondarySet = new Set<CausalFailureCode>();
  const falseHome = returned && !actualHome;
  if (falseHome) secondarySet.add('FALSE_HOME');

  const budgetForced = forcedReserve > 0
    || decisionTraces.some(tr => tr.returnReason === 'budget' || tr.returnReason === 'battery' || tr.reserveS <= 0);
  const noAlternative = forcedNoOptions > 0
    || decisionTraces.some(tr =>
      tr.returnReason === 'no-candidate'
      || (tr.legalCount === 1 && tr.selectedAction === 'ReturnHome' && tr.reserveS > 20),
    );

  // Check crossed portals for CROSS_UNRECORDED
  for (const rec of portalRecords) {
    if (rec.crossed && !rec.recordedInMemory) secondarySet.add('CROSS_UNRECORDED');
  }
  if (wrongZoneDetected) secondarySet.add('WRONG_ZONE');

  // Inspect frontier truth portals leading from a visited room to an unvisited room
  let earliestPortalFailure: CausalFailureCode | null = null;
  const portalPriority = (code: CausalFailureCode): number => {
    switch (code) {
      case 'MISS_STRUCTURE': return 1;
      case 'MISS_CANDIDATE': return 2;
      case 'PRUNED': return 3;
      case 'BUDGET_FORCED': return 4;
      case 'NO_ALTERNATIVE': return 5;
      case 'NOT_SELECTED': return 6;
      case 'EXEC_FAILED': return 7;
      default: return 99;
    }
  };

  if (!allZonesVisited && truthLayout.portals.length > 0) {
    const frontierRecords = portalRecords.filter(rec =>
      (visitedZones.has(rec.from) && !visitedZones.has(rec.to))
      || (visitedZones.has(rec.to) && !visitedZones.has(rec.from)),
    );
    for (const rec of frontierRecords) {
      let cause: CausalFailureCode;
      if (!rec.hadHypothesis) cause = 'MISS_STRUCTURE';
      else if (!rec.hadCandidate) cause = 'MISS_CANDIDATE';
      else if (!rec.survivedTop12) cause = 'PRUNED';
      else if (!rec.selected) {
        if (budgetForced) cause = 'BUDGET_FORCED';
        else if (noAlternative) cause = 'NO_ALTERNATIVE';
        else cause = 'NOT_SELECTED';
      } else if (!rec.crossed) cause = 'EXEC_FAILED';
      else cause = 'CROSS_UNRECORDED';
      secondarySet.add(cause);
      if (earliestPortalFailure === null || portalPriority(cause) < portalPriority(earliestPortalFailure)) {
        earliestPortalFailure = cause;
      }
    }
  }

  if (budgetForced && (!allZonesVisited || !success)) secondarySet.add('BUDGET_FORCED');
  if (noAlternative && (!allZonesVisited || !success)) secondarySet.add('NO_ALTERNATIVE');

  let primary: CausalFailureCode = 'NONE';
  if (earliestPortalFailure !== null) {
    primary = earliestPortalFailure;
  } else if (falseHome) {
    primary = 'FALSE_HOME';
  } else if (!success || !allZonesVisited) {
    if (secondarySet.has('CROSS_UNRECORDED')) primary = 'CROSS_UNRECORDED';
    else if (secondarySet.has('WRONG_ZONE')) primary = 'WRONG_ZONE';
    else if (budgetForced) primary = 'BUDGET_FORCED';
    else if (noAlternative) primary = 'NO_ALTERNATIVE';
    else primary = 'EXEC_FAILED';
  }

  secondarySet.delete(primary);
  return { primary, secondary: [...secondarySet] };
}

export type MissionOptions = {
  map?: Phase10MapCompleterModel;
  classic?: boolean;
  baseline?: Pick<EpisodeOptions, 'decide' | 'completer'>;
  choose?: (frame: Frame) => number;
  lookahead?: boolean;
  selectiveLookahead?: boolean;
  maxTutorBranches?: number;
  impactNoiseDeg?: number;
  maxDurationMs?: number;
  localization?: boolean;
  batteryRuntimeMs?: number;
  falseContactRate?: number;
  /** Measurement only. Not exposed to the policy or reward. */
  coverageSnapshots?: boolean;
  /** Phase 11A switch: true = unified HomeRoutePlan (heuristic), false = legacy (heuristic-legacy). */
  useUnifiedHomePlan?: boolean;
  /** When true, attach raw DecisionTrace[] inside final frame diagnostics (disabled by default to keep JSON compact). */
  includeDecisionTraces?: boolean;
  /** Also build the Spatial Policy v2 observation for every decision frame (true = default 'robot' patch frame). */
  observationV2?: boolean | Phase10SpatialOrientation;
  /** Phase 11D loop closure: 'diagnostic' (default, read-only) or capped 'boundedCorrection' (ADR-037). */
  loopClosureMode?: 'diagnostic' | 'boundedCorrection';
  /**
   * 'p10' runs the frozen pre-Phase-11 planner (tools/ml/phase10/p10, commit ee3f506) for a true
   * baseline; it has no DecisionTrace, so funnel and zone diagnostics stay empty. Default 'phase11'.
   */
  planner?: 'phase11' | 'p10';
  /** Phase 11 ablation switches (doc 25); undefined keeps each feature on. */
  useLookahead?: boolean;
  useZoneGraphRouting?: boolean;
  useRecoveryLadder?: boolean;
};

type ExploreSwitches = Pick<Phase10ExploreOptions, 'useUnifiedHomePlan' | 'useLookahead' | 'useZoneGraphRouting' | 'useRecoveryLadder'>;
type PlannerChoice = Readonly<{ planner: 'phase11' | 'p10'; switches: ExploreSwitches }>;

function plannerChoice(options: MissionOptions): PlannerChoice {
  return {
    planner: options.planner ?? 'phase11',
    switches: {
      useUnifiedHomePlan: options.useUnifiedHomePlan ?? true,
      useLookahead: options.useLookahead,
      useZoneGraphRouting: options.useZoneGraphRouting,
      useRecoveryLadder: options.useRecoveryLadder,
    },
  };
}

/** Starts the chosen planner inside AutonomyController without changing the app's startExplore API. */
function startPlanner(
  controller: unknown,
  choice: PlannerChoice,
  options: Phase10ExploreOptions,
): Phase10Explore | undefined {
  const internal = controller as {
    phase10Explore?: unknown;
    start(behavior: unknown): void;
  };
  if (choice.planner === 'p10') {
    const explore = new P10Explore({ decide: options.decide, budgetMs: options.budgetMs });
    internal.phase10Explore = explore;
    internal.start(explore);
    return undefined;
  }
  const explore = new Phase10Explore({ ...options, ...choice.switches });
  internal.phase10Explore = explore;
  internal.start(explore);
  return explore;
}

/** Progress is a potential difference. Repainting/revisiting the same wall cannot accumulate credit.
 * Training uses simulator truth only here. The robot decider receives the feature vector and mask alone. */
export function mission(spec: Scenario, options: MissionOptions = {}) {
  if (options.planner === 'p10' && options.map) throw new Error('The frozen p10 planner takes no geometry model');
  const world = scenario(spec);
  const hints = options.map && new GeometryHints(options.map);
  const config: EpisodeOptions = {
    ...world,
    ...options.baseline,
    localization: options.localization ?? true,
    reward,
    maxDurationMs: options.maxDurationMs,
    batteryRuntimeMs: options.batteryRuntimeMs,
  };
  if (options.impactNoiseDeg !== undefined || options.falseContactRate !== undefined) {
    config.noise = {
      ...world.noise,
      ...(options.impactNoiseDeg !== undefined && { impactDirectionNoiseDeg: options.impactNoiseDeg }),
      ...(options.falseContactRate !== undefined && { headCollisionRate: options.falseContactRate }),
    };
  }

  let latest!: EpisodeView;
  let lastHeading = Math.PI / 2;
  let turns = 0;
  let errorIntegral = 0;
  let previousMs = 0;
  let previousScore = 0;
  let lastMoved = 0;
  let checkpoint = { x: 0, y: 0 };
  let stuck = 0;
  let recoveries = 0;
  let stalls = 0;
  let stallActive = false;
  let first80 = -1;
  const milestonesS = [30, 60, 90, 120, 180];
  const coverageByTime: Record<string, number> = {};
  let forcedReserve = 0;
  let forcedNoOptions = 0;
  let voluntaryReturn = 0;
  let returnDecisionS = -1;
  let secondZoneS = -1;
  let thirdZoneS = -1;
  let perimeterClosed = false;
  let departed = false;
  let decisions = 0;
  const prefix: number[] = [];

  // Polygon-truth trajectory & incremental zone tracking (no X-axis bias)
  const trajectory: TrajectorySample[] = [];
  const liveVisitedZones = new Set<number>([world.truthLayout.homeZone]);
  const liveEnteredViaPortal = new Set<number>([world.truthLayout.homeZone]);
  const livePenetratedZones = new Set<number>([world.truthLayout.homeZone]);
  const liveDwellMs = new Map<number, number>(world.truthLayout.rooms.map(r => [r.id, 0]));
  const closedPortals = new Set<number>();
  let liveCurrentRoomId: number | null = world.truthLayout.homeZone;
  let lastDecisionVisitedCount = 1;
  let prevSample: TrajectorySample | undefined;

  // M0 DecisionTrace observer + portal funnel + tutor telemetry
  const decisionTraces: DecisionTrace[] = [];
  let exploreRef: Phase10Explore | undefined;
  let tutorBranchedCount = 0;
  let tutorAttempts = 0;
  let tutorOutsideMaskCount = 0;
  let tutorMarginSum = 0;
  let tutorDecisionCount = 0;

  // Track internal activeZone per truth room for WRONG_ZONE diagnostics
  const interiorActiveZonesByRoom = new Map<number, Set<number>>();
  let wrongZoneByJump = false;
  let lastInteriorRoomId: number | null = null;
  let lastInteriorActiveZone: number | null = null;

  const portalTrackers: PortalTracker[] = world.truthLayout.portals.map(portal => {
    const { mid, gap } = portalMidpointAndWidth(portal);
    return {
      portal,
      mid,
      gap,
      hadEvidence: false,
      hadHypothesis: false,
      hadCandidate: false,
      survivedTop12: false,
      selected: false,
    };
  });

  function checkPortalEvidence(view: EpisodeView): void {
    const { mapper, simulator } = view;
    const { x, y } = simulator.truePose;
    const res = mapper.grid.res;
    const tauOcc = mapper.params.tauOcc;
    for (const tr of portalTrackers) {
      if (tr.hadEvidence) continue;
      if (Math.hypot(x - tr.mid[0], y - tr.mid[1]) > 0.95) continue;
      let jambOccupied = 0;
      for (const ep of tr.portal.endpoints) {
        const ci = Math.floor(ep[0] / res);
        const cj = Math.floor(ep[1] / res);
        for (let dj = -6; dj <= 6; dj++) {
          for (let di = -6; di <= 6; di++) {
            if (mapper.grid.get(ci + di, cj + dj) > tauOcc) jambOccupied++;
          }
        }
      }
      if (jambOccupied >= 2) tr.hadEvidence = true;
    }
  }

  function observeDecisionTrace(trace: DecisionTrace): void {
    decisionTraces.push(trace);
    // Snapshot opening & wall-gap hypotheses against truth portals
    if (exploreRef) {
      const openings = exploreRef.hypotheses.openingHypotheses;
      const gaps = exploreRef.hypotheses.wallGaps;
      for (const tr of portalTrackers) {
        if (tr.hadHypothesis) continue;
        const matchR = Math.max(0.55, tr.gap * 0.75);
        const hitOpening = openings.some(op =>
          Math.hypot(op.x - tr.mid[0], op.y - tr.mid[1]) <= matchR
          || Math.hypot(op.throughPoint.x - tr.mid[0], op.throughPoint.y - tr.mid[1]) <= matchR + 0.25,
        );
        const hitGap = gaps.some(g => Math.hypot(g.x - tr.mid[0], g.y - tr.mid[1]) <= matchR);
        if (hitOpening || hitGap) tr.hadHypothesis = true;
      }
    }

    // Check candidate & selection stages of doorway funnel
    for (const tr of portalTrackers) {
      for (const cand of trace.candidates) {
        if (!candidateMatchesPortal(cand, trace.pose, tr, trace.tMs)) continue;
        const validBeforeTrunc = cand.reachable
          && cand.dropReason !== 'unreachable'
          && cand.dropReason !== 'cooldown'
          && cand.dropReason !== 'duplicate';
        if (validBeforeTrunc) tr.hadCandidate = true;
        if (cand.slot !== null && cand.dropReason === 'kept') {
          tr.survivedTop12 = true;
          if (trace.selectedSlot === cand.slot) tr.selected = true;
        }
      }
    }

    // Track interior zone consistency for WRONG_ZONE detection
    if (latest && trace.activeZone !== null && liveCurrentRoomId !== null) {
      const pt: Point = [latest.simulator.truePose.x, latest.simulator.truePose.y];
      const roomPortals = world.truthLayout.portals.filter(p => p.from === liveCurrentRoomId || p.to === liveCurrentRoomId);
      const clearOfPortals = roomPortals.length === 0
        || roomPortals.every(p => pointToSegmentDistance(pt, p.endpoints[0], p.endpoints[1]) >= 0.35);
      if (clearOfPortals) {
        let set = interiorActiveZonesByRoom.get(liveCurrentRoomId);
        if (!set) {
          set = new Set<number>();
          interiorActiveZonesByRoom.set(liveCurrentRoomId, set);
        }
        if (
          lastInteriorRoomId === liveCurrentRoomId
          && lastInteriorActiveZone !== null
          && lastInteriorActiveZone !== trace.activeZone
          && set.has(trace.activeZone)
        ) {
          wrongZoneByJump = true;
        }
        set.add(trace.activeZone);
        lastInteriorRoomId = liveCurrentRoomId;
        lastInteriorActiveZone = trace.activeZone;
      }
    }
  }

  config.onTick = view => {
    latest = view;
    const { simulator, mapper } = view;
    const { x, y, theta } = simulator.truePose;
    const t = simulator.nowMs;
    const pt: Point = [x, y];
    trajectory.push({ x, y, t });

    if (t > 0) errorIntegral += Math.hypot(mapper.pose.x - x, mapper.pose.y - y) * 0.1;
    turns += Math.abs(wrapRad(theta - lastHeading));
    lastHeading = theta;

    // Physically close any dynamic portal whose open interval has expired
    for (const portal of world.truthLayout.portals) {
      if (!portal.openIntervalsMs || closedPortals.has(portal.id)) continue;
      if (isPortalOpenAt(portal, t)) continue;
      const [a, b] = portal.endpoints;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const steps = Math.max(2, Math.ceil(len / 0.11));
      const r = 0.075;
      const points: Point[] = [];
      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        points.push([a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]);
      }
      const clearOfRobot = points.every(([px, py]) => Math.hypot(x - px, y - py) > r + 0.055);
      if (clearOfRobot) {
        let placedAll = true;
        for (const [px, py] of points) {
          if (!simulator.placeCircle(px, py, r)) placedAll = false;
        }
        if (placedAll) closedPortals.add(portal.id);
      }
    }

    // Incremental polygon-truth room tracking (never assumes maxZoneId)
    if (prevSample) {
      const prevPt: Point = [prevSample.x, prevSample.y];
      for (const portal of world.truthLayout.portals) {
        if (segmentIntersectsPortal(prevPt, pt, portal, t)) {
          if (liveCurrentRoomId === portal.from || liveEnteredViaPortal.has(portal.from)) liveEnteredViaPortal.add(portal.to);
          if (liveCurrentRoomId === portal.to || liveEnteredViaPortal.has(portal.to)) liveEnteredViaPortal.add(portal.from);
        }
      }
    }
    const currRoom = world.truthLayout.rooms.find(r => pointInPolygon(pt, r.polygon));
    if (currRoom) {
      liveCurrentRoomId = currRoom.id;
      if (prevSample && prevSample.t !== undefined) {
        liveDwellMs.set(currRoom.id, (liveDwellMs.get(currRoom.id) ?? 0) + Math.max(0, t - prevSample.t));
      }
      const roomPortals = world.truthLayout.portals.filter(p => p.from === currRoom.id || p.to === currRoom.id);
      const minPortalDist = roomPortals.length === 0
        ? Infinity
        : Math.min(...roomPortals.map(p => pointToSegmentDistance(pt, p.endpoints[0], p.endpoints[1])));
      if (minPortalDist >= 0.08) livePenetratedZones.add(currRoom.id);
      const portalOk = world.truthLayout.portals.length === 0 || liveEnteredViaPortal.has(currRoom.id);
      const dwellOk = currRoom.id === world.truthLayout.homeZone || (liveDwellMs.get(currRoom.id) ?? 0) >= 200;
      if (portalOk && livePenetratedZones.has(currRoom.id) && dwellOk) {
        liveVisitedZones.add(currRoom.id);
        if (liveVisitedZones.size >= 2 && secondZoneS < 0) secondZoneS = t / 1000;
        if (liveVisitedZones.size >= 3 && thirdZoneS < 0) thirdZoneS = t / 1000;
      }
    }
    prevSample = { x, y, t };

    if (t % 1000 === 0 && portalTrackers.length > 0) checkPortalEvidence(view);

    if (Math.hypot(x - checkpoint.x, y - checkpoint.y) > 0.12) {
      if (stallActive) recoveries++;
      stallActive = false;
      checkpoint = { x, y };
      lastMoved = t;
    } else if (t - lastMoved >= 5000) {
      if (!stallActive) { stalls++; stallActive = true; }
      stuck += 0.1;
    }
    if (options.coverageSnapshots && milestonesS.includes(t / 1000)) {
      coverageByTime['coverage' + t / 1000] = mapQuality(view).coverage;
    }
    if (t % 1000 === 0 && first80 < 0) {
      const { covered, surface } = view.coverage.exactCount();
      if (surface && covered >= 0.8 * surface) first80 = t / 1000;
    }
    if (Math.hypot(x, y) > 0.75) departed = true;
    if (departed && !view.returning && first80 >= 0 && Math.hypot(x, y) < 0.2) perimeterClosed = true;
  };

  function buildDiagnostics(actualHome: boolean, returned: boolean, success: boolean): {
    diagnostics: MissionDiagnostics;
    usefulZonesAndHome: boolean;
    usefulZonesCount: number;
    visitedZonesCount: number;
    rawHomeEtaMaxS: number;
    rawHomeEtaReturnS: number;
    rawHomeEtaGt60Count: number;
  } {
    if (latest && portalTrackers.length > 0) checkPortalEvidence(latest);
    const zoneEval = evaluateTruthZoneVisits(trajectory, world.truthLayout);
    const memoryZones = exploreRef?.memory.allZones ?? [];
    const homeMemZoneId = memoryZones[0]?.id ?? null;

    const portalRecords: PortalFunnelRecord[] = portalTrackers.map(tr => {
      const crossed = zoneEval.crossedPortals.has(tr.portal.id);
      let recordedInMemory = false;
      if (crossed && memoryZones.length >= 2) {
        const destId = tr.portal.from === world.truthLayout.homeZone ? tr.portal.to : tr.portal.from;
        const destRoom = world.truthLayout.rooms.find(r => r.id === destId);
        const hasZoneInDest = destRoom !== undefined && memoryZones.some(z =>
          z.id !== homeMemZoneId && (
            pointInPolygon([z.anchor.x, z.anchor.y], destRoom.polygon)
            || pointToSegmentDistance([z.anchor.x, z.anchor.y], tr.portal.endpoints[0], tr.portal.endpoints[1]) <= 0.85
          ),
        );
        recordedInMemory = hasZoneInDest || memoryZones.length >= zoneEval.visitedZones.size;
      }
      return {
        portalId: tr.portal.id,
        from: tr.portal.from,
        to: tr.portal.to,
        hadEvidence: tr.hadEvidence,
        hadHypothesis: tr.hadHypothesis,
        hadCandidate: tr.hadCandidate,
        survivedTop12: tr.survivedTop12,
        selected: tr.selected,
        crossed,
        recordedInMemory,
      };
    });

    const doorwayFunnel: DoorwayFunnelSummary = {
      totalPortals: portalRecords.length,
      hadEvidence: portalRecords.filter(p => p.hadEvidence).length,
      hadHypothesis: portalRecords.filter(p => p.hadHypothesis).length,
      hadCandidate: portalRecords.filter(p => p.hadCandidate).length,
      survivedTop12: portalRecords.filter(p => p.survivedTop12).length,
      selected: portalRecords.filter(p => p.selected).length,
      crossed: portalRecords.filter(p => p.crossed).length,
      recordedInMemory: portalRecords.filter(p => p.recordedInMemory).length,
      perPortal: portalRecords,
    };

    // Detect false zone merge across distinct non-home truth rooms or spurious over-fragmentation
    let falseMerge = false;
    const seenNonHomeMemZones = new Map<number, number>();
    for (const [roomId, memIds] of interiorActiveZonesByRoom) {
      if (roomId === world.truthLayout.homeZone) continue;
      for (const memId of memIds) {
        if (memId === homeMemZoneId) continue;
        const prevRoom = seenNonHomeMemZones.get(memId);
        if (prevRoom !== undefined && prevRoom !== roomId) falseMerge = true;
        else seenNonHomeMemZones.set(memId, roomId);
      }
    }
    const overFragmented = memoryZones.length > world.truthLayout.rooms.length + 1;
    const wrongZoneDetected = wrongZoneByJump || falseMerge || overFragmented;

    const failure = classifyMissionFailure({
      truthLayout: world.truthLayout,
      visitedZones: zoneEval.visitedZones,
      allZonesVisited: zoneEval.allZonesVisited,
      actualHome,
      returned,
      success,
      forcedReserve,
      forcedNoOptions,
      portalRecords,
      decisionTraces,
      wrongZoneDetected,
    });

    // Raw unsaturated homeEtaRawS summary (Guide Section 2.2)
    const rawEtas = decisionTraces.map(t => t.homeEtaRawS).filter((v): v is number => v !== null && Number.isFinite(v));
    const firstReturnTrace = decisionTraces.find(t => t.selectedAction === 'ReturnHome');
    const reserves = decisionTraces.map(t => t.reserveS).filter(Number.isFinite);
    const rawHomeEtaS: RawHomeEtaSummary = {
      count: rawEtas.length,
      maxS: rawEtas.length ? Math.max(...rawEtas) : null,
      minS: rawEtas.length ? Math.min(...rawEtas) : null,
      firstReturnS: firstReturnTrace?.homeEtaRawS ?? null,
      gt60Count: rawEtas.filter(v => v > 60).length,
      reserveMinS: reserves.length ? Math.min(...reserves) : null,
    };

    const selectedActionCounts: Record<string, number> = {};
    let returnDecisions = 0;
    let lastReturnReason: string | null = null;
    for (const tr of decisionTraces) {
      if (tr.selectedAction) selectedActionCounts[tr.selectedAction] = (selectedActionCounts[tr.selectedAction] ?? 0) + 1;
      if (tr.selectedAction === 'ReturnHome') returnDecisions++;
      if (tr.returnReason !== null) lastReturnReason = tr.returnReason;
    }

    const usefulZonesAndHome = zoneEval.allZonesUseful && actualHome && departed;
    const diagnostics: MissionDiagnostics = {
      familyId: world.truthLayout.familyId,
      canonicalSignature: world.truthLayout.canonicalSignature,
      rotationDeg: world.truthLayout.rotationDeg,
      reflected: world.truthLayout.reflected,
      primaryFailureCode: failure.primary,
      secondaryFailureFlags: failure.secondary,
      doorwayFunnel,
      visitedZones: [...zoneEval.visitedZones].sort((a, b) => a - b),
      usefulZones: [...zoneEval.usefulZones].sort((a, b) => a - b),
      perZone: zoneEval.perZone,
      usefulZonesAndHome,
      rawHomeEtaS,
      tutorSummary: {
        totalDecisions: tutorDecisionCount,
        branchedDecisions: tutorBranchedCount,
        bestOutsideMaskCount: tutorOutsideMaskCount,
        meanMargin: tutorDecisionCount > 0 ? tutorMarginSum / tutorDecisionCount : 0,
      },
      traceSummary: {
        count: decisionTraces.length,
        returnDecisions,
        maxHomeEtaRawS: rawHomeEtaS.maxS,
        minReserveS: rawHomeEtaS.reserveMinS,
        lastReturnReason,
        selectedActionCounts,
      },
      ...(options.includeDecisionTraces ? { decisionTraces } : {}),
    };

    return {
      diagnostics,
      usefulZonesAndHome,
      usefulZonesCount: zoneEval.usefulZones.size,
      visitedZonesCount: zoneEval.visitedZones.size,
      rawHomeEtaMaxS: rawHomeEtaS.maxS ?? -1,
      rawHomeEtaReturnS: rawHomeEtaS.firstReturnS ?? -1,
      rawHomeEtaGt60Count: rawHomeEtaS.gt60Count,
    };
  }

  function frame(view: EpisodeView, done: boolean, returned = false): Frame {
    const { simulator, mapper, batteryRuntimeMs } = view;
    const { x, y } = simulator.truePose;
    const t = simulator.nowMs;
    const home = Math.hypot(x, y);
    const q = mapQuality(view);
    const contacts = simulator.impactCount + view.softContacts;
    const actualHome = returned && home <= 0.15;
    const entered = liveVisitedZones.size;
    const zoneFraction = entered / world.zones;
    const progress = clip(q.coverage / 0.6) * clip(q.precision / 0.8);
    const allZones = entered === world.zones;
    const zonesAndHome = allZones && actualHome && departed;
    // One-time progress via differences of a running score. Extra credit for reaching
    // the last connected room and bringing that exploration back to the true base.
    const score = 12 * q.coverage + 2 * q.free + 2 * (entered - 1) + Number(perimeterClosed)
      + (entered >= 3 ? 2 : 0) + (world.zones > 1 && zonesAndHome ? 3 * progress : 0)
      - 0.009 * q.falseWalls - 0.025 * contacts - 0.10 * view.knownContacts - 0.35 * stalls
      - 0.012 * errorIntegral - 0.003 * turns - 0.055 * stuck - 0.001 * t / 1000
      + (done ? actualHome && departed ? 5 * progress - 2 * (1 - progress) : -3 - 2 * Number(returned) : 0);
    const minCoverage = [0.25, 0.35, 0.5, 0.5, 0.5, 0.45, 0.4, 0.4, 0.35, 0.3][spec.stage - 1] ?? 0.3;
    const success = q.coverage >= minCoverage
      && q.precision >= 0.65 && zoneFraction === 1 && (spec.stage < 9 || actualHome);

    let diagnostics: MissionDiagnostics | undefined;
    let extraMetrics: Record<string, number> = {};
    if (done) {
      const diag = buildDiagnostics(actualHome, returned, success);
      diagnostics = diag.diagnostics;
      extraMetrics = {
        usefulZonesAndHome: Number(diag.usefulZonesAndHome),
        usefulZones: diag.usefulZonesCount,
        usefulZoneFraction: diag.usefulZonesCount / world.zones,
        rawHomeEtaMaxS: diag.rawHomeEtaMaxS,
        rawHomeEtaReturnS: diag.rawHomeEtaReturnS,
        rawHomeEtaGt60Count: diag.rawHomeEtaGt60Count,
        bestOutsideMaskCount: tutorOutsideMaskCount,
        ...(options.maxTutorBranches !== undefined && { tutorBranches: tutorBranchedCount }),
      };
    }

    const result: Frame = {
      features: Array(304).fill(0),
      mask: Array(12).fill(0),
      teacher: -1,
      privileged: [
        q.coverage, q.precision, q.free, clip(home / 10), clip(1 - t / batteryRuntimeMs),
        clip(Math.hypot(mapper.pose.x - x, mapper.pose.y - y)), zoneFraction, clip(stuck / 30),
      ],
      dt: (t - previousMs) / 1000,
      reward: score - previousScore,
      done,
      success,
      metrics: {
        ...q,
        forcedReserve,
        forcedNoOptions,
        voluntaryReturn,
        returnDecisionS,
        secondZoneS,
        thirdZoneS,
        departedHome: Number(departed && actualHome),
        falseHome: Number(returned && !actualHome),
        allZones: Number(allZones),
        zonesAndHome: Number(zonesAndHome),
        contacts,
        turns,
        stuck,
        stalls,
        recoveries,
        first80,
        entered,
        zoneFraction,
        home,
        actualHome: Number(actualHome),
        returned: Number(returned),
        decisions,
        score,
        elapsed: t / 1000,
        ...extraMetrics,
      },
      ...(diagnostics ? { diagnostics } : {}),
    };
    previousMs = t;
    previousScore = score;
    return result;
  }

  const v2Builder = options.observationV2 ? new SpatialObservationV2Builder() : undefined;
  if (!options.classic && !options.baseline) {
    config.start = (controller, getView) => {
      const decide: Phase10Decide = (state, mask) => {
        const view = getView();
        // Phase10Explore already applied the hints at each candidate's evidence point (ADR-038).
        const features = state;
        const step = frame(view, false);
        step.features = Array.from(features);
        step.mask = Array.from(mask);
        if (v2Builder) {
          const context = exploreRef?.lastDecisionContext;
          if (!context) throw new Error('Spatial v2 observation needs the Phase 10 decision context');
          v2Builder.build({
            pose: context.pose,
            nowMs: context.nowMs,
            grid: context.grid,
            memory: exploreRef!.memory,
            hypotheses: exploreRef!.hypotheses,
            v1Features: features,
            mask,
            candidates: context.plan.candidates,
            remainingS: context.plan.remainingS,
            costMapRes: context.costMapRes,
            orientation: typeof options.observationV2 === 'string' ? options.observationV2 : undefined,
          });
          step.obsV2 = v2Builder.pack();
        }
        const justEnteredRoom = liveVisitedZones.size > lastDecisionVisitedCount;
        lastDecisionVisitedCount = liveVisitedZones.size;
        const tutorResult = selectPrivilegedTutorAction({
          view,
          features,
          mask,
          coverage: step.metrics.coverage!,
          truthLayout: world.truthLayout,
          visitedZones: liveVisitedZones,
          currentRoomId: liveCurrentRoomId,
          config,
          prefix,
          map: options.map,
          useSelectiveBranching: Boolean(options.lookahead || options.selectiveLookahead)
            && tutorAttempts < (options.maxTutorBranches ?? Infinity),
          justEnteredRoom,
          planner: plannerChoice(options),
        });
        if (tutorResult.branchReason) tutorAttempts++;
        tutorDecisionCount++;
        if (tutorResult.usedBranching) tutorBranchedCount++;
        if (tutorResult.bestOutsideMask) tutorOutsideMaskCount++;
        tutorMarginSum += tutorResult.margin;
        step.teacher = tutorResult.action;
        const action = options.choose?.(step) ?? bestCandidate(features, mask);
        if (features[16 + 24 * action + 9]) {
          returnDecisionS = view.simulator.nowMs / 1000;
          if (mask.reduce((sum, bit) => sum + bit, 0) > 1) voluntaryReturn = 1;
          else if (features[6] === 0) forcedReserve = 1;
          else forcedNoOptions = 1;
        }
        decisions++;
        prefix.push(action);
        return action;
      };

      // Wire the planner with the M0 onDecision observer and the Phase 11 ablation switches
      // without modifying app/src/brain/behaviors/AutonomyController.ts.
      exploreRef = startPlanner(controller, plannerChoice(options), {
        decide,
        geometryHints: hints,
        loopClosureMode: options.loopClosureMode,
        onDecision: observeDecisionTrace,
        missionId: `${spec.split}-s${spec.stage}-seed${spec.seed}`,
      });
    };
  }

  const { metrics } = runEpisode(config);
  if (exploreRef?.geometryHintsFailed) throw new Error('Phase 10 geometry inference failed');
  const poseCorrections = exploreRef?.poseCorrections ?? 0;
  const final = frame(latest, true, metrics.returnedHome);
  if (options.coverageSnapshots) {
    for (const seconds of milestonesS) {
      // After termination, no new wall coverage can accumulate at later horizons.
      final.metrics['coverage' + seconds] = coverageByTime['coverage' + seconds] ?? final.metrics.coverage!;
    }
    final.metrics.returnSeconds = metrics.returnStartMs === undefined
      ? -1 : (metrics.durationMs - metrics.returnStartMs) / 1000;
  }
  final.metrics.ate = metrics.ate;
  final.metrics.poseCorrections = poseCorrections;
  final.metrics.wallCellsPerContact = metrics.wallCovered / Math.max(1, metrics.exploreContacts);
  final.metrics.coveragePerMinute = metrics.wallCoveragePerMinute;
  return final;
}
