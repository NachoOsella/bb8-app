import { createRng } from '../../../app/src/shared/rng';
import type { Obstacle, Room } from '../../../app/src/sim/types';
import { generateRoom, layoutSeed, mixSeed, randomDynamicsForSeed, type RoomCategory, type Split } from '../common/rooms';

export type Scenario = { seed: number; stage: number; split: Split };
export type Layout = Room & { category: RoomCategory };

/** Separate layout ranges, even when selecting a particular Phase 9 room family. */
export function scenario({ seed, stage, split }: Scenario) {
  if (!Number.isSafeInteger(stage) || stage < 1 || stage > 10 ||
      !Number.isSafeInteger(seed) || seed < 0 || seed >= 1_000_000) throw new Error('Invalid stage or seed');
  const base = layoutSeed(split, seed);
  const episodeSeed = mixSeed(base, stage);
  const random = createRng(episodeSeed);
  const family = stage <= 3 ? 0 : stage === 4 ? 1 : stage === 5 ? 2 : 4 + seed % 2;
  // Preserve the split when aligning the seed to a family. Keep the original id for custom rooms.
  const splitBase = layoutSeed(split, 0);
  const aligned = splitBase + 6 * (seed % 166_666) + (family - splitBase % 6 + 6) % 6;
  const id = stage < 7 ? aligned : base;
  const width = 2.2 + random() * 1.1;
  const height = 2.4 + random() * 1.8;
  const zones = stage < 7 ? 1 : stage === 7 ? 2 : 3;
  const passages: { x: number; y: number; gap: number }[] = [];
  const obstacles: Obstacle[] = [];
  for (let z = 1; z < zones; z++) {
    const x = (z - 0.5) * width;
    const gap = 0.38 + random() * 0.48;
    const y = (random() - 0.5) * (height - gap - 0.8);
    passages.push({ x, y, gap });
    obstacles.push({ type: 'rect', x, y: -height / 2, w: 0.1, h: height / 2 + y - gap / 2 },
      { type: 'rect', x, y: y + gap / 2, w: 0.1, h: height / 2 - y - gap / 2 });
  }
  if (stage >= 9) {
    // A concave furniture footprint leaves a three-sided trap with a navigable exit.
    obstacles.push({ type: 'polygon', vertices: [[width - .4,-.4],[width + .4,-.4],[width + .4,.4],
      [width + .25,.4],[width + .25,-.25],[width - .25,-.25],[width - .25,.4],[width - .4,.4]] });
  }
  const left = -width / 2;
  const right = left + zones * width;
  const room: Layout = stage < 7 ? generateRoom(id) : {
    name: 'connected-' + zones + '-' + base, category: 'corridor',
    home: { x: 0, y: 0, headingDeg: 0 }, obstacles,
    bounds: [[left,-height / 2],[right,-height / 2],[right,height / 2],[left,height / 2]],
  };
  return {
    layoutSeed: id, episodeSeed, room, zones, width, passages,
    dynamics: stage >= 9 ? randomDynamicsForSeed(episodeSeed) : undefined,
    noise: stage === 1 ? { scaleError: 0, turnBias: 0, locatorNoise: 0, wallSlip: 0, headCollisionRate: 0 }
      : { impactDirectionNoiseDeg: stage >= 10 ? 5 + 10 * random() : stage >= 6 ? 5 * random() : 0 },
    faults: stage === 10 ? { blackoutMs: 20_000 + Math.floor(random() * 30_000),
      missingEvery: 6 + Math.floor(random() * 8), changeAtMs: 70_000 } : undefined,
  };
}
