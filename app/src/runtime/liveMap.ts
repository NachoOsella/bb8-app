import { BaselineMapper, type BaselineEvent } from '../brain/map/BaselineMapper';
import type { ChunkKey, MapSnapshot } from '../brain/map/ChunkedGrid';
import type { Pose } from '../brain/map/params';
import type { SensorSample } from '../controller';
import { wrapRad } from '../shared/angles';
import { cmToM, yawDegToThetaRad } from './adapters';

const PATH_SPACING_M = 0.03;
const MAX_PATH_POINTS = 600;
const MAX_COLLISIONS = 200;
const BRAIN_LOG_INTERVAL_MS = 500;
const HOME_POINT = [0, 0] as const;

export type LiveMapDelta = { seq: number } & MapSnapshot;
export type MapCollision = Readonly<{ x: number; y: number; known: boolean; t: number }>;

export class LiveMap {
  private mapper = new BaselineMapper();
  private initialYawDeg?: number;
  private lastSample?: Pose;
  private lastBrainLogAtMs = -Infinity;
  private seq = 0;
  private pendingFullRefresh = true;
  private readonly lastSentRevisions = new Map<ChunkKey, number>();
  private readonly path: (readonly [number, number])[] = [HOME_POINT];
  private readonly collisions: MapCollision[] = [];
  private cachedPath: readonly (readonly [number, number])[] = [HOME_POINT];
  private cachedCollisions: readonly MapCollision[] = [];

  get pose(): Readonly<Pose> {
    return this.mapper.pose;
  }

  copyPath(): readonly (readonly [number, number])[] {
    return this.cachedPath;
  }

  copyCollisions(): readonly MapCollision[] {
    return this.cachedCollisions;
  }

  onSample(sample: SensorSample, nowMs: number): { pose: Readonly<Pose>; logBrain: boolean } {
    const { locatorX, locatorY, yaw } = sample;
    if (yaw != null) this.initialYawDeg ??= yaw;
    if (locatorX != null && locatorY != null) {
      const previous = this.lastSample;
      const current = {
        x: cmToM(locatorX), y: cmToM(locatorY),
        theta: yaw != null ? yawDegToThetaRad(yaw, this.initialYawDeg ?? yaw) : (previous?.theta ?? this.pose.theta),
      };
      const from = previous ?? current;
      this.mapper.step({ nowMs, odometry: {
        dx: current.x - from.x, dy: current.y - from.y, dTheta: wrapRad(current.theta - from.theta),
      } });
      this.lastSample = current;
      const { x, y } = this.pose;
      const [lastX, lastY] = this.path[this.path.length - 1] ?? HOME_POINT;
      if (Math.hypot(x - lastX, y - lastY) >= PATH_SPACING_M) this.appendPath([x, y]);
    }
    const logBrain = nowMs - this.lastBrainLogAtMs >= BRAIN_LOG_INTERVAL_MS;
    if (logBrain) this.lastBrainLogAtMs = nowMs;
    return { pose: this.pose, logBrain };
  }

  onCollision(nowMs: number): BaselineEvent[] {
    const events = this.mapper.step({ nowMs, collisions: [{ duringAnimation: false, fromWallFollow: false }] });
    for (const event of events) {
      if (event.kind === 'Reanchored') continue;
      this.collisions.push({ x: event.x, y: event.y, known: event.kind === 'KnownObstacleHit', t: event.t });
      if (this.collisions.length > MAX_COLLISIONS) this.collisions.shift();
    }
    if (events.some(event => event.kind !== 'Reanchored')) this.cachedCollisions = this.collisions.slice();
    return events;
  }

  reanchor(nowMs: number): BaselineEvent {
    const event = this.mapper.reanchor(nowMs);
    this.appendPath(HOME_POINT);
    return event;
  }

  reset(): void {
    this.mapper = new BaselineMapper();
    this.initialYawDeg = undefined;
    this.lastSample = undefined;
    this.lastBrainLogAtMs = -Infinity;
    this.path.length = 0;
    this.path.push(HOME_POINT);
    this.cachedPath = [HOME_POINT];
    this.collisions.length = 0;
    this.cachedCollisions = [];
    this.lastSentRevisions.clear();
    this.pendingFullRefresh = true;
    this.seq++;
  }

  flushDelta(): LiveMapDelta | null {
    const snapshot = this.mapper.grid.exportSnapshot(this.lastSentRevisions, this.pendingFullRefresh);
    if (!snapshot.fullRefresh && snapshot.chunks.length === 0) return null;
    this.pendingFullRefresh = false;
    for (const { key, revision } of snapshot.chunks) this.lastSentRevisions.set(key, revision);
    return { seq: ++this.seq, ...snapshot };
  }

  fullSnapshot(): LiveMapDelta {
    return { seq: this.seq, ...this.mapper.grid.exportSnapshot(undefined, true) };
  }

  private appendPath(point: readonly [number, number]): void {
    this.path.push(point);
    if (this.path.length > MAX_PATH_POINTS) this.path.shift();
    this.cachedPath = this.path.slice();
  }
}
