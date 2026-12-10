import { wrapRad } from '../../shared/angles';
import type { Rng } from '../../shared/rng';
import { clampScale, gaussian } from './motion';
import type { Particle, SlamParams } from './params';

export function normalizeWeights(particles: readonly Particle[]): { weights: number[]; nEff: number } {
  let max = -Infinity;
  for (const p of particles) {
    if (Number.isNaN(p.logWeight) || p.logWeight === Infinity) {
      throw new RangeError(`Invalid particle logWeight: ${p.logWeight}`);
    }
    max = Math.max(max, p.logWeight);
  }
  if (max === -Infinity) {
    for (const p of particles) p.logWeight = 0;
    return { weights: particles.map(() => 1 / particles.length), nEff: particles.length };
  }

  const weights = particles.map(p => Math.exp(p.logWeight - max));
  const total = weights.reduce((sum, w) => sum + w, 0);
  const logTotal = Math.log(total);
  let squared = 0;
  for (const [i, p] of particles.entries()) {
    const w = (weights[i] ?? 0) / total;
    weights[i] = w;
    // Keep the log weight even if its linear form underflowed to zero.
    p.logWeight = p.logWeight - max - logTotal;
    squared += w * w;
  }
  return { weights, nEff: 1 / squared };
}

export function systematicResample(
  particles: readonly Particle[],
  weights: readonly number[],
  nextId: number,
  params: SlamParams,
  rng: Rng,
): { particles: Particle[]; nextId: number; distinctAncestors: number; parentIds: number[] } {
  const n = particles.length;
  const u0 = rng() / n;
  const survivors: Particle[] = [];
  const copies: Particle[] = [];
  const parentIds: number[] = [];
  let index = 0;
  let cumulative = weights[index] ?? 0;
  let distinctAncestors = 0;

  for (let i = 0; i < n; i++) {
    const u = u0 + i / n;
    while (index < n - 1 && u >= cumulative) cumulative += weights[++index] ?? 0;
    const parent = particles[index]!;
    const duplicate = parentIds[parentIds.length - 1] === parent.id;
    parentIds.push(parent.id);

    if (duplicate) {
      const id = nextId++;
      const wallTrace = parent.wallTrace
        ? { contact: { ...parent.wallTrace.contact }, side: parent.wallTrace.side }
        : undefined;
      const copy = { ...parent, id, map: parent.map.cloneForOwner(id), wallTrace };
      copies.push(copy);
      survivors.push(copy);
    } else {
      distinctAncestors++;
      parent.logWeight = 0;
      survivors.push(parent);
    }
  }

  if (distinctAncestors < n * params.roughenAncestorFraction) {
    for (const copy of copies) roughen(copy, params, rng);
  }
  return { particles: survivors, nextId, distinctAncestors, parentIds };
}

function roughen(copy: Particle, params: SlamParams, rng: Rng): void {
  const { x, y, theta } = copy.pose;
  copy.pose = {
    x: x + params.roughenPosStdM * gaussian(rng),
    y: y + params.roughenPosStdM * gaussian(rng),
    theta: wrapRad(theta + params.roughenAngStdRad * gaussian(rng)),
  };
  copy.scale = clampScale(copy.scale + params.roughenScaleStd * gaussian(rng), params);
}
