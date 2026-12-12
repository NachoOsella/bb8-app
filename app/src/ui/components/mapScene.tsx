import { memo, useEffect, useMemo } from 'react';
import { useDerivedValue, type SharedValue } from 'react-native-reanimated';
import {
  AlphaType, Circle, ColorType, DashPathEffect, FilterMode, Group, Image, MipmapMode, Path, Points, Rect, Skia,
  type SkImage, type SkPath,
} from 'react-native-skia';
import {
  CHUNK_SIZE, type ChunkSnapshot, type MapCollision, type Phase10HypothesisGeometry, type PredictedWalls,
} from '../../runtime';
import { mapPalette } from '../../shared/mapPalette';
import { colors } from '../theme';

/*
 * What MapCanvas draws, inside its <Canvas>, in scene coordinates: meters from home, x right and
 * y DOWN, as Skia draws. World y points up, so this file negates every world y, and the camera
 * only moves and scales. `meter` is the length in dp of one meter, the camera's scale.
 *
 * Each component here frees its own native objects when they change or it goes away, but not at
 * once: the camera redraws on the UI thread, where the last recorded scene may still be using them.
 */

const ROBOT_RADIUS_M = 0.035;
const ROBOT_MIN_DP = 7;
const HALO_FROM_M = 0.01; // spread at which the halo starts to show; it is fully there at HALO_SHOWN_M
const HALO_SHOWN_M = 0.015;
const HALO_MAX_M = 0.5;
const GRID_HALF_M = 25;
const JUMP_M = 0.5; // further than BB-8 rolls between two points, so the line breaks

const cellColor = mapPalette({ free: colors.mapFree, unknown: colors.mapUnknown, occupied: colors.mapWall });

type Scale = SharedValue<number>;
type Point = readonly [x: number, y: number];

const FREE_AFTER_MS = 1000;

function useOwned<T extends { dispose: () => void }>(value: T): T {
  useEffect(() => () => void setTimeout(() => value.dispose(), FREE_AFTER_MS), [value]);
  return value;
}

/** A 16 × 16 px image of one chunk. Rows of cells go up the map; rows of pixels go down. */
function chunkImage(cells: Int8Array): SkImage {
  const rgba = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE * 4);
  for (let ly = 0; ly < CHUNK_SIZE; ly++) {
    const row = CHUNK_SIZE - 1 - ly;
    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      rgba.set(cellColor(cells[lx + ly * CHUNK_SIZE] ?? 0), (lx + row * CHUNK_SIZE) * 4);
    }
  }
  const data = Skia.Data.fromBytes(rgba);
  const image = Skia.Image.MakeRaster({
    width: CHUNK_SIZE, height: CHUNK_SIZE, alphaType: AlphaType.Opaque, colorType: ColorType.RGBA_8888,
  }, data, CHUNK_SIZE * 4);
  data.dispose();
  return image;
}

const crisp = { filter: FilterMode.Nearest, mipmap: MipmapMode.None };

/** Give it the chunk's key as its React key: a new revision then replaces, and frees, the old image. */
export const Chunk = memo(function Chunk({ chunk, side }: { chunk: ChunkSnapshot; side: number }) {
  const image = useOwned(useMemo(() => chunkImage(chunk.data), [chunk]));
  const [cx = 0, cy = 0] = chunk.key.split(',').map(Number);
  // Without smooth edges, neighbors meet with no seam between them.
  return (
    <Image
      image={image} x={cx * side} y={-(cy + 1) * side} width={side} height={side}
      fit="fill" sampling={crisp} antiAlias={false}
    />
  );
});

function polyline(points: readonly Point[], breakAtM = Infinity): SkPath {
  const builder = Skia.PathBuilder.Make();
  let last: Point | undefined;
  for (const point of points) {
    const [x, y] = point;
    if (last && Math.hypot(x - last[0], y - last[1]) < breakAtM) builder.lineTo(x, -y);
    else builder.moveTo(x, -y);
    last = point;
  }
  const path = builder.detach();
  builder.dispose();
  return path;
}

export function Trail({ points, meter }: { points: readonly Point[]; meter: Scale }) {
  const path = useOwned(useMemo(() => polyline(points, JUMP_M), [points]));
  const width = useDerivedValue(() => 2 / meter.value);
  return (
    <Path path={path} style="stroke" strokeWidth={width} strokeJoin="round" strokeCap="round" color={colors.cream} />
  );
}

