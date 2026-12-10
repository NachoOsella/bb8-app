import type { ChunkKey, MapSnapshot } from '../brain/map/ChunkedGrid';
import type { Pose } from '../brain/map/params';
import { ParticleFilter, type MapExportCache, type SlamEvent, type SlamOutput } from '../brain/slam';
import type { SensorSample } from '../controller';
import { cmToM, mmPerSecToMPerSec, yawDegToThetaRad } from './adapters';

const PATH_SPACING_M = 0.03;
const MAX_PATH_POINTS = 600;
const MAX_COLLISIONS = 200;
const BRAIN_LOG_INTERVAL_MS = 500;
// Match the simulator's nominal speed conversion for slip detection.
const MPS_PER_SPEED_UNIT = 0.0045;
const COMMAND_SPEED_TTL_MS = 550; // matches the controller's 500 ms joystick dead-man
const HOME_POINT = [0, 0] as const;

export type LiveMapDelta = { seq: number } & MapSnapshot;
export type MapCollision = Readonly<{ x: number; y: number; known: boolean; t: number }>;
export type MapSpread = SlamOutput['spread'];
export type LocalizationEvent = Readonly<{ kind: 'Lost' | 'Relocalized'; atMs: number }>;

export class LiveMap {
  private filter: ParticleFilter;
  private initialYawDeg?: number;
  private lastYawDeg = 0;
  private commandedSpeedMps = 0;
  private commandedSpeedAtMs = -Infinity;
  private slamLost = false;
  private localizationEvent: LocalizationEvent | null = null;
  private lastBrainLogAtMs = -Infinity;
  private seq = 0;
  private pendingFullRefresh = true;
  private lastSentSourceId: number | null = null;
  private readonly lastSentRevisions = new Map<ChunkKey, number>();
  private readonly path: (readonly [number, number])[] = [HOME_POINT];
  private readonly collisions: MapCollision[] = [];
  private cachedPath: readonly (readonly [number, number])[] = [HOME_POINT];
  private cachedCollisions: readonly MapCollision[] = [];
  private particleCloud?: { output: SlamOutput; data: Float32Array };

  constructor(seed = 0) {
    this.filter = new ParticleFilter(seed);
  }

  get pose(): Readonly<Pose> {
    return this.filter.output.bestPose;
  }

  get spread(): MapSpread {
    return this.filter.output.spread;
  }

  get confidence(): number {
    return this.filter.output.confidence;
  }

  get lost(): boolean {
    return this.slamLost;
  }

  get lastLocalizationEvent(): LocalizationEvent | null {
    return this.localizationEvent;
  }

  get params() {
    return this.filter.params;
  }

  setCommandedSpeed(speedUnits: number, nowMs = -Infinity): void {
    this.commandedSpeedMps = Math.min(255, Math.max(0, speedUnits)) * MPS_PER_SPEED_UNIT;
    this.commandedSpeedAtMs = speedUnits > 0 ? nowMs : -Infinity;
  }

  private effectiveCommandedSpeed(nowMs: number): number {
    return nowMs - this.commandedSpeedAtMs <= COMMAND_SPEED_TTL_MS ? this.commandedSpeedMps : 0;
  }

  copyPath(): readonly (readonly [number, number])[] {
    return this.cachedPath;
  }

  copyCollisions(): readonly MapCollision[] {
    return this.cachedCollisions;
  }

  copyParticles(): Float32Array {
    const output = this.filter.output;
    if (this.particleCloud?.output !== output) {
      const data = new Float32Array(output.particles.length * 3);
      let i = 0;
      for (const { x, y, w } of output.particles) {
        data[i++] = x;
        data[i++] = y;
        data[i++] = w;
      }
      this.particleCloud = { output, data };
    }
    return this.particleCloud.data;
  }

