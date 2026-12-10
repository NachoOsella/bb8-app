import { BaselineMapper } from '../../app/src/brain/map/BaselineMapper';
import { CHUNK_SIZE, type ChunkKey } from '../../app/src/brain/map/ChunkedGrid';
import { MAP_PARAMS, type MapParams, type Pose } from '../../app/src/brain/map/params';
import {
  ParticleFilter, SLAM_PARAMS, type MapExportCache, type SlamOdometryInput, type SlamStepInput,
} from '../../app/src/brain/slam';
import { fieldsForMasks, PacketCollector, parseAsyncMessage } from '../../app/src/protocol';
import type { SessionHeader, SessionLine } from '../../app/src/recorder/schema';
import { wrapRad } from '../../app/src/shared/angles';
import { cmToM, yawDegToThetaRad } from '../../app/src/runtime/adapters';
import { quantizedToRgba } from '../../app/src/shared/mapPalette';
import type { Frame, FrameCollision, FrameMark, FramesLine, NavigationBrainLine } from './framesSchema';

const FRAME_MS = 100;
const METERS_PER_SPEED_UNIT = 0.0045; // Matches Simulator.ts.
export type Mapper = 'slam' | 'baseline';
type Options = { fromRx?: boolean; seed?: number; params?: unknown; mapper?: Mapper; emitFrames?: boolean };
export type Trajectory = (Readonly<Pose> & { t: number; spreadPosM?: number })[];

