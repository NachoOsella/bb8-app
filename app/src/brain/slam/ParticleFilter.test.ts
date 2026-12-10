import { expect, test } from 'bun:test';
import { createRng } from '../../shared/rng';
import { ChunkedGrid, type ChunkKey } from '../map/ChunkedGrid';
import { ParticleFilter } from './ParticleFilter';
import { HOME, SLAM_PARAMS, type Particle } from './params';
import { normalizeWeights, systematicResample } from './resample';

test('systematic resampling preserves proportions and isolates shared map chunks', () => {
  const particles: Particle[] = [0.5, 0.25, 0.25, 0].map((weight, i) => ({
    id: i + 1,
    pose: HOME,
    scale: 1,
    logWeight: Math.log(weight) - 1000,
    map: new ChunkedGrid(i + 1),
  }));
  particles[0]!.map.add(-1, 0, 1);
  const { weights } = normalizeWeights(particles);
  const result = systematicResample(particles, weights, particles.length + 1, SLAM_PARAMS, createRng(15));

  expect(result.parentIds).toEqual([1, 1, 2, 3]);
  expect(result.distinctAncestors).toBe(3);
  expect(result.particles.map(p => p.logWeight)).toEqual([0, 0, 0, 0]);
  expect(new Set(result.particles.map(p => p.map.ownerId)).size).toBe(particles.length);
  const [original, sibling] = result.particles;
  expect(sibling!.map.get(-1, 0)).toBe(1);
  original!.map.add(-1, 0, 1);
  expect(sibling!.map.get(-1, 0)).toBe(1);
  sibling!.map.add(-1, 0, -1);
  expect(original!.map.get(-1, 0)).toBe(2);
});

test('the same seed produces identical poses, events and map revisions across resampling', () => {
  function run() {
    const filter = new ParticleFilter(1, { N: 24 });
    const revisions = new Map<ChunkKey, number>();
    let previousSource: number | null = null;
    const frames = Array.from({ length: 25 }, (_, i) => {
      const output = filter.step({
        nowMs: i * 100,
        odometry: { x: 0, y: (i <= 10 ? i : 20 - i) * 0.05, theta: HOME.theta },
        collisions: i >= 5 && i % 2 === 0 ? [{ fromWallFollow: true, side: 'left' }] : undefined,
        reanchor: i === 24,
      });
      filter.exportMapSnapshot(); // A full read must not consume the delta cache's refresh.
      const map = filter.exportMapSnapshot({ sourceParticleId: previousSource, revisions });
      expect(map.fullRefresh).toBe(map.sourceParticleId !== previousSource);
      previousSource = map.sourceParticleId;
      if (map.fullRefresh) revisions.clear();
      for (const chunk of map.chunks) revisions.set(chunk.key, chunk.revision);
      return { output, map };
    });
    return { frames, map: filter.exportMapSnapshot() };
  }

  const first = run();
  expect(first.frames.some(({ output }) => output.events.some(e => e.kind === 'Resampled'))).toBe(true);
  expect(first.frames.slice(1).some(({ map }) => map.fullRefresh)).toBe(true);
  expect(first.map.chunks.length).toBeGreaterThan(0);
  expect(run()).toEqual(first);
});

test('empty-space observations do not bias the mean toward the previously traveled path', () => {
  // Perfect yaw isolates the observation model without removing position or scale noise.
  const filter = new ParticleFilter(64, { kRotd: 0 });
  const stride = 0.05;
  const legTicks = 2 / stride;
  const sideTicks = 0.1 / stride;
  const endOfTurn = legTicks + sideTicks;
  for (let i = 0; i <= endOfTurn + legTicks; i++) {
    const x = Math.min(sideTicks, Math.max(0, i - legTicks)) * stride;
    const y = (Math.min(i, legTicks) - Math.max(0, i - endOfTurn)) * stride;
    const { meanPose, events } = filter.step({ nowMs: i * 100, odometry: { x, y, theta: HOME.theta } });
    expect(Math.hypot(meanPose.x - x, meanPose.y - y)).toBeLessThan(0.01);
    expect(events.some(e => e.kind === 'Resampled')).toBe(false);
  }
});
