import { COMPACT_HEIGHT, control, controls, dialSize, EDGE } from './theme';

/** The dial's two sizes: `full` on Drive, `compact` whenever a sheet is open over it. */
export type DialSize = 'full' | 'compact';

/** The compact dial: small enough to give a sheet the room, big enough to drive with. */
export const COMPACT_DIAL = 168;

export type DeckLayout = Readonly<{
  /** STOP's side, in dp: the same on every connected screen. */
  stop: number;
  /** The dial's diameter. */
  dial: number;
  /** How far the dial's bottom sits above STOP's, to keep `control.stopClearance` between them. */
  raise: number;
  /** The deck's height: STOP and the dial both fit in it. */
  height: number;
}>;

/**
 * Where the deck's two controls go in a content column `width` wide, on a window `height` tall.
 * STOP sits at the bottom-left, always at the same place and size. The dial sits at the right with
 * its bottom level with STOP's, raised only as much as keeping 24 dp between the dial's circle and
 * STOP's octagon demands: on a 360 dp phone the full dial and STOP do not fit side by side.
 */
export function deckLayout(width: number, height: number, size: DialSize): DeckLayout {
  const stop = height < COMPACT_HEIGHT ? controls.stopCompactSize : controls.stopSize;
  const full = dialSize(width, height);
  const dial = size === 'full' ? full : Math.min(COMPACT_DIAL, full);
  const raise = clearRaise(width, dial, stop);
  return { stop, dial, raise, height: Math.max(stop, dial + raise) };
}

/** The smallest whole raise that keeps the dial clear of STOP. */
function clearRaise(width: number, dial: number, stop: number): number {
  const r = dial / 2;
  const cx = width - EDGE - r;
  const outline = octagon(EDGE, -stop, stop); // y grows downward from the deck's bottom
  for (let raise = 0; raise < dial; raise++) {
    if (distanceToPolygon(cx, -(raise + r), outline) >= r + control.stopClearance) return raise;
  }
  return dial;
}

function octagon(left: number, top: number, size: number): [number, number][] {
  const a = size / (1 + Math.SQRT2) / Math.SQRT2; // the corner cut
  const b = size - a;
  return [[a, 0], [b, 0], [size, a], [size, b], [b, size], [a, size], [0, b], [0, a]]
    .map(([x = 0, y = 0]) => [left + x, top + y]);
}

function distanceToPolygon(px: number, py: number, points: readonly [number, number][]): number {
  let best = Infinity;
  points.forEach(([ax, ay], i) => {
    const [bx, by] = points[(i + 1) % points.length] ?? [ax, ay];
    const dx = bx - ax;
    const dy = by - ay;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy));
  });
  return best;
}