export function replay(lines: readonly SessionLine[], options: Options = {}) {
  const header = sessionHeader(lines);
  const mapper = options.mapper ?? 'slam';
  const seed = options.seed ?? header.seed;
  const recorded = header.config.brainParams;
  const baseline = mapper === 'baseline' ? new BaselineMapper(mergedParams(MAP_PARAMS, recorded, options.params)) : undefined;
  const filter = mapper === 'slam' ? new ParticleFilter(seed, mergedParams(SLAM_PARAMS, recorded, options.params)) : undefined;
  const grid = () => filter?.bestGrid ?? baseline!.grid;
  const pose = () => filter?.output.bestPose ?? baseline!.pose;
  const emitFrames = options.emitFrames ?? true;
  const frames: FramesLine[] = emitFrames ? [{
    k: 'meta', version: 1, seed, roomId: header.room?.id ?? null,
    res: grid().res, chunkSize: CHUNK_SIZE, intervalMs: FRAME_MS,
    palette: { minQ: -127, rgba: Array.from({ length: 255 }, (_, i) => quantizedToRgba(i - 127)) },
  }] : [];
  const trajectory: Trajectory = [];
  const meanTrajectory: Trajectory | undefined = filter ? [] : undefined;
  const cache = { sourceParticleId: null as MapExportCache['sourceParticleId'], revisions: new Map<ChunkKey, number>() };
  const collisions: FrameCollision[] = [];
  const events: Frame['events'] = [];
  const marks: FrameMark[] = [];
  let lastFrame = -Infinity;
  let last: SlamOdometryInput | undefined;
  let initialYaw: number | undefined;
  let firstLocator: { x: number; y: number } | undefined;
  let rawPose = pose();
  let mode = 'manual';
  let plannedRoute: Frame['plannedRoute'];
  let frontiers: Frame['frontiers'];
  let animation = false;
  let commandedSpeedMps: number | undefined;
  let collisionCount = 0;
  let decodedSamples = 0;
  let rxErrors = 0;
  let resampleCount = 0;
  let maxSpreadPosM = filter?.output.spread.posM ?? null;
  let lostCount = 0;
  let tickCount = 0;
  let elapsedUs = 0;
  let t = 0;
  const { mask, mask2 } = header.config.streaming;
  const fields = fieldsForMasks(Number(mask), Number(mask2));
  const collector = new PacketCollector(packet => {
    if (packet.kind !== 'async') return;
    const parsed = parseAsyncMessage(packet, fields);
    if (!parsed.ok) { rxErrors++; return; }
    if (parsed.value?.kind === 'sample') {
      const { locatorX, locatorY, yaw, vx, vy } = parsed.value.sample;
      decodedSamples++;
      sample(locatorX, locatorY, yaw, vx, vy);
    }
    if (parsed.value?.kind === 'collision') bump();
  }, () => { rxErrors++; });

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    t = line.t;
    switch (line.k) {
      case 'rx': if (options.fromRx) collector.push(hexBytes(line.hex)); break;
      case 'sample': if (!options.fromRx) sample(line.x, line.y, line.yaw, line.vx, line.vy); break;
      case 'collision': if (!options.fromRx) bump(); break;
      case 'behavior':
        mode = line.name;
        animation = /dance|animat/i.test(mode);
        if (mode === 'manual') plannedRoute = frontiers = undefined;
        break;
      case 'brain': {
        const brain: NavigationBrainLine = line;
        if (brain.softCollision) bump(false);
        if (brain.mode === 'manual') plannedRoute = frontiers = undefined;
        else {
          if (brain.plannedRoute) plannedRoute = brain.plannedRoute.map(([x, y]) => [x, y]);
          if (brain.frontiers) frontiers = brain.frontiers.map(([x, y]) => [x, y]);
        }
        break;
      }
      case 'cmd':
        animation = line.source === 'animation';
        commandedSpeedMps = line.kind === 'roll' ? (line.speed ?? 0) * METERS_PER_SPEED_UNIT : 0;
        break;
      case 'reanchor':
        // The re-anchor changes the map pose, not the locator's coordinate frame.
        step({ reanchor: true, odometry: last });
        recordPose();
        break;
      case 'mark': if (emitFrames) marks.push({ t, label: line.label }); break;
    }
    if (emitFrames && lines[i + 1]?.t !== t && (t - lastFrame >= FRAME_MS || i === lines.length - 1)) frame();
  }

  if (options.fromRx && decodedSamples === 0) throw new Error('No streaming samples decoded from RX');
  if (emitFrames && frames.length === 1) frame();
  return {
    mapper, frames, trajectory, meanTrajectory, snapshot: grid().exportSnapshot(), durationMs: t, collisionCount, rxErrors,
    resampleCount, maxSpreadPosM, lostCount, tickCount, elapsedMs: elapsedUs / 1000,
  };

  function sample(x?: number | null, y?: number | null, yaw?: number | null, vx?: number | null, vy?: number | null): void {
    if (x == null || y == null) return;
    if (yaw != null) initialYaw ??= yaw;
    const theta = yaw == null ? (last?.theta ?? pose().theta) : yawDegToThetaRad(yaw, initialYaw ?? yaw);
    const speedMps = vx != null && vy != null ? Math.hypot(vx, vy) / 1000 : undefined;
    const current = { x: cmToM(x), y: cmToM(y), theta, speedMps };
    firstLocator ??= current;
    rawPose = { x: current.x - firstLocator.x, y: current.y - firstLocator.y, theta };
    step({ odometry: current });
    last = current;
    recordPose();
  }

  function bump(hardware = true): void {
    if (hardware) collisionCount++;
    const side = mode === 'WallFollow:left' ? 'left' : mode === 'WallFollow:right' ? 'right' : undefined;
    step({ collisions: [{ duringAnimation: animation, fromWallFollow: side !== undefined || mode === 'WallFollow', side }] });
  }

  function step({ odometry, collisions: hits, reanchor }: Omit<SlamStepInput, 'nowMs' | 'commandedSpeedMps'>): void {
    let tickEvents: readonly Frame['events'][number][];
    if (filter) {
      const input = { nowMs: t, odometry, collisions: hits, commandedSpeedMps, reanchor };
      const start = process.threadCpuUsage();
      const output = filter.step(input);
      accumulateCpu(start);
      maxSpreadPosM = Math.max(maxSpreadPosM ?? 0, output.spread.posM);
      tickEvents = output.events;
    } else if (reanchor) {
      const start = process.threadCpuUsage();
      const event = baseline!.reanchor(t);
      accumulateCpu(start);
      tickEvents = [event];
    } else {
      const delta = odometry && last ? {
        dx: odometry.x - last.x, dy: odometry.y - last.y, dTheta: wrapRad(odometry.theta - last.theta),
      } : undefined;
      const input = { nowMs: t, odometry: delta, collisions: hits };
      const start = process.threadCpuUsage();
      tickEvents = baseline!.step(input);
      accumulateCpu(start);
    }
    for (const event of tickEvents) {
      if (event.kind === 'Resampled') resampleCount++;
      if (event.kind === 'Lost') lostCount++;
      if (!emitFrames) continue;
      events.push(event);
      if (event.kind === 'NewObstacle' || event.kind === 'KnownObstacleHit') {
        collisions.push({ x: event.x, y: event.y, known: event.kind === 'KnownObstacleHit', t });
      }
    }
  }

  function accumulateCpu(start: ReturnType<typeof process.threadCpuUsage>): void {
    const { user, system } = process.threadCpuUsage(start);
    elapsedUs += user + system;
    tickCount++;
  }

  function recordPose(): void {
    if (filter) {
      const { bestPose, meanPose, spread } = filter.output;
      trajectory.push({ ...bestPose, t, spreadPosM: spread.posM });
      meanTrajectory?.push({ ...meanPose, t });
    } else {
      trajectory.push({ ...pose(), t });
    }
  }

  function frame(): void {
    const { sourceParticleId, fullRefresh, chunks } = filter
      ? filter.exportMapSnapshot(cache)
      : grid().exportSnapshot(cache.revisions, frames.length === 1);
    if (fullRefresh) cache.revisions.clear();
    cache.sourceParticleId = sourceParticleId;
    const output = filter?.output;
    frames.push({
      k: 'frame', t, pose: pose(), rawPose, mode, fullRefresh,
      chunks: chunks.map(({ key, revision, data }) => {
        cache.revisions.set(key, revision);
        const [cx, cy] = key.split(',').map(Number) as [number, number];
        return { cx, cy, rev: revision, q: Array.from(data) };
      }),
      collisions: collisions.splice(0), events: events.splice(0), marks: marks.splice(0),
      ...(plannedRoute?.length && { plannedRoute }),
      ...(frontiers?.length && { frontiers }),
      ...(output && {
        particles: output.particles.flatMap(({ x, y, w }) => [x, y, w]),
        spread: output.spread, confidence: output.confidence,
      }),
    });
    lastFrame = t;
  }
}

