// Randomized room layouts and noise for Phase 9 data, RL episodes and evaluation (doc 18 §§3–4, ADR-028).
// Every draw comes from shared/rng with a seed derived from the layout seed, so a layout seed is a
// complete, reproducible description of the room geometry. Splitting by seed range splits by layout.
import { MAP_PARAMS } from '../../../app/src/brain/map/params';
import { randomDynamics, type DriveDynamics } from '../../../app/src/shared/dynamics';
import { createRng, type Rng } from '../../../app/src/shared/rng';
import { RoomGeometry } from '../../../app/src/sim/geometry';
import type { Obstacle, Room, SimNoiseParams, Vec2 } from '../../../app/src/sim/types';

export type RoomCategory = 'empty' | 'box' | 'l-shape' | 'corridor' | 'cluttered' | 'table-legs';
export const ROOM_CATEGORIES: readonly RoomCategory[] = ['empty', 'box', 'l-shape', 'corridor', 'cluttered', 'table-legs'];

export type Split = 'train' | 'val' | 'test';
export const SPLITS: readonly Split[] = ['train', 'val', 'test'];
export const SPLIT_SEED_BASE: Record<Split, number> = { train: 0, val: 1_000_000, test: 2_000_000 };

/** Home clearance from every surface, in m. */
export const HOME_CLEARANCE_M = 0.25;
/** Narrowest passage the generator keeps between reachable regions, in m. */
export const MIN_PASSAGE_M = 0.3;
/** Share of the open floor (clearance ≥ half the passage width) that must be reachable from home. */
const MIN_REACHABLE_FRACTION = 0.92;
const MAX_ATTEMPTS = 200;

export function layoutSeed(split: Split, index: number): number {
  if (!Number.isSafeInteger(index) || index < 0 || index >= 1_000_000) throw new RangeError(`Layout index out of range: ${index}`);
  return SPLIT_SEED_BASE[split] + index;
}

export function isSplit(value: unknown): value is Split {
  return value === 'train' || value === 'val' || value === 'test';
}