  onSample(sample: SensorSample, nowMs: number): {
    pose: Readonly<Pose>; spread: number; events: readonly SlamEvent[]; logBrain: boolean;
  } {
    const { locatorX, locatorY, yaw, vx, vy } = sample;
    if (yaw != null) {
      this.initialYawDeg ??= yaw;
      this.lastYawDeg = yaw;
    }
    const odometry = locatorX != null && locatorY != null ? {
      x: cmToM(locatorX), y: cmToM(locatorY),
      theta: yawDegToThetaRad(this.lastYawDeg, this.initialYawDeg ?? this.lastYawDeg),
      speedMps: vx != null && vy != null ? mmPerSecToMPerSec(Math.hypot(vx, vy)) : undefined,
    } : undefined;
    const { bestPose: pose, spread, events } = this.filter.step({
      nowMs, odometry, commandedSpeedMps: this.effectiveCommandedSpeed(nowMs),
    });
    const [lastX, lastY] = this.path[this.path.length - 1] ?? HOME_POINT;
    if (Math.hypot(pose.x - lastX, pose.y - lastY) >= PATH_SPACING_M) this.appendPath([pose.x, pose.y]);

    const localizationChanged = this.trackLocalization(events);
    const logBrain = localizationChanged || nowMs - this.lastBrainLogAtMs >= BRAIN_LOG_INTERVAL_MS;
    if (logBrain) this.lastBrainLogAtMs = nowMs;
    return { pose, spread: spread.posM, events, logBrain };
  }

  onCollision(nowMs: number): readonly SlamEvent[] {
    const { events } = this.filter.step({
      nowMs,
      collisions: [{ duringAnimation: false, fromWallFollow: false }],
      commandedSpeedMps: this.effectiveCommandedSpeed(nowMs),
    });
    let addedCollision = false;
    for (const event of events) {
      if (event.kind !== 'NewObstacle' && event.kind !== 'KnownObstacleHit') continue;
      this.collisions.push({ x: event.x, y: event.y, known: event.kind === 'KnownObstacleHit', t: event.t });
      if (this.collisions.length > MAX_COLLISIONS) this.collisions.shift();
      addedCollision = true;
    }
    if (addedCollision) this.cachedCollisions = this.collisions.slice();
    this.trackLocalization(events);
    return events;
  }

  reanchor(nowMs: number): readonly SlamEvent[] {
    const { events } = this.filter.reanchor(nowMs);
    this.appendPath(HOME_POINT);
    this.trackLocalization(events);
    return events;
  }

  reset(seed: number): void {
    this.filter = new ParticleFilter(seed);
    this.initialYawDeg = undefined;
    this.lastYawDeg = 0;
    this.slamLost = false;
    this.localizationEvent = null;
    this.lastBrainLogAtMs = -Infinity;
    this.path.length = 0;
    this.path.push(HOME_POINT);
    this.cachedPath = [HOME_POINT];
    this.collisions.length = 0;
    this.cachedCollisions = [];
    this.particleCloud = undefined;
    this.lastSentSourceId = null;
    this.lastSentRevisions.clear();
    this.pendingFullRefresh = true;
    this.seq++;
  }

  flushDelta(): LiveMapDelta | null {
    const cache: MapExportCache = { sourceParticleId: this.lastSentSourceId, revisions: this.lastSentRevisions };
    const snapshot = this.filter.exportMapSnapshot(cache, this.pendingFullRefresh);
    if (!snapshot.fullRefresh && snapshot.chunks.length === 0) return null;
    if (snapshot.fullRefresh) this.lastSentRevisions.clear();
    this.lastSentSourceId = snapshot.sourceParticleId;
    for (const { key, revision } of snapshot.chunks) this.lastSentRevisions.set(key, revision);
    this.pendingFullRefresh = false;
    return { seq: ++this.seq, ...snapshot };
  }

  fullSnapshot(): LiveMapDelta {
    return { seq: this.seq, ...this.filter.exportMapSnapshot(undefined, true) };
  }

  private trackLocalization(events: readonly SlamEvent[]): boolean {
    let changed = false;
    for (const { kind, t } of events) {
      if (kind !== 'Lost' && kind !== 'Relocalized') continue;
      this.slamLost = kind === 'Lost';
      this.localizationEvent = { kind, atMs: t };
      changed = true;
    }
    return changed;
  }

  private appendPath(point: readonly [number, number]): void {
    this.path.push(point);
    if (this.path.length > MAX_PATH_POINTS) this.path.shift();
    this.cachedPath = this.path.slice();
  }
}
