import { wrapRad } from '../../shared/angles';
import type { ChunkedGrid } from '../map/ChunkedGrid';
import type { Pose } from '../map/params';
import type { PredictedOccupancy } from '../map/predicted';
import { PLANNING_PARAMS, type Waypoint } from '../planning';

// Phase 9B policy input (doc 18 §4). Changing any constant or ordering below is a new featureVersion.
export const POLICY_FEATURE_VERSION = 1;
export const ACTION_SET_VERSION = 1;
export const EXPLORE_ACTIONS = [
  'GoToNearestFrontier', 'GoToLargestFrontier', 'ConfirmPredictedWall', 'WallFollowLeft', 'WallFollowRight',
  'RelocalizeAtKnownObstacle', 'ReturnHome',
] as const;
export type ExploreActionName = typeof EXPLORE_ACTIONS[number];

export const OBSERVATION = {
  crop: 15,
  channels: 3,
  scalars: 10,
  imageSize: 15 * 15 * 3,
  size: 15 * 15 * 3 + 10,
  /** Side of one crop cell; 15 cells cover 3 m centred on the robot. */
  cropCellM: 0.2,
  /** Sample points per crop-cell axis (4 × 4 = 16 map lookups per crop cell at 0.05 m map cells). */
  subsamples: 4,
  /** |L| at or below this is unknown (matches planning and mapPalette). */
  unknownMaxAbsL: PLANNING_PARAMS.unknownMaxAbsL,
  /** A frontier sample is a free cell (L below this) with a 4-connected unknown neighbour (doc 08 §2). */
  frontierFreeMaxL: PLANNING_PARAMS.frontierFreeMaxL,
  /** Scalar normalization: value / max, clipped to [0, 1]. */
  spreadMaxM: 0.5,
  collisionAgeMaxMs: 10_000,
  homeDistanceMaxM: 5,
  frontierDistanceMaxM: 5,
} as const;

/** Scalar slot indices inside the 685-vector (doc 18 §4 order). */
export const SCALAR = {
  spread: 675,
  collisionAge: 676,
  homeDistance: 677,
  homeBearing: 678,
  lastCollisionBearing: 679,
  nearestFrontierDistance: 680,
  nearestFrontierBearing: 681,
  largestFrontierDistance: 682,
  largestFrontierBearing: 683,
  battery: 684,
} as const;

const HOME: Waypoint = { x: 0, y: 0 };

export type PolicyObservationInput = {
  pose: Readonly<Pose>;
  grid: ChunkedGrid;
  nowMs: number;
  /** Battery fraction in [0, 1]. */
  batteryFraction: number;
  predicted?: PredictedOccupancy;
  /** Position spread (m); the baseline mapper has none, so the slot is 0. */
  spread?: number;
  /**
   * Time of the latest contact with any obstacle (hardware or soft). Doc 18 words slot 2 as a contact with a
   * known obstacle; featureVersion 1 counts every contact because the policy must see that it is deciding at
   * a contact (WallFollow), and the contact is mapped before the decision anyway.
   */
  lastCollisionMs?: number;
  /** World-frame direction of the latest contact (any obstacle). */
  lastCollisionDirRad?: number;
  nearestFrontier?: Waypoint;
  largestFrontier?: Waypoint;
};

/**
 * Writes the featureVersion 1 observation into `out` (length 685) without allocating.
 *
 * Image: NHWC [15, 15, 3], index (r*15 + c)*3 + ch. Row r grows forward and column c grows to the robot's
 * right; the robot is at the centre of cell (7, 7). Each crop cell is sampled at 4 × 4 points rotated
 * into the map frame. Channels:
 * 0 confirmed occupancy probability: per sample sigmoid(L), 0.5 when unknown; the cell takes the maximum
 *   when any sample leans occupied (L > 0.15, so thin walls survive), otherwise the mean;
 * 1 predicted occupancy: maximum `predicted.probabilityAt` over the samples, 0 when unavailable;
 * 2 frontier mask: 1 when any sample is a frontier cell.
 * Scalars (doc 18 order): spread/0.5 m; age of the latest contact (any obstacle)/10 s (1 = none or older); home distance/5 m;
 * home bearing/π; latest contact bearing/π (0 = none); nearest frontier distance/5 m (1 = none) and bearing/π;
 * largest frontier distance/5 m and bearing/π; battery fraction. Bearings are signed, counterclockwise
 * positive, relative to the robot heading. Every scalar is clipped.
 */
