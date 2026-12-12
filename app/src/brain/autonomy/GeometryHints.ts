import type { ChunkedGrid } from '../map/ChunkedGrid';
import type { Pose } from '../map/params';
import { extractMapFeatures, MAP_CROP, MAP_FEATURE_CHANNELS, mapCropOrigin } from '../map/mlFeatures';
import type { Phase10MapCompleterModel } from '../ml/phase10Index';
import {
  PHASE10_ACTIONS,
  PHASE10_CANDIDATE_DIM,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_MAP_V2_CHANNELS,
  type Phase10Action,
} from '../../shared/phase10';
import { PHASE10_PARAMS, clamp01 } from './types';

const DEFAULT_CACHE_TTL_MS = 2000;
const DEFAULT_MIN_POSE_MARGIN_CELLS = 12;
const WINDOW_RADIUS = 2;
const WINDOW_SPAN = WINDOW_RADIUS * 2 + 1; // 5

// Deterministic precomputed 5x5 Gaussian kernel (sigma = 1.0 cell) for distance-weighted aggregation.
const GAUSSIAN_5X5_WEIGHTS = (() => {
  const weights = new Float32Array(WINDOW_SPAN * WINDOW_SPAN);
  const twoSigmaSq = 2.0; // sigma = 1.0 cell
  for (let dy = -WINDOW_RADIUS; dy <= WINDOW_RADIUS; dy++) {
    for (let dx = -WINDOW_RADIUS; dx <= WINDOW_RADIUS; dx++) {
      weights[(dy + WINDOW_RADIUS) * WINDOW_SPAN + (dx + WINDOW_RADIUS)] = Math.exp(
        -(dx * dx + dy * dy) / twoSigmaSq,
      );
    }
  }
  return weights;
})();

/**
 * Per-candidate geometry query metadata separating the executable `navigationTarget` from the
 * geometric `evidencePoint` (e.g., doorway center, corner intersection, obstacle surface).
 * Obtained strictly from the robot's map and hypotheses, never from simulator truth (Section 9.1).
 */
export type EvidencePointMeta = Readonly<{
  slot: number;
  navigationTarget: { x: number; y: number };
  evidencePoint: { x: number; y: number };
  action: Phase10Action;
}>;

/** Local 5x5 pooling mode around each queried crop cell. */
export type GeometryAggregationMode = 'max' | 'distanceWeighted';

/** Per-slot instrumentation payload for auditing where geometry hints sample the map crop. */
export type GeometryQueryDiagnostic = Readonly<{
  slot: number;
  action: Phase10Action | 'unknown';
  channel: number;
  usedEvidencePoint: boolean;
  aggregation: GeometryAggregationMode;
  navigationTarget?: Readonly<{ x: number; y: number }>;
  evidencePoint?: Readonly<{ x: number; y: number }>;
  reconstructedPoint: Readonly<{ x: number; y: number }>;
  queryPoint: Readonly<{ x: number; y: number }>;
  /** Crop coordinates (col, row) of the sampled point (may be out of crop bounds). */
  queryCell: readonly [number, number];
  queryInCrop: boolean;
  /** Crop coordinates (col, row) of the legacy bearing+distance projection. */
  reconstructedCell: readonly [number, number];
  reconstructedInCrop: boolean;
  /** Euclidean cell distance between legacy reconstructed cell and actual query cell. */
  cellError: number;
  /** Ratio of candidate feature distance (route-cost proxy) to radial distance to evidencePoint. */
  routeToRadialRatio?: number;
  evidence: number;
  uncertainty: number;
}>;

