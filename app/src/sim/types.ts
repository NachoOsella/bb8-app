export type Vec2 = readonly [number, number];
export type SimPose = { x: number; y: number; theta: number };
export type Obstacle =
  | { type: 'rect'; x: number; y: number; w: number; h: number }
  | { type: 'circle'; x: number; y: number; r: number }
  | { type: 'polygon'; vertices: readonly Vec2[] };

export type Room = {
  name: string;
  bounds: readonly Vec2[];
  obstacles: readonly Obstacle[];
  home: { x: number; y: number; headingDeg: number };
};

export type SimNoiseParams = {
  /** Fractional locator scale error. */
  scaleError: number;
  /** Odometry angular error in radians per radian turned. */
  turnBias: number;
  /** Locator noise in m / sqrt(s), per axis. */
  locatorNoise: number;
  /** Extra locator drift as a fraction of speed lost when pushing into a wall. */
  wallSlip: number;
  /** Mild false collision rate, events per second. */
  headCollisionRate: number;
  /**
   * Std (deg) of Gaussian noise on the impact direction reported in collision packets (doc 21; agent H).
   * Absent or 0: exact direction, and no random draw, so seeded runs are unchanged.
   */
  impactDirectionNoiseDeg?: number;
};

// Provisional; calibrate from the Phase 2 measurements (doc 11 §3).
export const DEFAULT_SIM_NOISE: Readonly<SimNoiseParams> = {
  scaleError: 0.025, turnBias: 0.012, locatorNoise: 0.002, wallSlip: 0.12, headCollisionRate: 0,
};

export type TruthGrid = {
  res: number;
  minI: number;
  minJ: number;
  width: number;
  height: number;
  /** Row-major, y increases with row number; 0 free, 1 solid. */
  cells: number[];
};

export type TruthData = {
  version: 1;
  world: string;
  seed: number;
  /** All coordinates are in the map frame, in m and rad. */
  home: SimPose;
  bounds: readonly Vec2[];
  obstacles: readonly Obstacle[];
  grid: TruthGrid;
  trajectory: readonly (SimPose & { t: number })[];
};