export function buildPolicyObservation(out: Float32Array, input: PolicyObservationInput): void {
  if (out.length !== OBSERVATION.size) throw new RangeError(`Observation buffer must hold ${OBSERVATION.size} values`);
  const { pose, grid, predicted } = input;
  const { crop, cropCellM, subsamples, unknownMaxAbsL } = OBSERVATION;
  const res = grid.res;
  const cos = Math.cos(pose.theta);
  const sin = Math.sin(pose.theta);
  const half = (crop - 1) / 2;
  const samples = subsamples * subsamples;
  for (let r = 0; r < crop; r++) {
    for (let c = 0; c < crop; c++) {
      let sum = 0;
      let max = 0;
      let occupied = false;
      let predictedMax = 0;
      let frontier = 0;
      for (let sy = 0; sy < subsamples; sy++) {
        const forward = (r - half + (sy + 0.5) / subsamples - 0.5) * cropCellM;
        for (let sx = 0; sx < subsamples; sx++) {
          const right = (c - half + (sx + 0.5) / subsamples - 0.5) * cropCellM;
          // Robot right is (sin θ, −cos θ); forward is (cos θ, sin θ).
          const x = pose.x + right * sin + forward * cos;
          const y = pose.y - right * cos + forward * sin;
          const i = Math.floor(x / res);
          const j = Math.floor(y / res);
          const l = grid.get(i, j);
          const p = Math.abs(l) <= unknownMaxAbsL ? 0.5 : 1 / (1 + Math.exp(-l));
          sum += p;
          if (p > max) max = p;
          if (l > unknownMaxAbsL) occupied = true;
          if (predicted) {
            const q = predicted.probabilityAt(i, j);
            if (q !== undefined && Number.isFinite(q) && q > predictedMax) predictedMax = Math.min(1, q);
          }
          if (frontier === 0 && isFrontierCell(grid, i, j)) frontier = 1;
        }
      }
      const index = (r * crop + c) * 3;
      out[index] = occupied ? max : sum / samples;
      out[index + 1] = predictedMax;
      out[index + 2] = frontier;
    }
  }

  out[SCALAR.spread] = clip01((input.spread ?? 0) / OBSERVATION.spreadMaxM);
  out[SCALAR.collisionAge] = input.lastCollisionMs === undefined ? 1
    : clip01((input.nowMs - input.lastCollisionMs) / OBSERVATION.collisionAgeMaxMs);
  writeTarget(out, SCALAR.homeDistance, pose, HOME, OBSERVATION.homeDistanceMaxM);
  out[SCALAR.lastCollisionBearing] = input.lastCollisionDirRad === undefined || !Number.isFinite(input.lastCollisionDirRad)
    ? 0 : wrapRad(input.lastCollisionDirRad - pose.theta) / Math.PI;
  writeTarget(out, SCALAR.nearestFrontierDistance, pose, input.nearestFrontier, OBSERVATION.frontierDistanceMaxM);
  writeTarget(out, SCALAR.largestFrontierDistance, pose, input.largestFrontier, OBSERVATION.frontierDistanceMaxM);
  out[SCALAR.battery] = clip01(input.batteryFraction);
}

export function isFrontierCell(grid: ChunkedGrid, i: number, j: number): boolean {
  if (grid.get(i, j) >= OBSERVATION.frontierFreeMaxL) return false;
  const u = OBSERVATION.unknownMaxAbsL;
  return Math.abs(grid.get(i - 1, j)) <= u || Math.abs(grid.get(i + 1, j)) <= u ||
    Math.abs(grid.get(i, j - 1)) <= u || Math.abs(grid.get(i, j + 1)) <= u;
}

function writeTarget(out: Float32Array, slot: number, pose: Readonly<Pose>, target: Waypoint | undefined, maxM: number): void {
  if (!target) {
    out[slot] = 1;
    out[slot + 1] = 0;
    return;
  }
  const dx = target.x - pose.x;
  const dy = target.y - pose.y;
  const d = Math.hypot(dx, dy);
  out[slot] = clip01(d / maxM);
  out[slot + 1] = d === 0 ? 0 : wrapRad(Math.atan2(dy, dx) - pose.theta) / Math.PI;
}

function clip01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}
