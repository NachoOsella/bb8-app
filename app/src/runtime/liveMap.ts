import { CorrectedOdometry, type CorrectorState } from '../brain/localization';
import { BaselineMapper } from '../brain/map/BaselineMapper';
import type { ChunkedGrid, ChunkKey, MapSnapshot } from '../brain/map/ChunkedGrid';
import type { Pose } from '../brain/map/params';
import { PLANNING_PARAMS } from '../brain/planning';
import { ParticleFilter, type MapExportCache, type SlamCollisionInput, type SlamEvent, type SlamOutput } from '../brain/slam';
import type { SensorSample } from '../controller';
import { wrapRad } from '../shared/angles';
import { MPS_PER_SPEED_UNIT } from '../shared/speed';
import { cmToM, mmPerSecToMPerSec, yawDegToThetaRad } from './adapters';

const PATH_SPACING_M = 0.03;
const MAX_PATH_POINTS = 600;
const MAX_COLLISIONS = 200;
const BRAIN_LOG_INTERVAL_MS = 500;
const COMMAND_SPEED_TTL_MS = 550; // matches the controller's 500 ms joystick dead-man
const HOME_POINT = [0, 0] as const;

export type LiveMapperKind = 'baseline' | 'slam';
export type LiveMapDelta = { seq: number } & MapSnapshot;
export type MapCollision = Readonly<{ x: number; y: number; known: boolean; t: number }>;
export type MapSpread = SlamOutput['spread'];
export type LocalizationEvent = Readonly<{ kind: 'Lost' | 'Relocalized'; atMs: number }>;
export type CellInspection = Readonly<{ state: 'free' | 'occupied' | 'unknown'; logOdds: number; probability: number }>;

type MapCollisionOptions = SlamCollisionInput & {
  softCollision?: boolean;
  /** The firmware's impact direction relative to BB-8's heading (rad), for the localization corrector. */
  relImpactRad?: number;
};

/** A recording line for the doc 21 corrector (recorder schema 'loc'). */
export type LocalizationLogEvent = {
  event: 'engaged' | 'fallback' | 'bias' | 'wallReanchor';
  bias: number; inlierFraction: number | null; sigmaDeg: number; contacts: number; correctionM?: number;
};

export class LiveMap {
  private mapper: BaselineMapper | ParticleFilter;
  private paused = false;
  private initialYawDeg?: number;
  private lastYawDeg = 0;
  private lastBaselineOdometry?: Pose;
  private commandedSpeedMps = 0;
  private commandedSpeedAtMs = -Infinity;
  private slamLost = false;
  private localizationEvent: LocalizationEvent | null = null;
  private lastBrainLogAtMs = -Infinity;
  private newObstacleAtMs: number | null = null;
  private seq = 0;
  private pendingFullRefresh = true;
  private lastSentSourceId: number | null = null;
  private readonly lastSentRevisions = new Map<ChunkKey, number>();
  private readonly path: (readonly [number, number])[] = [HOME_POINT];
  private readonly collisions: MapCollision[] = [];
  private cachedPath: readonly (readonly [number, number])[] = [HOME_POINT];
  private cachedCollisions: readonly MapCollision[] = [];
  private particleCloud?: { output: SlamOutput; data: Float32Array };
  /** Doc 21: wanted from the next start at home; baseline mapper only. */
  private correctionWanted = false;
  private correction?: CorrectedOdometry;
  private correctionActive = false;
  private readonly localizationEvents: LocalizationLogEvent[] = [];

  constructor(readonly kind: LiveMapperKind = 'baseline', seed = 0) {
    this.mapper = kind === 'slam' ? new ParticleFilter(seed) : new BaselineMapper();
  }

  get pose(): Readonly<Pose> {
    return this.mapper instanceof ParticleFilter ? this.mapper.output.bestPose : this.mapper.pose;
  }

  // Borrowed by runtime planning only. UI readers use snapshots or inspectCell.
  get grid(): ChunkedGrid {
    return this.mapper instanceof ParticleFilter ? this.mapper.bestGrid : this.mapper.grid;
  }

  inspectCell(x: number, y: number): CellInspection {
    const { grid } = this;
    const { tauOcc } = this.mapper.params;
    const logOdds = grid.get(Math.floor(x / grid.res), Math.floor(y / grid.res));
    const state = logOdds > tauOcc ? 'occupied' : logOdds < -PLANNING_PARAMS.unknownMaxAbsL ? 'free' : 'unknown';
    return { state, logOdds, probability: 1 / (1 + Math.exp(-logOdds)) };
  }

  /**
   * "Better localization & return home" (doc 21). Turning it on takes effect the next time the map starts
   * at home (connect, Re-anchor, Reset map, a loaded room), because the corrector's frame starts there;
   * turning it off goes back to raw odometry at once. The SLAM mapper keeps its own odometry.
   */
  setCorrection(on: boolean): void {
    this.correctionWanted = on;
    if (!on) this.correction = undefined;
  }

