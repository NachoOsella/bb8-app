import { wrapRad } from '../../shared/angles';
import type { Rng } from '../../shared/rng';
import type { Particle, SlamParams } from './params';

export type MotionDelta = Readonly<{
  dx: number;
  dy: number;
  thetaOdoPrev: number;
  dTheta: number;
}>;

export function gaussian(rng: Rng): number {
  const u1 = 1 - rng(); // Box-Muller needs a nonzero logarithm argument.
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rng());
}

export function clampScale(scale: number, params: SlamParams): number {
  return Math.max(params.scaleMin, Math.min(params.scaleMax, scale));
}

function sampleVariance(variance: number, rng: Rng): number {
  return variance > 0 ? Math.sqrt(variance) * gaussian(rng) : 0;
}

export function sampleMotion(
  particle: Particle,
  { dx, dy, thetaOdoPrev, dTheta }: MotionDelta,
  slip: number,
  params: SlamParams,
  rng: Rng,
): Pick<Particle, 'pose' | 'scale'> {
  const { pose, scale } = particle;
  const d = Math.hypot(dx, dy);
  const delta = pose.theta - thetaOdoPrev;
  const cos = Math.cos(delta);
  const sin = Math.sin(delta);
  const vx = cos * dx - sin * dy;
  const vy = sin * dx + cos * dy;
  let x = pose.x + scale * vx;
  let y = pose.y + scale * vy;
  let theta = pose.theta + dTheta;
  if (d < params.stillDistM && Math.abs(dTheta) < params.stillAngleRad) {
    return { pose: { x, y, theta: wrapRad(theta) }, scale };
  }

  if (d > 0) {
    const along = sampleVariance(slip * params.kAlong * d, rng);
    const cross = sampleVariance(slip * params.kCross * d, rng);
    x += (vx * along - vy * cross) / d;
    y += (vy * along + vx * cross) / d;
  }
  theta += sampleVariance(params.kRot * Math.abs(dTheta) + params.kRotd * d, rng);
  return {
    pose: { x, y, theta: wrapRad(theta) },
    scale: clampScale(scale + sampleVariance(params.kScale * d, rng), params),
  };
}
