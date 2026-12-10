import { memo, useEffect, useMemo } from 'react';
import { useDerivedValue, type SharedValue } from 'react-native-reanimated';
import {
  AlphaType, Circle, ColorType, FilterMode, Group, Image, MipmapMode, Path, Points, Rect, Skia,
  type SkImage, type SkPath,
} from 'react-native-skia';
import { CHUNK_SIZE, type ChunkSnapshot, type MapCollision } from '../../runtime';
import { quantizedToRgba } from '../../shared/mapPalette';
import { colors } from '../theme';

/*
 * What MapCanvas draws, inside its <Canvas>, in scene coordinates: meters from home, x right and
 * y DOWN, as Skia draws. World y points up, so this file negates every world y, and the camera
 * only moves and scales. `meter` is the length in dp of one meter, the camera's scale.
 *
 * Skia's renderer unmounts and cleans up after it has recorded the scene without the old props, so
 * each component here frees its own native objects when they change or it goes away.
 */

const ROBOT_RADIUS_M = 0.035;
const ROBOT_MIN_DP = 7;
const GRID_HALF_M = 25;
const JUMP_M = 0.5; // further than BB-8 rolls between two points, so the line breaks

type Scale = SharedValue<number>;
type Point = readonly [x: number, y: number];

function useOwned<T extends { dispose: () => void }>(value: T): T {
  useEffect(() => () => value.dispose(), [value]);
  return value;
}

/** A 16 × 16 px image of one chunk. Rows of cells go up the map; rows of pixels go down. */
function chunkImage(cells: Int8Array): SkImage {
  const rgba = new Uint8Array(CHUNK_SIZE * CHUNK_SIZE * 4);
  for (let ly = 0; ly < CHUNK_SIZE; ly++) {
    const row = CHUNK_SIZE - 1 - ly;
    for (let lx = 0; lx < CHUNK_SIZE; lx++) {
      rgba.set(quantizedToRgba(cells[lx + ly * CHUNK_SIZE] ?? 0), (lx + row * CHUNK_SIZE) * 4);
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

function polyline(points: readonly Point[]): SkPath {
  const builder = Skia.PathBuilder.Make();
  let last: Point | undefined;
  for (const point of points) {
    const [x, y] = point;
    if (last && Math.hypot(x - last[0], y - last[1]) < JUMP_M) builder.lineTo(x, -y);
    else builder.moveTo(x, -y);
    last = point;
  }
  const path = builder.detach();
  builder.dispose();
  return path;
}

export function Trail({ points, meter }: { points: readonly Point[]; meter: Scale }) {
  const path = useOwned(useMemo(() => polyline(points), [points]));
  const width = useDerivedValue(() => 2 / meter.value);
  return (
    <Path path={path} style="stroke" strokeWidth={width} strokeJoin="round" strokeCap="round" color={colors.orange} />
  );
}

/** Every 50 cm, stronger every meter. */
export function Grid({ meter }: { meter: Scale }) {
  const width = useDerivedValue(() => 1 / meter.value);
  return [0.5, 0].map(start => <GridLines key={start} start={start} opacity={start ? 0.1 : 0.2} width={width} />);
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
  return <Path path={path} style="stroke" strokeWidth={width} color={colors.ink} opacity={opacity} />;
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
      <Points points={all} style="stroke" strokeCap="round" strokeWidth={rim} color={colors.plate} />
      <Points points={fresh} style="stroke" strokeCap="round" strokeWidth={dot} color={colors.red} />
      <Points points={known} style="stroke" strokeCap="round" strokeWidth={dot} color={colors.success} />
    </>
  );
}

export function Home({ meter }: { meter: Scale }) {
  const dp = useDerivedValue(() => [{ scale: 1 / meter.value }]);
  return (
    <Group transform={dp} color={colors.ink}>
      <Rect x={-14} y={-0.75} width={28} height={1.5} />
      <Rect x={-0.75} y={-14} width={1.5} height={28} />
    </Group>
  );
}

/** The robot's pose as drawn: it glides between readings. */
export type DrawnPose = { x: SharedValue<number>; y: SharedValue<number>; theta: SharedValue<number> };

/** At its real size, but never too small to find. Scene y points down, so angles turn the other way. */
export function Robot({ pose, meter }: { pose: DrawnPose; meter: Scale }) {
  const transform = useDerivedValue(() => [
    { translateX: pose.x.value }, { translateY: -pose.y.value }, { rotate: -pose.theta.value },
    { scale: Math.max(ROBOT_RADIUS_M, ROBOT_MIN_DP / meter.value) },
  ]);
  return (
    <Group transform={transform}>
      <Path path="M0 -.14 H2 V-.65 L3 0 L2 .65 V.14 H0 Z" color={colors.ink} />
      <Circle cx={0} cy={0} r={1} color={colors.ink} />
      <Circle cx={0} cy={0} r={0.88} color={colors.orange} />
      <Circle cx={0} cy={0} r={0.45} color={colors.plate} />
    </Group>
  );
}