/** The way BB-8 means to go: dashes, so it is never taken for the trail it crosses. */
export const Route = memo(function Route({ points, meter }: { points: readonly Point[]; meter: Scale }) {
  const path = useOwned(useMemo(() => polyline(points), [points]));
  const width = useDerivedValue(() => 2.5 / meter.value);
  const rim = useDerivedValue(() => 5.5 / meter.value);
  const dashes = useDerivedValue(() => [7 / meter.value, 5 / meter.value]);
  return (
    <>
      <Path
        path={path} style="stroke" strokeWidth={rim} strokeJoin="round" strokeCap="round"
        color={colors.mapUnknown} opacity={0.7}
      />
      <Path path={path} style="stroke" strokeWidth={width} strokeJoin="round" color={colors.cyan}>
        <DashPathEffect intervals={dashes} />
      </Path>
    </>
  );
});

/** Where BB-8 is going; or, while `asking`, where it would go. */
export function Target({ at: [x, y], meter, asking }: { at: Point; meter: Scale; asking: boolean }) {
  const dp = useDerivedValue(() => [{ scale: 1 / meter.value }]);
  return (
    <Group transform={[{ translateX: x }, { translateY: -y }]}>
      <Group transform={dp} style="stroke">
        <Path path={CROSSHAIR} strokeWidth={5} color={colors.mapUnknown} opacity={0.7} />
        <Path path={CROSSHAIR} strokeWidth={2} color={asking ? colors.textSecondary : colors.cyan} />
      </Group>
    </Group>
  );
}

// A ring with four ticks across it, open in the middle.
const CROSSHAIR = 'M-9 0A9 9 0 1 1 9 0A9 9 0 1 1 -9 0M-14 0H-5M5 0H14M0 -14V-5M0 5V14';

const HATCH_M = 0.05; // between the hatch lines of predicted walls

function predictedPaths({ cells, res }: PredictedWalls): { area: SkPath; hatch: SkPath } {
  const area = Skia.PathBuilder.Make();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let k = 0; k + 1 < cells.length; k += 2) {
    const x = (cells[k] ?? 0) * res;
    const y = -((cells[k + 1] ?? 0) + 1) * res;
    area.addRect(Skia.XYWHRect(x, y, res, res));
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x + res);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y + res);
  }
  // Diagonals over the cells' bounds; the cells clip them.
  const hatch = Skia.PathBuilder.Make();
  const height = maxY - minY;
  for (let x = minX - height; x <= maxX; x += HATCH_M) hatch.moveTo(x, maxY).lineTo(x + height, minY);
  const paths = { area: area.detach(), hatch: hatch.detach() };
  area.dispose();
  hatch.dispose();
  return paths;
}

/**
 * Walls a model guesses from the map (Phase 9A research overlay): faint and hatched, never solid like
 * confirmed walls. Rebuilt only when a new prediction arrives.
 */
export const Predicted = memo(function Predicted({ walls, meter }: { walls: PredictedWalls; meter: Scale }) {
  const paths = useMemo(() => predictedPaths(walls), [walls]);
  useOwned(paths.area);
  useOwned(paths.hatch);
  const width = useDerivedValue(() => 1.25 / meter.value);
  if (walls.cells.length === 0) return null;
  return (
    <Group clip={paths.area}>
      <Path path={paths.area} color={colors.mapWall} opacity={0.12} />
      <Path path={paths.hatch} style="stroke" strokeWidth={width} color={colors.mapWall} opacity={0.6} />
    </Group>
  );
});

function segments(flat: Float32Array, stride: number, keep: (i: number) => boolean = () => true): SkPath {
  const builder = Skia.PathBuilder.Make();
  for (let i = 0; i + 3 < flat.length; i += stride) {
    if (!keep(i)) continue;
    builder.moveTo(flat[i] ?? 0, -(flat[i + 1] ?? 0)).lineTo(flat[i + 2] ?? 0, -(flat[i + 3] ?? 0));
  }
  const path = builder.detach();
  builder.dispose();
  return path;
}

/**
 * Structure hypotheses (13B, doc 09): what Phase 10 guesses about walls and doorways. Lavender and
 * dashed or dotted, at low opacity, so a guess is never taken for a confirmed (solid cyan) wall.
 * Inferred walls: long dashes. Candidate doorways and wall gaps: faint dots across the passage.
 * A doorway BB-8 went through: a thin solid lavender link. Rebuilt only when the brain's
 * hypotheses revision changes.
 */
