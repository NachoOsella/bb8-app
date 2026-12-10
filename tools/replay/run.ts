import { BaselineMapper, type BaselineEvent } from '../../app/src/brain/map/BaselineMapper';
import { CHUNK_SIZE, type ChunkKey } from '../../app/src/brain/map/ChunkedGrid';
import { MAP_PARAMS, type MapParams, type Pose } from '../../app/src/brain/map/params';
import { fieldsForMasks, PacketCollector, parseAsyncMessage } from '../../app/src/protocol';
import type { SessionHeader, SessionLine } from '../../app/src/recorder/schema';
import { wrapRad } from '../../app/src/shared/angles';
import { cmToM, yawDegToThetaRad } from '../../app/src/runtime/adapters';
import { quantizedToRgba } from '../../app/src/shared/mapPalette';
import type { FrameCollision, FrameMark, FramesLine } from './framesSchema';

const FRAME_MS = 100;
type Options = { fromRx?: boolean; seed?: number; params?: unknown };
export type Trajectory = (Readonly<Pose> & { t: number })[];

export function replay(lines: readonly SessionLine[], options: Options = {}) {
  const header = sessionHeader(lines);
  const recordedParams = Object.fromEntries(
    Object.entries(header.config.brainParams).filter(([key]) => Object.hasOwn(MAP_PARAMS, key)),
  );
  const overrides = options.params === undefined ? {} : validatedParams(options.params);
  const mapper = new BaselineMapper({ ...MAP_PARAMS, ...validatedParams({ ...recordedParams, ...overrides }) });
  const frames: FramesLine[] = [{
    k: 'meta', version: 1, seed: options.seed ?? header.seed, roomId: header.room?.id ?? null,
    res: mapper.grid.res, chunkSize: CHUNK_SIZE, intervalMs: FRAME_MS,
    palette: { minQ: -127, rgba: Array.from({ length: 255 }, (_, i) => quantizedToRgba(i - 127)) },
  }];
  const trajectory: Trajectory = [];
  const revisions = new Map<ChunkKey, number>();
  const collisions: FrameCollision[] = [];
  const events: BaselineEvent[] = [];
  const marks: FrameMark[] = [];
  let lastFrame = -Infinity;
  let last: { x: number; y: number; theta: number } | undefined;
  let initialYaw: number | undefined;
  let firstLocator: { x: number; y: number } | undefined;
  let rawPose = mapper.pose;
  let mode = 'manual';
  let animation = false;
  let collisionCount = 0;
  let decodedSamples = 0;
  let rxErrors = 0;
  let t = 0;
  const { mask, mask2 } = header.config.streaming;
  const fields = fieldsForMasks(Number(mask), Number(mask2));
  const collector = new PacketCollector(packet => {
    if (packet.kind !== 'async') return;
    const parsed = parseAsyncMessage(packet, fields);
    if (!parsed.ok) { rxErrors++; return; }
    if (parsed.value?.kind === 'sample') {
      const { locatorX, locatorY, yaw } = parsed.value.sample;
      decodedSamples++;
      sample(locatorX ?? null, locatorY ?? null, yaw ?? null);
    }
    if (parsed.value?.kind === 'collision') bump();
  }, () => { rxErrors++; });

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    t = line.t;
    switch (line.k) {
      case 'rx': if (options.fromRx) collector.push(hexBytes(line.hex)); break;
      case 'sample': if (!options.fromRx) sample(line.x, line.y, line.yaw); break;
      case 'collision': if (!options.fromRx) bump(); break;
      case 'behavior': mode = line.name; animation = /dance|animat/i.test(mode); break;
      case 'cmd': animation = line.source === 'animation'; break;
      case 'reanchor':
        events.push(mapper.reanchor(t));
        trajectory.push({ ...mapper.pose, t });
        break;
      case 'mark': marks.push({ t, label: line.label }); break;
    }
    if (lines[i + 1]?.t !== t && (t - lastFrame >= FRAME_MS || i === lines.length - 1)) frame();
  }

  if (options.fromRx && decodedSamples === 0) throw new Error('No streaming samples decoded from RX');
  if (frames.length === 1) frame();
  return { frames, trajectory, snapshot: mapper.grid.exportSnapshot(), durationMs: t, collisionCount, rxErrors };

  function sample(x: number | null, y: number | null, yaw: number | null): void {
    if (x === null || y === null) return;
    if (yaw !== null) initialYaw ??= yaw;
    const theta = yaw === null ? (last?.theta ?? mapper.pose.theta) : yawDegToThetaRad(yaw, initialYaw ?? yaw);
    const current = { x: cmToM(x), y: cmToM(y), theta };
    firstLocator ??= current;
    rawPose = { x: current.x - firstLocator.x, y: current.y - firstLocator.y, theta };
    mapper.step({
      nowMs: t,
      odometry: last ? { dx: current.x - last.x, dy: current.y - last.y, dTheta: wrapRad(theta - last.theta) } : undefined,
    });
    last = current;
    trajectory.push({ ...mapper.pose, t });
  }

  function bump(): void {
    collisionCount++;
    for (const event of mapper.step({ nowMs: t, collisions: [{ duringAnimation: animation, fromWallFollow: mode === 'WallFollow' }] })) {
      events.push(event);
      if (event.kind !== 'Reanchored') {
        collisions.push({ x: event.x, y: event.y, known: event.kind === 'KnownObstacleHit', t });
      }
    }
  }

  function frame(): void {
    const { fullRefresh, chunks } = mapper.grid.exportSnapshot(revisions, frames.length === 1);
    frames.push({
      k: 'frame', t, pose: mapper.pose, rawPose, mode, fullRefresh,
      chunks: chunks.map(({ key, revision, data }) => {
        revisions.set(key, revision);
        const [cx, cy] = key.split(',').map(Number) as [number, number];
        return { cx, cy, rev: revision, q: Array.from(data) };
      }),
      collisions: collisions.splice(0), events: events.splice(0), marks: marks.splice(0),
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

function validatedParams(input: unknown): Partial<MapParams> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a map parameters object');
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(MAP_PARAMS, key) || typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Invalid map parameter: ${key}`);
    }
  }
  const params = { ...MAP_PARAMS, ...input };
  if (params.res <= 0 || params.rRobot <= 0 || params.sigmaParallel <= 0 ||
      params.sigmaPerp <= 0 || params.sigmaSegPerp <= 0 || params.lMin > 0 || params.lMax < 0) {
    throw new Error('Invalid map parameter bounds');
  }
  return input as Partial<MapParams>;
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