/** Optional controls for explicit evidence-point lookup, pooling, cache invalidation, and diagnostics. */
export type GeometryHintsApplyOptions = Readonly<{
  /**
   * Optional per-slot evidence point metadata. When present for a slot, map probability channels
   * are queried directly at `evidencePoint` in world->crop coordinates instead of projecting
   * `route.cost * res` along bearing.
   */
  evidencePoints?: readonly (EvidencePointMeta | null | undefined)[];
  /** 5x5 local window aggregation mode (defaults to `'max'` to preserve historical v1/v3 behavior). */
  aggregation?: GeometryAggregationMode;
  /** Monotonic coordinate-frame epoch (e.g. SLAM re-anchor or map reset). Changes invalidate cache. */
  frameEpoch?: number;
  /**
   * Minimum margin in cells between the robot pose and the cached crop edges before forcing a fresh
   * inference (default: 12 cells). Set `<= 0` to disable pose-margin invalidation.
   */
  minPoseMarginCells?: number;
  /** Maximum cache lifetime in ms before refreshing inference (default: 2000). */
  cacheTtlMs?: number;
  /** Optional diagnostic callback invoked once per non-ReturnHome valid candidate slot. */
  onDiagnostic?: (diagnostic: GeometryQueryDiagnostic) => void;
}>;

function findEvidenceMeta(
  evidencePoints: readonly (EvidencePointMeta | null | undefined)[] | undefined,
  slot: number,
): EvidencePointMeta | undefined {
  if (!evidencePoints) return undefined;
  const direct = evidencePoints[slot];
  if (direct && direct.slot === slot) return direct;
  for (let idx = 0; idx < evidencePoints.length; idx++) {
    const entry = evidencePoints[idx];
    if (entry && entry.slot === slot) return entry;
  }
  return undefined;
}

function actionFromOneHot(state: Float32Array, offset: number): Phase10Action | 'unknown' {
  for (let a = 0; a < PHASE10_ACTIONS.length; a++) {
    if (state[offset + a] === 1) return PHASE10_ACTIONS[a]!;
  }
  return 'unknown';
}

function channelForSlot(state: Float32Array, offset: number, meta?: EvidencePointMeta): number {
  if (state[offset + 1]) return 4; // InvestigateOpening -> openingProb
  if (state[offset + 2]) return 3; // ConfirmCorner -> cornerProb
  if (state[offset + 5]) return 5; // InspectObstacle -> isolatedObstacleProb
  if (meta) {
    if (meta.action === 'InvestigateOpening') return 4;
    if (meta.action === 'ConfirmCorner') return 3;
    if (meta.action === 'InspectObstacle') return 5;
  }
  return 0; // wallProb
}

/** Optional calibrated map hints. Only change the candidate feature copy, never reachability or occupancy. */
export class GeometryHints {
  private readonly crop = new Float32Array(MAP_CROP ** 2 * MAP_FEATURE_CHANNELS);
  private readonly predictions = new Float32Array(MAP_CROP ** 2 * PHASE10_MAP_V2_CHANNELS.length);
  private readonly features = new Float32Array(PHASE10_FEATURE_DIM);
  private lastMs = -Infinity;
  private lastGrid?: ChunkedGrid;
  private lastFrameEpoch?: number;
  private i0 = 0;
  private j0 = 0;

  constructor(private readonly model: Phase10MapCompleterModel) {}

  /** Explicitly invalidates cached map predictions so the next call runs a fresh forward pass. */
  invalidateCache(): void {
    this.lastMs = -Infinity;
    this.lastGrid = undefined;
    this.lastFrameEpoch = undefined;
  }

