// Phase 12A Spatial Policy v2 observation builder (featureVersion 2, docs/24-training.md).
// The ONE implementation shared by the simulator bridge (tools/ml/phase10/mission.ts) and any app
// consumer, so training and inference features cannot drift. Pure: time, grid, memory and the
// candidate set come in as parameters; no Date.now(), I/O or React.

import { wrapRad } from '../../shared/angles';
import {
  encodeLogEta,
  encodeLogEtaWithFlags,
  PHASE10_ACTION_COUNT,
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_CANDIDATE_V2_DIM,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_GRAPH_NEIGHBOR_DIM,
  PHASE10_GRAPH_NEIGHBORS,
  PHASE10_GRAPH_SUMMARY_DIM,
  PHASE10_SPATIAL_PATCH_LEN,
  type Phase10SpatialOrientation,
} from '../../shared/phase10';
import type { ChunkedGrid } from '../map/ChunkedGrid';
import { OBSERVED_MIN_ABS_L } from '../map/mlFeatures';
import type { Pose } from '../map/params';
import {
  extractSpatialPatchV2,
  type SpatialPointEvidence,
  type SpatialPolicyInput,
  type SpatialTimedPointEvidence,
} from '../ml/phase10SpatialPolicy';
import type { SessionMemory } from './SessionMemory';
import type { StructureHypotheses } from './StructureHypotheses';
import { clamp01, clampSigned, PHASE10_PARAMS, type Phase10Candidate, type Phase10Params } from './types';

/** Packed layout: [spatial 8192 | global 16 | candidates 12*32 | mask 12 | graph 4*8 | graphMask 4 | summary 4]. */
export const SPATIAL_V2_PACKED_LAYOUT = {
  spatial: [0, PHASE10_SPATIAL_PATCH_LEN],
  global: [PHASE10_SPATIAL_PATCH_LEN, PHASE10_GLOBAL_DIM],
  candidates: [PHASE10_SPATIAL_PATCH_LEN + PHASE10_GLOBAL_DIM, PHASE10_CANDIDATE_SLOTS * PHASE10_CANDIDATE_V2_DIM],
  candidateMask: [
    PHASE10_SPATIAL_PATCH_LEN + PHASE10_GLOBAL_DIM + PHASE10_CANDIDATE_SLOTS * PHASE10_CANDIDATE_V2_DIM,
    PHASE10_CANDIDATE_SLOTS,
  ],
  graph: [
    PHASE10_SPATIAL_PATCH_LEN + PHASE10_GLOBAL_DIM + PHASE10_CANDIDATE_SLOTS * (PHASE10_CANDIDATE_V2_DIM + 1),
    PHASE10_GRAPH_NEIGHBORS * PHASE10_GRAPH_NEIGHBOR_DIM,
  ],
  graphMask: [
    PHASE10_SPATIAL_PATCH_LEN + PHASE10_GLOBAL_DIM + PHASE10_CANDIDATE_SLOTS * (PHASE10_CANDIDATE_V2_DIM + 1)
      + PHASE10_GRAPH_NEIGHBORS * PHASE10_GRAPH_NEIGHBOR_DIM,
    PHASE10_GRAPH_NEIGHBORS,
  ],
  graphSummary: [
    PHASE10_SPATIAL_PATCH_LEN + PHASE10_GLOBAL_DIM + PHASE10_CANDIDATE_SLOTS * (PHASE10_CANDIDATE_V2_DIM + 1)
      + PHASE10_GRAPH_NEIGHBORS * (PHASE10_GRAPH_NEIGHBOR_DIM + 1),
    PHASE10_GRAPH_SUMMARY_DIM,
  ],
} as const;
export const SPATIAL_V2_PACKED_LEN =
  SPATIAL_V2_PACKED_LAYOUT.graphSummary[0] + SPATIAL_V2_PACKED_LAYOUT.graphSummary[1]; // 8644

