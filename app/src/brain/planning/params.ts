import { MAP_PARAMS, type Point } from '../map/params';

// Exploration and navigation defaults: doc 08 §§2, 4, 5.
export const PLANNING_PARAMS = {
  tauBlock: 1,
  tauFree: MAP_PARAMS.tauFree, // Confirmed free-cell metric; not the frontier threshold.
  // A single pass (L = -0.375 after quantization) is enough for exploration.
  frontierFreeMaxL: -0.2,
  unknownMaxAbsL: 0.15,
  hardInflationCells: 1,
  softInflationCells: 1,
  softCostMultiplier: 3,
  unknownCostMultiplier: 2,
  maxExpandedNodes: 20_000,
  frontierMinCells: 3,
  frontierMaxSegmentM: 0.5,
  frontierProbeM: 1,
  frontierScoreAlpha: 0.5,
  frontierBlacklistFailures: 2,
  frontierBlacklistMs: 60_000,
  frontierBlacklistRadiusM: 0.2,
  lookaheadM: 0.2,
  turnEnterRad: 50 * Math.PI / 180,
  turnExitRad: 25 * Math.PI / 180,
  arrivalRadiusM: 0.15, // External arrival criterion, including odometry error.
  arrivalStopRadiusM: 0.04,
  arrivalSlowdownM: 0.25,
  stuckWindowMs: 2_000,
  stuckMinTravelM: 0.03,
  // Nominally 0.25, 0.32 and 0.18 m/s (shared/speed.ts).
  vMapping: 47,
  vNav: 60,
  vApproach: 34,
} as const;

export type PlanningParams = Readonly<{ [K in keyof typeof PLANNING_PARAMS]: number }>;
export type GridCell = readonly [i: number, j: number];
export type Waypoint = Readonly<Point>;
export type CellCostKind = 'free' | 'unknown' | 'soft' | 'hard' | 'blocked';
export type PredictedPenaltyFn = (i: number, j: number) => number;