export const Hypotheses = memo(function Hypotheses({ geometry, meter }: { geometry: Phase10HypothesisGeometry; meter: Scale }) {
  const paths = useMemo(() => ({
    walls: segments(geometry.walls, 5),
    open: segments(geometry.openings, 5, i => geometry.openings[i + 4] === 0),
    crossed: segments(geometry.openings, 5, i => geometry.openings[i + 4] === 1),
    gaps: segments(geometry.gaps, 4),
  }), [geometry]);
  useOwned(paths.walls);
  useOwned(paths.open);
  useOwned(paths.crossed);
  useOwned(paths.gaps);
  const width = useDerivedValue(() => 1.5 / meter.value);
  const dashes = useDerivedValue(() => [8 / meter.value, 6 / meter.value]);
  const dots = useDerivedValue(() => [2 / meter.value, 5 / meter.value]);
  return (
    <>
      <Path path={paths.walls} style="stroke" strokeWidth={width} color={colors.guess} opacity={0.55}>
        <DashPathEffect intervals={dashes} />
      </Path>
      <Path path={paths.gaps} style="stroke" strokeWidth={width} strokeCap="round" color={colors.guess} opacity={0.4}>
        <DashPathEffect intervals={dots} />
      </Path>
      <Path path={paths.open} style="stroke" strokeWidth={width} strokeCap="round" color={colors.guess} opacity={0.7}>
        <DashPathEffect intervals={dots} />
      </Path>
      <Path path={paths.crossed} style="stroke" strokeWidth={width} strokeCap="round" color={colors.guess} opacity={0.9} />
    </>
  );
});

/** Where the map ends and BB-8 could look next. Square and amber: bumps are round, walls are cyan. */
export const Frontiers = memo(function Frontiers({ points, meter }: { points: readonly Point[]; meter: Scale }) {
  const dot = useDerivedValue(() => 6 / meter.value);
  const rim = useDerivedValue(() => 9 / meter.value);
  const at = useMemo(() => points.map(([x, y]) => ({ x, y: -y })), [points]);
  if (at.length === 0) return null;
  return (
    <>
      <Points points={at} style="stroke" strokeCap="square" strokeWidth={rim} color={colors.mapUnknown} />
      <Points points={at} style="stroke" strokeCap="square" strokeWidth={dot} color={colors.warning} />
    </>
  );
});

/** Every 50 cm, stronger every meter. */
export function Grid({ meter }: { meter: Scale }) {
  const width = useDerivedValue(() => 1 / meter.value);
  return [0.5, 0].map(start => <GridLines key={start} start={start} opacity={start ? 0.35 : 0.7} width={width} />);
}

function GridLines({ start, opacity, width }: { start: number; opacity: number; width: Scale }) {
  const path = useOwned(useMemo(() => {
    const builder = Skia.PathBuilder.Make();
    for (let at = start - GRID_HALF_M; at <= GRID_HALF_M; at++) {
      builder.moveTo(at, -GRID_HALF_M).lineTo(at, GRID_HALF_M);
      builder.moveTo(-GRID_HALF_M, at).lineTo(GRID_HALF_M, at);
    }
    const lines = builder.detach();
    builder.dispose();
    return lines;
  }, [start]));
  return <Path path={path} style="stroke" strokeWidth={width} color={colors.stroke} opacity={opacity} />;
}

export function Bumps({ bumps, meter }: { bumps: readonly MapCollision[]; meter: Scale }) {
  const dot = useDerivedValue(() => 8 / meter.value);
  const rim = useDerivedValue(() => 11 / meter.value);
  const [all, known, fresh] = useMemo(() => {
    const at = (which: readonly MapCollision[]) => which.map(({ x, y }) => ({ x, y: -y }));
    return [at(bumps), at(bumps.filter(bump => bump.known)), at(bumps.filter(bump => !bump.known))];
  }, [bumps]);
  if (bumps.length === 0) return null;
  return (
    <>
      <Points points={all} style="stroke" strokeCap="round" strokeWidth={rim} color={colors.mapUnknown} />
      <Points points={fresh} style="stroke" strokeCap="round" strokeWidth={dot} color={colors.coral} />
      <Points points={known} style="stroke" strokeCap="round" strokeWidth={dot} color={colors.cream} />
    </>
  );
}