/** Default patch frame: robot-aligned, matching the robot-relative candidate bearings. */
export const SPATIAL_V2_DEFAULT_ORIENTATION: Phase10SpatialOrientation = 'robot';

export type SpatialObservationV2Source = Readonly<{
  pose: Readonly<Pose>;
  nowMs: number;
  grid: ChunkedGrid;
  memory: SessionMemory;
  hypotheses: StructureHypotheses;
  /** The v1 vector after GeometryHints (16 globals + 12 * 24); globals and shared scalars are reused. */
  v1Features: Float32Array;
  mask: Uint8Array;
  /** Candidates in slot order, as passed to the v1 decide callback. */
  candidates: readonly Phase10Candidate[];
  /** Planner remaining mission time in seconds (CandidatePlanOutput.remainingS). */
  remainingS: number;
  /** Resolution of the cost map used for `route.cost` (meters per cell). */
  costMapRes: number;
  orientation?: Phase10SpatialOrientation;
}>;

const PASSAGE_TRAVERSABILITY: Readonly<Record<string, number>> = {
  verified: 1,
  traversed: 0.8,
  candidate: 0.4,
  temporarilyBlocked: 0.1,
  rejected: 0,
};
const VISIT_SPLAT = [-1 / 3, 0, 1 / 3] as const;
const TURN_THRESHOLD_RAD = Math.PI / 6;

function sigmoid(l: number): number {
  return 1 / (1 + Math.exp(-l));
}

function routeGeometry(pose: Readonly<Pose>, c: Phase10Candidate): { lengthM: number; turns: number } {
  const pts = c.route?.waypoints;
  if (!pts || pts.length === 0) return { lengthM: Math.hypot(c.target.x - pose.x, c.target.y - pose.y), turns: 0 };
  let lengthM = 0;
  let turns = 0;
  let px = pose.x;
  let py = pose.y;
  let lastHeading = pose.theta;
  for (const p of pts) {
    const dx = p.x - px;
    const dy = p.y - py;
    const seg = Math.hypot(dx, dy);
    if (seg > 1e-6) {
      const h = Math.atan2(dy, dx);
      if (Math.abs(wrapRad(h - lastHeading)) > TURN_THRESHOLD_RAD) turns++;
      lastHeading = h;
      lengthM += seg;
      px = p.x;
      py = p.y;
    }
  }
  return { lengthM, turns };
}

function hypothesisConfidence(h: StructureHypotheses, id: number | undefined): number {
  if (id === undefined) return 0;
  for (const o of h.openingHypotheses) if (o.id === id) return o.confidence;
  for (const g of h.wallGaps) if (g.id === id) return g.confidence;
  for (const c of h.cornerHypotheses) if (c.id === id) return c.confidence;
  for (const w of h.wallSegments) if (w.id === id) return w.confidence;
  return 0;
}

/**
 * Builds the v2 policy observation into preallocated buffers. Deterministic: identical sources give
 * bit-identical outputs. Allocation is bounded (evidence point lists), one build per decision.
 */
export class SpatialObservationV2Builder {
  readonly spatialPatch = new Float32Array(PHASE10_SPATIAL_PATCH_LEN);
  readonly globalFeatures = new Float32Array(PHASE10_GLOBAL_DIM);
  readonly candidateFeatures = new Float32Array(PHASE10_CANDIDATE_SLOTS * PHASE10_CANDIDATE_V2_DIM);
  readonly candidateMask = new Uint8Array(PHASE10_CANDIDATE_SLOTS);
  readonly graphNeighbors = new Float32Array(PHASE10_GRAPH_NEIGHBORS * PHASE10_GRAPH_NEIGHBOR_DIM);
  readonly graphMask = new Uint8Array(PHASE10_GRAPH_NEIGHBORS);
  readonly graphSummary = new Float32Array(PHASE10_GRAPH_SUMMARY_DIM);
  readonly input: SpatialPolicyInput = {
    spatialPatch: this.spatialPatch,
    globalFeatures: this.globalFeatures,
    candidateFeatures: this.candidateFeatures,
    candidateMask: this.candidateMask,
    graphNeighbors: this.graphNeighbors,
    graphMask: this.graphMask,
    graphSummary: this.graphSummary,
  };