  /**
   * Applies calibrated map-completer hints to a copy of `state` without mutating confirmed occupancy.
   * Preserves historical v1/v3 projection & 5x5 max-pooling when `options` is omitted.
   */
  apply(
    state: Float32Array,
    mask: Uint8Array,
    grid: ChunkedGrid,
    pose: Readonly<Pose>,
    nowMs: number,
    options?: GeometryHintsApplyOptions,
  ): Float32Array | undefined {
    const ttlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const minMargin = options?.minPoseMarginCells ?? DEFAULT_MIN_POSE_MARGIN_CELLS;
    const frameChanged = options?.frameEpoch !== undefined && options.frameEpoch !== this.lastFrameEpoch;
    const gridChanged = this.lastGrid !== undefined && this.lastGrid !== grid;
    const timeExpired = nowMs - this.lastMs >= ttlMs || nowMs < this.lastMs;

    let poseLeftMargin = false;
    if (!timeExpired && !frameChanged && !gridChanged && minMargin > 0) {
      const poseCi = Math.floor(pose.x / grid.res) - this.i0;
      const poseCj = Math.floor(pose.y / grid.res) - this.j0;
      poseLeftMargin =
        poseCi < minMargin ||
        poseCj < minMargin ||
        poseCi >= MAP_CROP - minMargin ||
        poseCj >= MAP_CROP - minMargin;
    }

    if (timeExpired || frameChanged || gridChanged || poseLeftMargin) {
      const { i0, j0 } = mapCropOrigin(pose, grid.res);
      extractMapFeatures(grid, i0, j0, this.crop);
      if (!this.model.forward(this.crop, this.predictions).ok) return undefined;
      this.i0 = i0;
      this.j0 = j0;
      this.lastMs = nowMs;
      this.lastGrid = grid;
      this.lastFrameEpoch = options?.frameEpoch;
    }

    const aggregation: GeometryAggregationMode = options?.aggregation ?? 'max';
    const evidencePoints = options?.evidencePoints;
    const onDiagnostic = options?.onDiagnostic;
    const outChannels = PHASE10_MAP_V2_CHANNELS.length;

    this.features.set(state);
    for (let k = 0; k < mask.length; k++) {
      if (!mask[k]) continue;
      const o = PHASE10_GLOBAL_DIM + k * PHASE10_CANDIDATE_DIM;
      const meta = findEvidenceMeta(evidencePoints, k);
      if (state[o + 9] || meta?.action === 'ReturnHome') continue; // ReturnHome omits hints

      const bearing = pose.theta + Math.atan2(state[o + 11]!, state[o + 12]!);
      const d = state[o + 10]! * PHASE10_PARAMS.normCandidateDistanceM;
      const reconstructedX = pose.x + d * Math.cos(bearing);
      const reconstructedY = pose.y + d * Math.sin(bearing);
      const recI = Math.floor(reconstructedX / grid.res) - this.i0;
      const recJ = Math.floor(reconstructedY / grid.res) - this.j0;

      const queryX = meta ? meta.evidencePoint.x : reconstructedX;
      const queryY = meta ? meta.evidencePoint.y : reconstructedY;
      const i = Math.floor(queryX / grid.res) - this.i0;
      const j = Math.floor(queryY / grid.res) - this.j0;
      const queryInCrop = i >= 0 && j >= 0 && i < MAP_CROP && j < MAP_CROP;
      const channel = channelForSlot(state, o, meta);

      let evidence = 0;
      let uncertainty = 0;

      if (queryInCrop) {
        const yMin = Math.max(0, j - WINDOW_RADIUS);
        const yMax = Math.min(MAP_CROP - 1, j + WINDOW_RADIUS);
        const xMin = Math.max(0, i - WINDOW_RADIUS);
        const xMax = Math.min(MAP_CROP - 1, i + WINDOW_RADIUS);

        if (aggregation === 'distanceWeighted') {
          let wSum = 0;
          let probSum = 0;
          let uncSum = 0;
          for (let y = yMin; y <= yMax; y++) {
            const ky = (y - j + WINDOW_RADIUS) * WINDOW_SPAN;
            for (let x = xMin; x <= xMax; x++) {
              const w = GAUSSIAN_5X5_WEIGHTS[ky + (x - i + WINDOW_RADIUS)]!;
              const p = (y * MAP_CROP + x) * outChannels;
              probSum += w * this.predictions[p + channel]!;
              uncSum += w * this.predictions[p + 6]!;
              wSum += w;
            }
          }
          if (wSum > 0) {
            evidence = probSum / wSum;
            uncertainty = uncSum / wSum;
          }
        } else {
          for (let y = yMin; y <= yMax; y++) {
            for (let x = xMin; x <= xMax; x++) {
              const p = (y * MAP_CROP + x) * outChannels;
              const probability = this.predictions[p + channel]!;
              if (probability > evidence) {
                evidence = probability;
                uncertainty = this.predictions[p + 6]!;
              }
            }
          }
        }

        if (channel === 0 && evidence > 0 && evidence < 1) {
          evidence = 1 / (1 + ((1 - evidence) / evidence) ** (1 / this.model.wallTemperature));
        }

        this.features[o + 14] = clamp01(state[o + 14]! + 0.2 * evidence * (1 - uncertainty));
        this.features[o + 15] = clamp01(0.8 * state[o + 15]! + 0.2 * uncertainty);
      }

      if (onDiagnostic) {
        const reconstructedInCrop = recI >= 0 && recJ >= 0 && recI < MAP_CROP && recJ < MAP_CROP;
        const radialM = meta ? Math.hypot(meta.evidencePoint.x - pose.x, meta.evidencePoint.y - pose.y) : undefined;
        onDiagnostic({
          slot: k,
          action: meta?.action ?? actionFromOneHot(state, o),
          channel,
          usedEvidencePoint: Boolean(meta),
          aggregation,
          navigationTarget: meta?.navigationTarget,
          evidencePoint: meta?.evidencePoint,
          reconstructedPoint: { x: reconstructedX, y: reconstructedY },
          queryPoint: { x: queryX, y: queryY },
          queryCell: [i, j],
          queryInCrop,
          reconstructedCell: [recI, recJ],
          reconstructedInCrop,
          cellError: Math.hypot(recI - i, recJ - j),
          routeToRadialRatio: radialM !== undefined && radialM > 1e-6 ? d / radialM : undefined,
          evidence,
          uncertainty,
        });
      }
    }
    return this.features;
  }