/** Deterministic 31-bit mix of a seed and a stream id (splitmix-style finalizer). */
export function mixSeed(seed: number, stream: number): number {
  let h = Math.imul((seed | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((stream | 0) + 0x632be5ab, 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 1;
}

const ROOM_STREAM = 1;
const NOISE_STREAM = 2;
const DYNAMICS_STREAM = 3;

export function generateRoom(seed: number): Room & { category: RoomCategory } {
  if (!Number.isSafeInteger(seed) || seed < 0) throw new RangeError(`Layout seed must be a non-negative integer: ${seed}`);
  const category = ROOM_CATEGORIES[seed % ROOM_CATEGORIES.length]!;
  const rng = createRng(mixSeed(seed, ROOM_STREAM));
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const draft = BUILDERS[category](rng);
    const room = finish(`${category}-${seed}`, draft, rng);
    if (room) return { ...room, category };
  }
  throw new Error(`Could not generate a valid ${category} room for layout seed ${seed}`);
}

/** Domain randomization of simulator noise (doc 18 §4), deterministic in the seed. */
export function randomNoise(seed: number): SimNoiseParams {
  const rng = createRng(mixSeed(seed, NOISE_STREAM));
  return {
    scaleError: uniform(rng, -0.03, 0.03),
    turnBias: uniform(rng, -0.015, 0.015),
    locatorNoise: uniform(rng, 0.001, 0.004),
    wallSlip: uniform(rng, 0.05, 0.2),
    headCollisionRate: uniform(rng, 0, 0.02),
  };
}

/**
 * Realistic drive dynamics for one simulated robot (doc 20 §2), deterministic in the seed. Pass the result
 * as the Simulator's fourth constructor argument. `scale` > 1 widens every range (out-of-range tests).
 */
export function randomDynamicsForSeed(seed: number, scale = 1): DriveDynamics {
  return randomDynamics(createRng(mixSeed(seed, DYNAMICS_STREAM)), scale);
}

type Draft = { bounds: Vec2[]; obstacles: Obstacle[] };

const BUILDERS: Record<RoomCategory, (rng: Rng) => Draft> = {
  empty(rng) {
    const [w, h] = rectSize(rng, 2, 5, 3.2);
    return { bounds: box(w, h), obstacles: [] };
  },
  box(rng) {
    const [w, h] = rectSize(rng, 2.4, 5, 3);
    // Box, cabinet or sofa footprint.
    const bw = uniform(rng, 0.3, Math.min(1.9, w - 1));
    const bh = uniform(rng, 0.3, Math.min(0.95, h - 1));
    const [ow, oh] = rng() < 0.5 ? [bw, bh] : [bh, bw];
    const obstacle = rng() < 0.45
      ? rect(uniform(rng, 0.6, w - ow - 0.6), uniform(rng, 0.6, h - oh - 0.6), ow, oh)
      : againstWall(rng, w, h, ow, oh);
    return { bounds: box(w, h), obstacles: [obstacle] };
  },
  'l-shape'(rng) {
    const [w, h] = rectSize(rng, 2.6, 5, 2.2);
    // Cut one corner; both arms stay at least 0.9 m wide.
    const cw = uniform(rng, 0.9, w - 0.9);
    const ch = uniform(rng, 0.9, h - 0.9);
    const corner = Math.floor(rng() * 4);
    const outline: Vec2[] = [[0, 0], [w - cw, 0], [w - cw, ch], [w, ch], [w, h], [0, h]];
    // Mirror the notch into the chosen corner (default: bottom right).
    const bounds = outline.map(([x, y]): Vec2 => [corner & 1 ? w - x : x, corner & 2 ? h - y : y]);
    const obstacles: Obstacle[] = [];
    if (rng() < 0.35) obstacles.push(rect(uniform(rng, 0.3, w - 0.8), uniform(rng, 0.3, h - 0.8), uniform(rng, 0.25, 0.5), uniform(rng, 0.25, 0.5)));
    return { bounds, obstacles };
  },
  corridor(rng) {
    const width = uniform(rng, 0.8, 1.3);
    const length = uniform(rng, 2.5, 5);
    const obstacles: Obstacle[] = [];
    // Occasionally a narrow cabinet or radiator against one side.
    if (rng() < 0.3 && width >= 0.95) {
      const depth = uniform(rng, 0.12, Math.min(0.3, width - 0.65));
      const along = uniform(rng, 0.3, 0.9);
      const y = uniform(rng, 0.5, length - along - 0.5);
      obstacles.push(rect(rng() < 0.5 ? 0 : width - depth, y, depth, along));
    }
    return rng() < 0.5 ? { bounds: box(width, length), obstacles } : {
      bounds: box(length, width),
      obstacles: obstacles.map(o => o.type === 'rect' ? rect(o.y, o.x, o.h, o.w) : o),
    };
  },
  cluttered(rng) {
    const [w, h] = rectSize(rng, 2.6, 5, 2.4);
    const count = 3 + Math.floor(rng() * 4);
    const obstacles: Obstacle[] = [];
    for (let k = 0; k < count; k++) {
      const kind = rng();
      if (kind < 0.45) {
        const ow = uniform(rng, 0.2, 0.9);
        const oh = uniform(rng, 0.2, 0.7);
        obstacles.push(rng() < 0.4 ? againstWall(rng, w, h, ow, oh) : rotatedRect(rng, uniform(rng, 0.5, w - 0.5), uniform(rng, 0.5, h - 0.5), ow, oh));
      } else if (kind < 0.75) {
        const r = uniform(rng, 0.08, 0.3);
        obstacles.push({ type: 'circle', x: uniform(rng, r, w - r), y: uniform(rng, r, h - r), r });
      } else {
        obstacles.push(triangle(rng, uniform(rng, 0.5, w - 0.5), uniform(rng, 0.5, h - 0.5)));
      }
    }
    return { bounds: box(w, h), obstacles };
  },
  'table-legs'(rng) {
    const [w, h] = rectSize(rng, 2.6, 5, 2.2);
    const obstacles: Obstacle[] = [];
    const tables = w * h > 9 && rng() < 0.4 ? 2 : 1;
    for (let t = 0; t < tables; t++) {
      const tw = uniform(rng, 0.6, Math.min(1.5, w - 1.2));
      const th = uniform(rng, 0.5, Math.min(0.95, h - 1.2));
      const x = uniform(rng, 0.3, w - tw - 0.3);
      const y = uniform(rng, 0.3, h - th - 0.3);
      const legR = uniform(rng, 0.02, 0.04);
      obstacles.push(...legs(x, y, tw, th, legR, 0.03));
      // Chairs: 4 thinner legs around a 0.38–0.45 m seat beside a table edge.
      const chairs = Math.floor(rng() * 3);
      for (let c = 0; c < chairs; c++) {
        const size = uniform(rng, 0.38, 0.45);
        const side = Math.floor(rng() * 4);
        const along = rng();
        const gap = uniform(rng, 0.05, 0.25);
        const cx = side < 2 ? x + along * Math.max(0, tw - size) : side === 2 ? x - gap - size : x + tw + gap;
        const cy = side >= 2 ? y + along * Math.max(0, th - size) : side === 0 ? y - gap - size : y + th + gap;
        const chairLegs = legs(cx, cy, size, size, uniform(rng, 0.015, 0.025), 0.02);
        // A chair that would stand outside the room is left out rather than rejecting the layout.
        if (cx >= 0.05 && cy >= 0.05 && cx + size <= w - 0.05 && cy + size <= h - 0.05) obstacles.push(...chairLegs);
      }
    }
    if (rng() < 0.4) obstacles.push(againstWall(rng, w, h, uniform(rng, 0.3, 0.9), uniform(rng, 0.3, 0.5)));
    return { bounds: box(w, h), obstacles };
  },
};

function finish(name: string, { bounds, obstacles }: Draft, rng: Rng): Room | undefined {
  if (!obstacles.every(obstacle => obstacleInside(bounds, obstacle))) return;
  const room: Room = { name, bounds, obstacles, home: { x: 0, y: 0, headingDeg: 0 } };
  const geometry = new RoomGeometry(room);
  const res = MAP_PARAMS.res;
  const xs = bounds.map(([x]) => x);
  const ys = bounds.map(([, y]) => y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const width = Math.ceil((Math.max(...xs) - minX) / res);
  const height = Math.ceil((Math.max(...ys) - minY) / res);
  // Cells whose centre has at least half the passage width of clearance: the "open floor".
  const open = new Uint8Array(width * height);
  let openCount = 0;
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const x = minX + (i + 0.5) * res;
      const y = minY + (j + 0.5) * res;
      if (pointInPolygon(bounds, x, y) && !geometry.surface(x, y, MIN_PASSAGE_M / 2)) {
        open[j * width + i] = 1;
        openCount++;
      }
    }
  }
  if (openCount === 0) return;
  // Home: random cell with the required clearance; the open floor must be reachable from it.
  let home: { x: number; y: number } | undefined;
  for (let attempt = 0; attempt < 400 && !home; attempt++) {
    const x = uniform(rng, minX, minX + width * res);
    const y = uniform(rng, minY, minY + height * res);
    if (pointInPolygon(bounds, x, y) && !geometry.surface(x, y, HOME_CLEARANCE_M)) home = { x, y };
  }
  if (!home) return;
  const start = Math.floor((home.y - minY) / res) * width + Math.floor((home.x - minX) / res);
  if (!open[start]) return;
  const reached = floodFill(open, width, height, start);
  if (reached < MIN_REACHABLE_FRACTION * openCount) return;
  return { ...room, home: { ...home, headingDeg: uniform(rng, 0, 360) } };
}

function floodFill(open: Uint8Array, width: number, height: number, start: number): number {
  const seen = new Uint8Array(open.length);
  const stack = [start];
  seen[start] = 1;
  let count = 0;
  while (stack.length) {
    const index = stack.pop()!;
    count++;
    const i = index % width;
    const j = (index - i) / width;
    const visit = (next: number) => {
      if (open[next] && !seen[next]) {
        seen[next] = 1;
        stack.push(next);
      }
    };
    if (i > 0) visit(index - 1);
    if (i + 1 < width) visit(index + 1);
    if (j > 0) visit(index - width);
    if (j + 1 < height) visit(index + width);
  }
  return count;
}

function obstacleInside(bounds: readonly Vec2[], obstacle: Obstacle): boolean {
  const points: Vec2[] = obstacle.type === 'circle'
    ? [[obstacle.x - obstacle.r, obstacle.y - obstacle.r], [obstacle.x + obstacle.r, obstacle.y - obstacle.r],
      [obstacle.x + obstacle.r, obstacle.y + obstacle.r], [obstacle.x - obstacle.r, obstacle.y + obstacle.r]]
    : obstacle.type === 'rect'
      ? [[obstacle.x, obstacle.y], [obstacle.x + obstacle.w, obstacle.y], [obstacle.x + obstacle.w, obstacle.y + obstacle.h], [obstacle.x, obstacle.y + obstacle.h]]
      : [...obstacle.vertices];
  // A shape flush against a wall touches it; test a hair inside.
  const cx = points.reduce((sum, [x]) => sum + x, 0) / points.length;
  const cy = points.reduce((sum, [, y]) => sum + y, 0) / points.length;
  return points.every(([x, y]) => pointInPolygon(bounds, x + (cx - x) * 1e-3, y + (cy - y) * 1e-3));
}

function pointInPolygon(vertices: readonly Vec2[], x: number, y: number): boolean {
  let hit = false;
  for (let k = 0, l = vertices.length - 1; k < vertices.length; l = k++) {
    const [ax, ay] = vertices[k]!;
    const [bx, by] = vertices[l]!;
    if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) hit = !hit;
  }
  return hit;
}

