// Observation defaults: doc 07 §§5, 7.2 and 9.
export const MAP_PARAMS = {
  res: 0.05, rRobot: 0.035,
  lFree: -0.4, lOcc: 1.2, lSeg: 0.6, lMin: -4, lMax: 4,
  tauOcc: 0.5, tauFree: -1, tauBlock: 1,
  contactDelta: 0.01, sigmaParallel: 0.03, sigmaPerp: 0.05, sigmaSegPerp: 0.03,
  dSeg: 0.25, knownHitRadius: 0.05, recentMotionWindowMs: 300,
};

export type MapParams = Readonly<typeof MAP_PARAMS>;
export type Point = { x: number; y: number };
export type Pose = Point & { theta: number };