  constructor(readonly params: Phase10Params = PHASE10_PARAMS) {}

  build(src: SpatialObservationV2Source): SpatialPolicyInput {
    if (src.v1Features.length < PHASE10_FEATURE_DIM || src.mask.length < PHASE10_CANDIDATE_SLOTS) {
      throw new Error('v2 observation needs the 304-value v1 vector and a 12-slot mask');
    }
    this.buildPatch(src);
    this.globalFeatures.set(src.v1Features.subarray(0, PHASE10_GLOBAL_DIM));
    this.buildCandidates(src);
    this.buildGraph(src);
    return this.input;
  }

  /** Writes the observation in SPATIAL_V2_PACKED_LAYOUT order (masks as 0/1 floats). */
  pack(out: Float32Array = new Float32Array(SPATIAL_V2_PACKED_LEN)): Float32Array {
    if (out.length !== SPATIAL_V2_PACKED_LEN) throw new Error(`packed v2 observation needs ${SPATIAL_V2_PACKED_LEN} floats`);
    const L = SPATIAL_V2_PACKED_LAYOUT;
    out.set(this.spatialPatch, L.spatial[0]);
    out.set(this.globalFeatures, L.global[0]);
    out.set(this.candidateFeatures, L.candidates[0]);
    for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) out[L.candidateMask[0] + i] = this.candidateMask[i]!;
    out.set(this.graphNeighbors, L.graph[0]);
    for (let i = 0; i < PHASE10_GRAPH_NEIGHBORS; i++) out[L.graphMask[0] + i] = this.graphMask[i]!;
    out.set(this.graphSummary, L.graphSummary[0]);
    return out;
  }

  private buildPatch(src: SpatialObservationV2Source): void {
    const { grid, memory, hypotheses, nowMs } = src;
    const visitCell = this.params.visitCellSizeM;
    const visits: SpatialTimedPointEvidence[] = [];
    for (const v of memory.visitRecords) {
      const weight = clamp01(v.count / 3);
      for (const oy of VISIT_SPLAT) {
        for (const ox of VISIT_SPLAT) {
          visits.push({ x: (v.cx + 0.5 + ox) * visitCell, y: (v.cy + 0.5 + oy) * visitCell, timestampMs: v.lastAtMs, weight });
        }
      }
    }
    const trustedTrail: SpatialPointEvidence[] = memory.trustedBreadcrumbs.map(b => ({ x: b.x, y: b.y, strength: b.confidence }));
    const openings: SpatialPointEvidence[] = [];
    for (const o of hypotheses.openingHypotheses) {
      if (!o.traversed) openings.push({ x: o.x, y: o.y, strength: o.confidence });
    }
    for (const g of hypotheses.wallGaps) openings.push({ x: g.x, y: g.y, strength: 0.5 * g.confidence });
    const contactsOrFailures: SpatialPointEvidence[] = memory.recentContacts.map(c => ({ x: c.x, y: c.y, strength: 0.25 }));
    for (const f of memory.failedAttempts) contactsOrFailures.push({ x: f.x, y: f.y, strength: clamp01(f.count / 2) });
    const references: SpatialTimedPointEvidence[] = memory.reliableReferences.map(r => ({
      x: r.x, y: r.y, timestampMs: r.lastVerifiedAtMs, weight: r.confidence,
    }));

    const res = extractSpatialPatchV2({
      pose: src.pose,
      nowMs,
      orientation: src.orientation ?? SPATIAL_V2_DEFAULT_ORIENTATION,
      sourceCellM: grid.res,
      sampleOccupancy: (gx, gy) => {
        const l = grid.get(gx, gy);
        if (Math.abs(l) <= OBSERVED_MIN_ABS_L) return { occupied: 0, free: 0, observed: false };
        const p = sigmoid(l);
        return { occupied: l > 0 ? 2 * (p - 0.5) : 0, free: l < 0 ? 2 * (0.5 - p) : 0, observed: true };
      },
      visits,
      trustedTrail,
      openings,
      contactsOrFailures,
      references,
    }, this.spatialPatch);
    if (!res.ok) throw new Error(`v2 spatial patch failed: ${res.error}`);
  }

  private buildCandidates(src: SpatialObservationV2Source): void {
    const { pose, memory, hypotheses, v1Features, mask, candidates } = src;
    const params = this.params;
    this.candidateFeatures.fill(0);
    this.candidateMask.fill(0);
    const count = Math.min(candidates.length, PHASE10_CANDIDATE_SLOTS);
    const remainingS = Math.max(1, src.remainingS);
    const lostness = clamp01(1 - memory.localizationConfidence);
    for (let slot = 0; slot < count; slot++) {
      if (mask[slot] !== 1) continue;
      const c = candidates[slot]!;
      this.candidateMask[slot] = 1;
      const v1 = PHASE10_GLOBAL_DIM + slot * PHASE10_CANDIDATE_DIM;
      const o = slot * PHASE10_CANDIDATE_V2_DIM;
      const f = this.candidateFeatures;
      for (let a = 0; a < PHASE10_ACTION_COUNT; a++) f[o + a] = v1Features[v1 + a]!;
      const s = o + PHASE10_ACTION_COUNT;
      const { lengthM, turns } = routeGeometry(pose, c);
      const routeCostM = c.route ? c.route.cost * src.costMapRes : lengthM;
      const eta = encodeLogEtaWithFlags(c.travelTimeS, !c.route || c.uncertainty > 0.5);
      let pendingBehind = 0;
      if (c.zoneId !== undefined) {
        const z = memory.zoneGraph.getZone(c.zoneId);
        if (z) pendingBehind = clamp01((z.pendingFrontiers + z.pendingPassages) / 4);
      } else if (c.action === 'InvestigateOpening' || c.action === 'BridgeWallGap') {
        pendingBehind = 1;
      }
      f[s + 0] = clamp01(Math.hypot(c.target.x - pose.x, c.target.y - pose.y) / params.normCandidateDistanceM);
      f[s + 1] = clamp01(lengthM / params.normCandidateDistanceM);
      f[s + 2] = clamp01(routeCostM / params.normCandidateDistanceM);
      f[s + 3] = clamp01(turns / 8);
      f[s + 4] = clampSigned(v1Features[v1 + 11]!);
      f[s + 5] = clampSigned(v1Features[v1 + 12]!);
      f[s + 6] = v1Features[v1 + 13]!;
      f[s + 7] = v1Features[v1 + 14]!;
      f[s + 8] = v1Features[v1 + 15]!;
      f[s + 9] = eta.etaLog;
      f[s + 10] = eta.etaSaturated;
      f[s + 11] = eta.etaUncertain;
      f[s + 12] = clamp01((c.travelTimeS + c.homeCostS) / remainingS);
      f[s + 13] = pendingBehind;
      f[s + 14] = clamp01(memory.failedAttemptCount(c.target) / params.normAttempts);
      f[s + 15] = c.referenceId !== undefined || c.action === 'RecoverLocalization' || c.action === 'CloseLoop'
        ? lostness : 0;
      f[s + 16] = v1Features[v1 + 19]!;
      f[s + 17] = v1Features[v1 + 20]!;
      f[s + 18] = v1Features[v1 + 21]!;
      f[s + 19] = v1Features[v1 + 22]!;
      f[s + 20] = v1Features[v1 + 23]!;
      f[s + 21] = clamp01(hypothesisConfidence(hypotheses, c.hypothesisId));
    }
  }

  private buildGraph(src: SpatialObservationV2Source): void {
    const { pose, memory } = src;
    const params = this.params;
    this.graphNeighbors.fill(0);
    this.graphMask.fill(0);
    this.graphSummary.fill(0);
    const graph = memory.zoneGraph;
    const active = graph.activeZoneId;
    const speed = params.nominalMappingSpeedMps;
    const zoneWork = (id: number | null): number => {
      if (id === null) return 1;
      const z = graph.getZone(id);
      return z ? clamp01((z.pendingFrontiers + z.pendingPassages) / 4) : 0;
    };

    type Neighbor = { id: number; other: number | null; dist: number; row: number[] };
    const neighbors: Neighbor[] = [];
    const adjacent = new Set<number>([active]);
    let linked = 0;
    for (const p of memory.passageTracker.getPassages()) {
      if (p.a !== null && p.b !== null) linked++;
      if (p.state === 'rejected') continue;
      if (p.a !== active && p.b !== active) continue;
      const other = p.a === active ? p.b : p.a;
      if (other !== null) adjacent.add(other);
      const dx = p.center.x - pose.x;
      const dy = p.center.y - pose.y;
      const dist = Math.hypot(dx, dy);
      const rel = dist > 1e-6 ? wrapRad(Math.atan2(dy, dx) - pose.theta) : 0;
      const otherZone = other === null ? undefined : graph.getZone(other);
      neighbors.push({
        id: p.id,
        other,
        dist,
        row: [
          clamp01(dist / params.normCandidateDistanceM),
          clampSigned(Math.sin(rel)),
          clampSigned(Math.cos(rel)),
          zoneWork(other),
          other === null || (otherZone !== undefined && !otherZone.entered) ? 1 : 0,
          PASSAGE_TRAVERSABILITY[p.state] ?? 0,
          clamp01(p.recentFailures / 3),
          encodeLogEta(dist / speed),
        ],
      });
    }
    neighbors.sort((a, b) => a.dist - b.dist || a.id - b.id);
    for (let i = 0; i < Math.min(PHASE10_GRAPH_NEIGHBORS, neighbors.length); i++) {
      this.graphMask[i] = 1;
      this.graphNeighbors.set(neighbors[i]!.row, i * PHASE10_GRAPH_NEIGHBOR_DIM);
    }

    let distantZones = 0;
    let distantWork = 0;
    let minEtaS = Infinity;
    for (const z of graph.pendingZones) {
      if (adjacent.has(z.id)) continue;
      distantZones++;
      distantWork += z.pendingFrontiers + z.pendingPassages;
      const anchor = z.anchors[0];
      if (anchor) {
        const etaS = (Math.hypot(anchor.x - pose.x, anchor.y - pose.y) + Math.hypot(anchor.x, anchor.y)) / speed;
        if (etaS < minEtaS) minEtaS = etaS;
      }
    }
    const zones = graph.allZones.length;
    this.graphSummary[0] = clamp01(distantZones / params.normPendingZones);
    this.graphSummary[1] = clamp01(distantWork / 8);
    this.graphSummary[2] = Number.isFinite(minEtaS) ? encodeLogEta(minEtaS) : 0;
    this.graphSummary[3] = zones > 1 ? clamp01(linked / (zones - 1)) : 0;
  }
}

/** Zero-copy view of a packed observation as model input (the 0/1 masks are copied into bytes). */
export function unpackSpatialObservationV2(packed: Float32Array): SpatialPolicyInput {
  if (packed.length !== SPATIAL_V2_PACKED_LEN) throw new Error(`packed v2 observation needs ${SPATIAL_V2_PACKED_LEN} floats`);
  const L = SPATIAL_V2_PACKED_LAYOUT;
  const view = ([start, len]: readonly [number, number]) => packed.subarray(start, start + len);
  return {
    spatialPatch: view(L.spatial),
    globalFeatures: view(L.global),
    candidateFeatures: view(L.candidates),
    candidateMask: Uint8Array.from(view(L.candidateMask)),
    graphNeighbors: view(L.graph),
    graphMask: Uint8Array.from(view(L.graphMask)),
    graphSummary: view(L.graphSummary),
  };
}
