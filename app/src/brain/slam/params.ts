import type { ChunkedGrid } from '../map/ChunkedGrid';
import { MAP_PARAMS, type Point, type Pose } from '../map/params';

export const HOME: Readonly<Pose> = { x: 0, y: 0, theta: Math.PI / 2 };

// Observation, motion and resampling defaults: doc 07 §§4–7 and 9.
export const SLAM_PARAMS = {
  ...MAP_PARAMS,
  N: 150,
  epsF: 0.05, epsB: 0.05, pU: 0.3,
  sigmaH: 0.03, rSearch: 0.15,
  kAlong: 0.004, kCross: 0.002, kRot: 0.02, kRotd: 0.01, kScale: 0.0005,
  initScaleStd: 0.05, scaleMin: 0.7, scaleMax: 1.3,
  kSlip: 3, postCollisionSlipMs: 300,
  stillDistM: 0.005, stillAngleRad: Math.PI / 180,
  reanchorPosStdM: 0.01, reanchorAngStdRad: Math.PI / 180,
  resampleFraction: 1 / 2, roughenAncestorFraction: 1 / 5,
  hysteresis: 1.5, lostSpreadPosM: 0.25, lostLowLikMs: 5000,
  maxSubsampledParticles: 100,
  // Real speed swings ±0.2 m/s around nominal on a clear floor; a stall at speed 50 or more still exceeds this.
  slipSpeedMismatchMps: 0.25,
  // Initial tuning values for heuristics without numeric defaults in doc 07.
  roughenPosStdM: 0.01, roughenAngStdRad: Math.PI / 180, roughenScaleStd: 0.01,
  relocalizedSpreadPosM: 0.15, lowLikelihoodThreshold: 0.2, lowLikMaxGapMs: 1000,
};

export type SlamParams = Readonly<typeof SLAM_PARAMS>;

export type WallTrace = Readonly<{ contact: Readonly<Point>; side: 'left' | 'right' }>;

export type Particle = {
  readonly id: number;
  pose: Readonly<Pose>;
  scale: number;
  logWeight: number;
  readonly map: ChunkedGrid;
  wallTrace?: WallTrace;
};

// Absolute locator pose in the session frame, not a per-tick delta.
export type SlamOdometryInput = Readonly<Pose & { speedMps?: number }>;
export type SlamCollisionInput = Readonly<{
  duringAnimation?: boolean;
  fromWallFollow?: boolean;
  side?: WallTrace['side'];
}>;
export type SlamStepInput = Readonly<{
  nowMs: number;
  odometry?: SlamOdometryInput;
  collisions?: readonly SlamCollisionInput[];
  commandedSpeedMps?: number;
  reanchor?: boolean;
}>;

export type SlamEvent =
  | { kind: 'NewObstacle' | 'KnownObstacleHit'; x: number; y: number; t: number }
  | { kind: 'Lost' | 'Relocalized' | 'Reanchored'; t: number }
  | { kind: 'Resampled'; nEff: number; distinctAncestors: number; t: number };

export type ParticleSample = Readonly<Point & { w: number }>;
export type SlamOutput = Readonly<{
  bestParticleId: number;
  bestPose: Readonly<Pose>;
  meanPose: Readonly<Pose>;
  spread: Readonly<{ posM: number; angRad: number }>;
  confidence: number;
  particles: readonly ParticleSample[];
  events: readonly SlamEvent[];
}>;
