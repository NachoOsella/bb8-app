import type { Point } from '../map/params';

// Exploration and navigation defaults: doc 08 §§2, 4, 5.
export const PLANNING_PARAMS = {
  tauBlock: 1,
  tauFree: -1,
  unknownMaxAbsL: 0.5,
  hardInflationCells: 1,
  softInflationCells: 1,
  softCostMultiplier: 3,
  unknownCostMultiplier: 2,
  maxExpandedNodes: 20_000,
  frontierMinCells: 3,
  frontierMaxSegmentM: 0.5,
  frontierScoreAlpha: 0.5,
  frontierBlacklistFailures: 2,
  frontierBlacklistMs: 60_000,
  frontierBlacklistRadiusM: 0.2,
  lookaheadM: 0.2,
  turnEnterRad: 50 * Math.PI / 180,
  turnExitRad: 25 * Math.PI / 180,
  arrivalRadiusM: 0.15,
  stuckWindowMs: 2_000,
  stuckMinTravelM: 0.03,
  vMapping: 55,
  vNav: 70,
  vApproach: 40,
} as const;

export type PlanningParams = Readonly<{ [K in keyof typeof PLANNING_PARAMS]: number }>;
export type GridCell = readonly [i: number, j: number];
export type Waypoint = Readonly<Point>;
export type CellCostKind = 'free' | 'unknown' | 'soft' | 'hard' | 'blocked';
export type PredictedPenaltyFn = (i: number, j: number) => number;