  /**
   * Explicit evidence-point entry point (Section 9.1): queries map channels at each candidate's
   * `evidencePoint` directly in world->crop coordinates instead of projecting `route.cost * res`.
   */
  applyWithEvidence(
    state: Float32Array,
    mask: Uint8Array,
    grid: ChunkedGrid,
    pose: Readonly<Pose>,
    nowMs: number,
    evidencePoints: readonly (EvidencePointMeta | null | undefined)[],
    options?: Omit<GeometryHintsApplyOptions, 'evidencePoints'>,
  ): Float32Array | undefined {
    return this.apply(state, mask, grid, pose, nowMs, { ...options, evidencePoints });
  }
}

/**
 * Backward-compatible helper wrapping `GeometryHints.apply`.
 * Preserves legacy bearing+distance projection and 5x5 max-pooling by default, and accepts
 * optional `evidencePoints`, `aggregation`, `frameEpoch`, `minPoseMarginCells`, and `onDiagnostic`.
 */
export function applyPhase10GeometryHints(
  hints: GeometryHints,
  state: Float32Array,
  mask: Uint8Array,
  grid: ChunkedGrid,
  pose: Readonly<Pose>,
  nowMs: number,
  options?: GeometryHintsApplyOptions,
): Float32Array | undefined {
  return hints.apply(state, mask, grid, pose, nowMs, options);
}

/**
 * Explicit evidence-point helper (Section 9.1): samples map probability channels directly at each
 * candidate's `evidencePoint` in world->crop coordinates instead of projecting route cost along bearing.
 */
export function applyPhase10GeometryHintsWithEvidence(
  hints: GeometryHints,
  state: Float32Array,
  mask: Uint8Array,
  grid: ChunkedGrid,
  pose: Readonly<Pose>,
  nowMs: number,
  evidencePoints: readonly (EvidencePointMeta | null | undefined)[],
  options?: Omit<GeometryHintsApplyOptions, 'evidencePoints'>,
): Float32Array | undefined {
  return hints.applyWithEvidence(state, mask, grid, pose, nowMs, evidencePoints, options);
}