  get localizationState(): CorrectorState | null {
    return this.correction?.corrector.state ?? null;
  }

  /** Corrector lines to record since the last call. */
  takeLocalizationEvents(): LocalizationLogEvent[] {
    return this.localizationEvents.splice(0);
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  get spread(): MapSpread | null {
    return this.mapper instanceof ParticleFilter ? this.mapper.output.spread : null;
  }

  get confidence(): number | null {
    return this.mapper instanceof ParticleFilter ? this.mapper.output.confidence : null;
  }

  get lost(): boolean {
    return this.slamLost;
  }

  get lastLocalizationEvent(): LocalizationEvent | null {
    return this.localizationEvent;
  }

  get lastNewObstacleAtMs(): number | null {
    return this.newObstacleAtMs;
  }

  get slamParticleCount(): number | undefined {
    return this.mapper instanceof ParticleFilter ? this.mapper.params.N : undefined;
  }

  setCommandedSpeed(speedUnits: number, nowMs = -Infinity): void {
    this.commandedSpeedMps = Math.min(255, Math.max(0, speedUnits)) * MPS_PER_SPEED_UNIT;
    this.commandedSpeedAtMs = speedUnits > 0 ? nowMs : -Infinity;
  }

  getCommandedSpeedMps(nowMs: number): number {
    return nowMs - this.commandedSpeedAtMs <= COMMAND_SPEED_TTL_MS ? this.commandedSpeedMps : 0;
  }

  copyPath(): readonly (readonly [number, number])[] {
    return this.cachedPath;
  }

  copyCollisions(): readonly MapCollision[] {
    return this.cachedCollisions;
  }

  copyParticles(): Float32Array | null {
    if (!(this.mapper instanceof ParticleFilter)) return null;
    const output = this.mapper.output;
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
    if (this.paused) return { pose: this.pose, spread: this.spread?.posM ?? 0, events: [], logBrain: false };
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
    const mapper = this.mapper;
    let events: readonly SlamEvent[];
    if (mapper instanceof ParticleFilter) {
      events = mapper.step({ nowMs, odometry, commandedSpeedMps: this.getCommandedSpeedMps(nowMs) }).events;
    } else {
      const previous = this.lastBaselineOdometry ?? odometry;
      if (this.correction && odometry) {
        const input = this.correction.next(nowMs, odometry);
        if (input.kind === 'set') {
          mapper.setPose(input.pose, nowMs);
          events = [];
        } else events = mapper.step({ nowMs, odometry: input.odometry });
        this.noteCorrection(input.kind === 'set', input.reanchorM);
      } else {
        events = mapper.step({ nowMs, odometry: odometry && previous ? {
          dx: odometry.x - previous.x, dy: odometry.y - previous.y,
          dTheta: wrapRad(odometry.theta - previous.theta),
        } : undefined });
      }
      if (odometry) this.lastBaselineOdometry = odometry;
    }
    const pose = this.pose;
    const [lastX, lastY] = this.path[this.path.length - 1] ?? HOME_POINT;
    if (Math.hypot(pose.x - lastX, pose.y - lastY) >= PATH_SPACING_M) this.appendPath([pose.x, pose.y]);

    const localizationChanged = this.trackLocalization(events);
    const logBrain = localizationChanged || nowMs - this.lastBrainLogAtMs >= BRAIN_LOG_INTERVAL_MS;
    if (logBrain) this.lastBrainLogAtMs = nowMs;
    return { pose, spread: this.spread?.posM ?? 0, events, logBrain };
  }

  onCollision(nowMs: number, options: MapCollisionOptions = {}): readonly SlamEvent[] {
    if (this.paused) return [];
    const { relImpactRad, ...collision } = options;
    // Only real impacts away from gestures carry a direction worth fitting (doc 21 §3).
    if (relImpactRad !== undefined && !options.softCollision && !options.duringAnimation) this.correction?.contact(relImpactRad);
    const input = { nowMs, collisions: [{ duringAnimation: false, fromWallFollow: false, ...collision }] };
    const mapper = this.mapper;
    const events = mapper instanceof ParticleFilter
      ? mapper.step({ ...input, commandedSpeedMps: this.getCommandedSpeedMps(nowMs) }).events
      : mapper.step(input);
    let addedCollision = false;
    for (const event of events) {
      if (event.kind !== 'NewObstacle' && event.kind !== 'KnownObstacleHit') continue;
      if (event.kind === 'NewObstacle') this.newObstacleAtMs = event.t;
      this.collisions.push({ x: event.x, y: event.y, known: event.kind === 'KnownObstacleHit', t: event.t });
      if (this.collisions.length > MAX_COLLISIONS) this.collisions.shift();
      addedCollision = true;
    }
    if (addedCollision) this.cachedCollisions = this.collisions.slice();
    this.trackLocalization(events);
    return events;
  }

  /**
   * Applies a bounded loop-closure translation (ADR-037) through the localization path that owns the
   * pose: the wall-line corrector's output and the baseline mapper. Without the corrector (raw
   * odometry or the particle filter) nothing moves and false is returned.
   */
  applyPoseCorrection(dx: number, dy: number, nowMs: number): boolean {
    const mapper = this.mapper;
    if (this.paused || !this.correction || mapper instanceof ParticleFilter) return false;
    mapper.setPose(this.correction.shift(dx, dy), nowMs);
    return true;
  }

  reanchor(nowMs: number): readonly SlamEvent[] {
    // The next locator sample after a lift starts a new odometry baseline.
    if (this.paused) this.lastBaselineOdometry = undefined;
    this.paused = false;
    const mapper = this.mapper;
    const events = mapper instanceof ParticleFilter ? mapper.reanchor(nowMs).events : [mapper.reanchor(nowMs)];
    // After a lift the next locator sample is a new baseline for the corrector too.
    this.restartCorrection(this.lastBaselineOdometry === undefined);
    this.appendPath(HOME_POINT);
    this.trackLocalization(events);
    return events;
  }

  /** Starts over at home, on an empty map or on a saved room's (doc 07 §10). */
  reset(seed: number, initialGrid?: ChunkedGrid): void {
    this.paused = false;
    this.mapper = this.kind === 'slam'
      ? new ParticleFilter(seed, undefined, initialGrid)
      : new BaselineMapper(undefined, initialGrid);
    this.initialYawDeg = undefined;
    this.lastYawDeg = 0;
    this.lastBaselineOdometry = undefined;
    this.slamLost = false;
    this.localizationEvent = null;
    this.lastBrainLogAtMs = -Infinity;
    this.newObstacleAtMs = null;
    this.path.length = 0;
    this.path.push(HOME_POINT);
    this.cachedPath = [HOME_POINT];
    this.collisions.length = 0;
    this.cachedCollisions = [];
    this.particleCloud = undefined;
    this.restartCorrection(true);
    this.lastSentSourceId = null;
    this.lastSentRevisions.clear();
    this.pendingFullRefresh = true;
    this.seq++;
  }

  /**
   * Keeps the map across a reconnect (ADR-024). Startup resets the robot's heading and locator, so
   * odometry starts over and the map waits, paused, for a re-anchor at home. The next delta carries
   * every chunk, for a UI that dropped its copy.
   */
  resumeAfterReconnect(): void {
    this.paused = true;
    this.initialYawDeg = undefined;
    this.lastYawDeg = 0;
    this.lastBaselineOdometry = undefined;
    this.correction?.restartOdometry();
    this.setCommandedSpeed(0);
    this.pendingFullRefresh = true;
  }

  flushDelta(): LiveMapDelta | null {
    const cache: MapExportCache = { sourceParticleId: this.lastSentSourceId, revisions: this.lastSentRevisions };
    const snapshot = this.exportMapSnapshot(cache, this.pendingFullRefresh);
    if (!snapshot.fullRefresh && snapshot.chunks.length === 0) return null;
    if (snapshot.fullRefresh) this.lastSentRevisions.clear();
    this.lastSentSourceId = snapshot.sourceParticleId;
    for (const { key, revision } of snapshot.chunks) this.lastSentRevisions.set(key, revision);
    this.pendingFullRefresh = false;
    return { seq: ++this.seq, ...snapshot };
  }

  fullSnapshot(): LiveMapDelta {
    return { seq: this.seq, ...this.exportMapSnapshot(undefined, true) };
  }

  private exportMapSnapshot(cache: MapExportCache | undefined, fullRefresh: boolean): MapSnapshot {
    const mapper = this.mapper;
    return mapper instanceof ParticleFilter
      ? mapper.exportMapSnapshot(cache, fullRefresh)
      : mapper.grid.exportSnapshot(cache?.revisions, fullRefresh);
  }

  /** The map starts at home: a new corrector when wanted (kept odometry continuity unless the map restarts). */
  private restartCorrection(newOdometry: boolean): void {
    this.correctionActive = false;
    if (!this.correctionWanted || this.kind !== 'baseline') {
      this.correction = undefined;
      return;
    }
    if (!this.correction || newOdometry) this.correction = new CorrectedOdometry();
    else this.correction.reanchor();
  }

  private noteCorrection(jumped: boolean, reanchorM: number | null): void {
    const state = this.correction?.corrector.state;
    if (!state) return;
    const line = { bias: state.bias, inlierFraction: state.inlierFraction, sigmaDeg: state.sigmaDeg, contacts: state.contacts };
    if (state.active !== this.correctionActive) {
      this.correctionActive = state.active;
      this.localizationEvents.push({ event: state.active ? 'engaged' : 'fallback', ...line });
    } else if (jumped) this.localizationEvents.push({ event: 'bias', ...line });
    if (reanchorM !== null) this.localizationEvents.push({ event: 'wallReanchor', ...line, correctionM: reanchorM });
    // A UI that never drains the queue must not grow it without bound.
    if (this.localizationEvents.length > MAX_COLLISIONS) this.localizationEvents.splice(0, this.localizationEvents.length - MAX_COLLISIONS);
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