export function Home({ meter }: { meter: Scale }) {
  const dp = useDerivedValue(() => [{ scale: 1 / meter.value }]);
  return (
    <Group transform={dp} color={colors.white}>
      <Rect x={-14} y={-0.75} width={28} height={1.5} />
      <Rect x={-0.75} y={-14} width={1.5} height={28} />
    </Group>
  );
}

type Dot = { x: number; y: number };

/**
 * SLAM's guesses of where BB-8 is, as [x, y, weight, …]. Three tones: a guess much more likely
 * than the average is brighter and larger, a much less likely one fainter and smaller.
 */
export const Particles = memo(function Particles({ particles, meter }: { particles: Float32Array; meter: Scale }) {
  const thin = useDerivedValue(() => 2.5 / meter.value);
  const wide = useDerivedValue(() => 3.5 / meter.value);
  const [unlikely, typical, likely] = useMemo(() => {
    let total = 0;
    for (let i = 2; i < particles.length; i += 3) total += particles[i] ?? 0;
    const average = total / (particles.length / 3);
    const tones: [Dot[], Dot[], Dot[]] = [[], [], []];
    for (let i = 0; i + 2 < particles.length; i += 3) {
      const weight = particles[i + 2] ?? 0;
      const tone = weight < average * 0.5 ? 0 : weight <= average * 1.5 ? 1 : 2;
      tones[tone].push({ x: particles[i] ?? 0, y: -(particles[i + 1] ?? 0) });
    }
    return tones;
  }, [particles]);
  return (
    <>
      {unlikely.length > 0 && (
        <Points points={unlikely} style="stroke" strokeCap="round" strokeWidth={thin} color={colors.textDisabled} />
      )}
      {typical.length > 0 && (
        <Points points={typical} style="stroke" strokeCap="round" strokeWidth={thin} color={colors.textSecondary} />
      )}
      {likely.length > 0 && (
        <Points points={likely} style="stroke" strokeCap="round" strokeWidth={wide} color={colors.white} />
      )}
    </>
  );
});

/** The robot's pose as drawn, and how far off it may be in meters. They glide between readings. */
export type DrawnPose = Record<'x' | 'y' | 'theta' | 'spread', SharedValue<number>>;

function robotRadius(meter: number): number {
  'worklet';
  return Math.max(ROBOT_RADIUS_M, ROBOT_MIN_DP / meter);
}

/** BB-8 is most likely inside: two spreads past the marker's edge, so it is never hidden under it. */
export function Halo({ pose, meter, lost }: { pose: DrawnPose; meter: Scale; lost: boolean }) {
  const transform = useDerivedValue(() => [{ translateX: pose.x.value }, { translateY: -pose.y.value }]);
  const radius = useDerivedValue(() => robotRadius(meter.value) + 2 * Math.min(HALO_MAX_M, pose.spread.value));
  const opacity = useDerivedValue(() => (
    Math.min(1, Math.max(0, (pose.spread.value - HALO_FROM_M) / (HALO_SHOWN_M - HALO_FROM_M)))
  ));
  const line = useDerivedValue(() => 1 / meter.value);
  const color = lost ? colors.coral : colors.orange;
  return (
    <Group transform={transform} opacity={opacity}>
      <Circle cx={0} cy={0} r={radius} color={color} opacity={0.14} />
      <Circle cx={0} cy={0} r={radius} style="stroke" strokeWidth={line} color={color} opacity={0.8} />
    </Group>
  );
}

/** At its real size, but never too small to find. Scene y points down, so angles turn the other way. */
export function Robot({ pose, meter }: { pose: DrawnPose; meter: Scale }) {
  const transform = useDerivedValue(() => [
    { translateX: pose.x.value }, { translateY: -pose.y.value }, { rotate: -pose.theta.value },
    { scale: robotRadius(meter.value) },
  ]);
  return (
    <Group transform={transform}>
      <Path path="M0 -.14 H2 V-.65 L3 0 L2 .65 V.14 H0 Z" color={colors.cream} />
      <Circle cx={0} cy={0} r={1.12} color={colors.mapUnknown} />
      <Circle cx={0} cy={0} r={1} color={colors.ceramic} />
      <Circle cx={0} cy={0} r={0.66} style="stroke" strokeWidth={0.3} color={colors.orange} />
      <Circle cx={-1} cy={0} r={0.3} color={colors.tail} />
    </Group>
  );
}
