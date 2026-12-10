export { headingToThetaRad, thetaRadToHeading, YAW_SIGN, yawDegToThetaRad } from '../shared/angles';

export function cmToM(cm: number): number {
  return cm / 100;
}

export function mmPerSecToMPerSec(mmPerSec: number): number {
  return mmPerSec / 1000;
}