function uniform(rng: Rng, min: number, max: number): number {
  return min + (max - min) * rng();
}

/** Width and height in [min, max] with an aspect ratio of at most maxAspect. */
function rectSize(rng: Rng, min: number, max: number, maxAspect: number): [number, number] {
  for (;;) {
    const w = uniform(rng, min, max);
    const h = uniform(rng, min, max);
    if (Math.max(w, h) / Math.min(w, h) <= maxAspect) return [w, h];
  }
}

function box(w: number, h: number): Vec2[] {
  return [[0, 0], [w, 0], [w, h], [0, h]];
}

function rect(x: number, y: number, w: number, h: number): Obstacle {
  return { type: 'rect', x, y, w, h };
}

function againstWall(rng: Rng, w: number, h: number, ow: number, oh: number): Obstacle {
  switch (Math.floor(rng() * 4)) {
    case 0: return rect(uniform(rng, 0, w - ow), 0, ow, oh);
    case 1: return rect(uniform(rng, 0, w - ow), h - oh, ow, oh);
    case 2: return rect(0, uniform(rng, 0, h - oh), oh, ow);
    default: return rect(w - oh, uniform(rng, 0, h - ow), oh, ow);
  }
}

function rotatedRect(rng: Rng, cx: number, cy: number, w: number, h: number): Obstacle {
  const angle = rng() < 0.5 ? 0 : uniform(rng, 0, Math.PI);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const corners: Vec2[] = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
  return { type: 'polygon', vertices: corners.map(([x, y]): Vec2 => [cx + c * x - s * y, cy + s * x + c * y]) };
}

function triangle(rng: Rng, cx: number, cy: number): Obstacle {
  const size = uniform(rng, 0.25, 0.6);
  const start = uniform(rng, 0, 2 * Math.PI);
  const vertices: Vec2[] = [0, 1, 2].map(k => {
    const angle = start + k * 2 * Math.PI / 3 + uniform(rng, -0.35, 0.35);
    const r = size * uniform(rng, 0.55, 1);
    return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
  });
  return { type: 'polygon', vertices };
}

function legs(x: number, y: number, w: number, h: number, r: number, inset: number): Obstacle[] {
  const xs = [x + inset + r, x + w - inset - r];
  const ys = [y + inset + r, y + h - inset - r];
  return xs.flatMap(lx => ys.map((ly): Obstacle => ({ type: 'circle', x: lx, y: ly, r })));
}
