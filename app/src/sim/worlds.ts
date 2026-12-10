import type { Room, Vec2 } from './types';

const box = (width: number, height: number): readonly Vec2[] => [[0, 0], [width, 0], [width, height], [0, height]];
const home = { x: 0.24, y: 0.24, headingDeg: 0 };

export const WORLDS = {
  'empty-3x3': { name: 'empty-3x3', bounds: box(3, 3), obstacles: [], home },
  'box-center': {
    name: 'box-center', bounds: box(3, 3), home,
    obstacles: [{ type: 'rect', x: 1.3, y: 1.3, w: 0.4, h: 0.4 }],
  },
  'l-shape': {
    name: 'l-shape', bounds: [[0, 0], [3.5, 0], [3.5, 1.5], [1.65, 1.5], [1.65, 3.3], [0, 3.3]],
    obstacles: [], home: { ...home, headingDeg: 25 },
  },
  corridor: {
    name: 'corridor', bounds: box(1, 5), obstacles: [], home: { x: 0.5, y: 0.25, headingDeg: 8 },
  },
  'symmetric-square': {
    name: 'symmetric-square', bounds: box(3.2, 3.2), home: { x: 0.25, y: 0.25, headingDeg: 45 },
    obstacles: [{ type: 'circle', x: 1.6, y: 1.6, r: 0.28 }],
  },
  cluttered: {
    name: 'cluttered', bounds: box(3.6, 3.4), home,
    obstacles: [
      { type: 'rect', x: 0.6, y: 0.9, w: 0.5, h: 0.45 },
      { type: 'circle', x: 1.8, y: 0.7, r: 0.25 },
      { type: 'rect', x: 2.5, y: 1.7, w: 0.65, h: 0.5 },
      { type: 'polygon', vertices: [[0.85, 2], [1.6, 1.95], [1.3, 2.85]] },
    ],
  },
} satisfies Record<string, Room>;

export function worldByName(name: string): Room | undefined {
  return Object.hasOwn(WORLDS, name) ? WORLDS[name as keyof typeof WORLDS] : undefined;
}
