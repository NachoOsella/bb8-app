const degreesToRadians = Math.PI / 180;
const fullTurnRadians = 2 * Math.PI;

/** IMU yaw turns counterclockwise, like theta and unlike Sphero headings (doc 07 §2.1, R9). */
export const YAW_SIGN = 1 as const;

export function norm360(degrees: number): number {
  const remainder = degrees % 360;
  const angle = remainder < 0 ? remainder + 360 : remainder + 0;
  return angle === 360 ? 0 : angle;
}

export function wrapDeg(degrees: number): number {
  const remainder = degrees % 360;
  if (remainder <= -180) return remainder + 360;
  if (remainder > 180) return remainder - 360;
  return remainder + 0;
}

export function wrapRad(radians: number): number {
  const remainder = radians % fullTurnRadians;
  if (remainder <= -Math.PI) return remainder + fullTurnRadians;
  if (remainder > Math.PI) return remainder - fullTurnRadians;
  return remainder + 0;
}

// Sphero headings are clockwise from +Y; theta is counterclockwise from +X.
export function headingToThetaRad(heading: number): number {
  return wrapDeg(90 - norm360(heading)) * degreesToRadians;
}

export function yawDegToThetaRad(yawDeg: number, yaw0Deg: number): number {
  return wrapRad(Math.PI / 2 + YAW_SIGN * (yawDeg - yaw0Deg) * degreesToRadians);
}

export function thetaRadToHeading(theta: number): number {
  return norm360(90 - wrapRad(theta) / degreesToRadians);
}
