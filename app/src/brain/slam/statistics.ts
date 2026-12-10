import { wrapRad } from '../../shared/angles';
import type { Particle, ParticleSample, SlamOutput } from './params';

export function poseStatistics(
  particles: readonly Particle[], weights: readonly number[],
): Pick<SlamOutput, 'meanPose' | 'spread'> {
  let x = 0;
  let y = 0;
  let sin = 0;
  let cos = 0;
  for (const [i, p] of particles.entries()) {
    const w = weights[i]!;
    x += w * p.pose.x;
    y += w * p.pose.y;
    sin += w * Math.sin(p.pose.theta);
    cos += w * Math.cos(p.pose.theta);
  }
  const theta = wrapRad(Math.atan2(sin, cos));
  let posVariance = 0;
  let angVariance = 0;
  for (const [i, p] of particles.entries()) {
    const w = weights[i]!;
    posVariance += w * ((p.pose.x - x) ** 2 + (p.pose.y - y) ** 2);
    angVariance += w * wrapRad(p.pose.theta - theta) ** 2;
  }

  return { meanPose: { x, y, theta }, spread: { posM: Math.sqrt(posVariance), angRad: Math.sqrt(angVariance) } };
}

export function sampleParticles(
  particles: readonly Particle[], weights: readonly number[], maxCount: number,
): ParticleSample[] {
  const count = Math.min(particles.length, maxCount);
  return Array.from({ length: count }, (_, i) => {
    const index = Math.floor((i + 0.5) * particles.length / count);
    const { x, y } = particles[index]!.pose;
    return { x, y, w: weights[index]! };
  });
}