export function sessionHeader(lines: readonly SessionLine[]): SessionHeader {
  const header = lines[0];
  if (header?.k !== 'header' || header.format !== 'bb8-session' || header.version !== 1) {
    throw new Error('Expected a bb8-session v1 header');
  }
  return header;
}

export function parseSession(content: string): SessionLine[] {
  let lastTime = 0;
  return content.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    const value = JSON.parse(line) as SessionLine;
    if (!value || typeof value.k !== 'string' || !Number.isFinite(value.t) || value.t < lastTime) {
      throw new Error(`Invalid or out-of-order event on line ${i + 1}`);
    }
    lastTime = value.t;
    return [value];
  });
}

function mergedParams<P extends MapParams>(defaults: P, recorded: Record<string, unknown>, overrides: unknown): P {
  if (overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))) {
    throw new Error('Expected a map parameters object');
  }
  const relevant = Object.fromEntries(Object.entries(recorded).filter(([key]) => Object.hasOwn(defaults, key)));
  const input = { ...relevant, ...overrides };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(defaults, key) || typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid map parameter: ${key}`);
    }
  }
  const params = { ...defaults, ...input };
  if (params.res <= 0 || params.rRobot <= 0 || params.sigmaParallel <= 0 ||
      params.sigmaPerp <= 0 || params.sigmaSegPerp <= 0 || params.lMin > 0 || params.lMax < 0) {
    throw new Error('Invalid map parameter bounds');
  }
  return params;
}

function hexBytes(hex: string): Uint8Array {
  const compact = hex.replace(/\s/g, '');
  if (!/^(?:[0-9a-f]{2})*$/i.test(compact)) throw new Error('Invalid RX hex');
  return Uint8Array.from(compact.match(/../g) ?? [], byte => Number.parseInt(byte, 16));
}

export function snapshotJson(snapshot: ReturnType<typeof replay>['snapshot']): string {
  return JSON.stringify({
    ...snapshot, chunks: snapshot.chunks.toSorted((a, b) => a.key.localeCompare(b.key, 'en')).map(chunk =>
      ({ ...chunk, data: Array.from(chunk.data) })),
  }) + '\n';
}
