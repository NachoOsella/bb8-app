import {
  AutonomyController, BATTERY_LOW, PatrolBehavior, PATROL_MAX_DURATION_MS,
  type AutonomyMode, type BehaviorCommand, type Phase10Status,
} from '../brain/behaviors';
import { relativeImpactRad, type CorrectorState } from '../brain/localization';
import { MAP_PARAMS, type Pose } from '../brain/map/params';
import { hasOccupiedWithin } from '../brain/map/raster';
import { decodeRoomMap, encodeRoomMap } from '../brain/map/roomMap';
import {
  Bb8Controller, systemScheduler, type CollisionEvent, type ConnectionState, type ControllerError, type PowerState,
  type Rgb, type Scheduler, type SensorSample, type TimerHandle,
} from '../controller';
import { AutonomyCueGate, type ExpressionEvent, type GestureName, type Mood, type RecipeName, type Rgb3 } from '../expression';
import { DEFAULT_COLLISION, DEFAULT_STREAMING, NAME_PREFIX, POWER_CRITICAL } from '../protocol';
import type { SessionEvent, SessionStats, SessionStopReason, SessionSummary } from '../recorder/schema';
import { norm360, wrapDeg } from '../shared/angles';
import type { BleTransport, DeviceInfo } from '../transport/BleTransport';
import { mmPerSecToMPerSec } from './adapters';
import { BrainLoop, type BrainLoopEndReason } from './brainLoop';
import { Reconnector } from './reconnect';
import { LiveMap, type CellInspection, type LiveMapDelta, type LiveMapperKind, type LocalizationEvent, type MapCollision, type MapSpread } from './liveMap';
import { DEFAULT_EXPRESSION, Personality, type AudioOutput, type ExpressionSettings } from './personality';
import type { RoomStorage, RoomSummary } from './roomStorage';
import type { ExplorePolicy, ModelSource } from './ml';
import type { BundledModel } from './mlModels.generated';
import { phase10Models, spatialPreviewModels, type SpatialPreviewBundles } from './phase10Models';
import { INITIAL_ML, PredictedCostMap, RuntimeMl, type MlState } from './runtimeMl';
import { INITIAL_ASSIST, RuntimeAssist, type AssistState } from './runtimeAssist';
import { RuntimeRecording, type RecordingSnapshot } from './runtimeRecording';
import type { SessionStorage } from './sessionStorage';
import { Telemetry, type DiagnosticsSnapshot } from './telemetry';

const SCAN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_SPEED = 50; // Slow, doc 06
const TELEMETRY_INTERVAL_MS = 250;
const JOYSTICK_LOG_INTERVAL_MS = 100;
const TAIL_LIGHT = 255;
const ROOM_NAME_MAX = 40;
const AT_HOME_M = 0.05;
const MOOD_PUBLISH_MS = 1000;
// A collision's magnitude at which `ouch` is at its lowest (doc 10: lower for stronger hits).
const HARD_HIT = 400;

export type RuntimeOptions = {
  mapper?: LiveMapperKind;
  sessionStorage?: SessionStorage;
  roomStorage?: RoomStorage;
  /** Where sounds play (ADR-027); omitted or null plays none. */
  audio?: AudioOutput;
  appVersion?: string;
  phone?: { model: string | null; android: string | null };
  scheduler?: Scheduler;
  /** Phase 9 models; the bundled artifacts when omitted. */
  models?: ModelSource;
  /** Native development build only, injected at the composition root. */
  spatialPreview?: SpatialPreviewBundles;
  /** The assisted-driving dynamics model (doc 20); the bundled artifact when omitted, none with null. */
  assistModel?: BundledModel | null;
};
const BLUETOOTH_OFF: ControllerError = { kind: 'transport', cause: { kind: 'bluetooth-off' } };

type MapPoint = readonly [number, number];
type NavigationOverlay = {
  plannedRoute: readonly MapPoint[];
  frontiers: readonly MapPoint[];
  goToTarget: MapPoint | null;
};

const NO_ROUTE: Readonly<NavigationOverlay> = { plannedRoute: [], frontiers: [], goToTarget: null };
const NOT_LIFTED = { lifted: false, autonomyNotice: null } as const;
/**
 * Every `autonomyNotice` text the runtime sets: why BB-8 stopped driving itself or must be put home,
 * or how it arrived. The UI tells them apart by these values (`ui/notices.ts`), so change both together.
 */
export const AUTONOMY_NOTICE = {
  lifted: 'BB-8 lifted \u2014 place at home',
  reconnected: 'Reconnected \u2014 place at home',
  sensorTimeout: 'Stopped: BB-8 stopped sending sensor data',
  brainTimeout: 'Stopped: the phone fell behind',
  brainError: 'Stopped: autonomy hit an error',
  goToFailed: 'Could not reach target',
  returnHomeFailed: 'Could not return home',
  relocalizeFailed: 'Could not relocalize',
  failed: 'Autonomy stopped',
  /** Critical battery ended Patrol or autonomy. */
  criticalBattery: 'Battery critical: BB-8 stopped driving itself',
  patrolTimeLimit: 'Patrol ended after its time limit',
  arrivedWithEvidence: 'Arrived home (evidence-supported)',
  arrivedEstimated: 'Arrived home (estimated \u2014 verify spot)',
} as const;

/** Why the brain loop ended autonomy (ADR-031). */
const BRAIN_STOP_TEXT: Record<BrainLoopEndReason, string> = {
  'sensor-timeout': AUTONOMY_NOTICE.sensorTimeout,
  'brain-timeout': AUTONOMY_NOTICE.brainTimeout,
  'brain-error': AUTONOMY_NOTICE.brainError,
};

type AutonomyIntent = { kind: 'startExplore' } | { kind: 'goTo'; x: number; y: number; safeRoute: boolean }
  | { kind: 'tour' } | { kind: 'returnHome' };
type Patrol = { behavior: PatrolBehavior; collision: boolean };
type Navigation = {
  poseCorrectionAck?: number;
  controller: AutonomyController;
  intent: AutonomyIntent['kind'];
  /** An Explore whose next step comes from the RL policy (doc 18 §4). */
  rl: boolean;
  /** Experimental Phase 10 autonomy (doc 23). */
  phase10: boolean;
  costMap: PredictedCostMap;
  impactDirRad?: number;
  lastObstacleAtMs: number | null;
  lastMotion?: { speed: number; heading?: number };
};

type LiveMapState = {
  pose: Readonly<Pose> | null;
  mapDelta: LiveMapDelta | null;
  mapPath: readonly (readonly [number, number])[];
  mapCollisions: readonly MapCollision[];
  lastReanchorAtMs: number | null;
  mapConfidence: number | null;
  mapSpread: MapSpread | null;
  mapParticles: Float32Array | null;
  slamLost: boolean;
  lastLocalizationEvent: LocalizationEvent | null;
  /** Doc 21 corrector state (Diagnostics); null when off or with the SLAM mapper. */
  localization: CorrectorState | null;
  /** Phase 10 autonomy HUD snapshot (doc 23); null when Phase 10 is off or idle before running. */
  phase10: Phase10Status | null;
  lifted: boolean;
  autonomyNotice: Readonly<{ text: string; atMs: number }> | null;
  /** 13B: the last autonomy cue BB-8 showed, as a short HUD line (doc 09). */
  autonomyCue: Readonly<{ text: string; atMs: number }> | null;
} & NavigationOverlay;

const NO_MAP: Readonly<LiveMapState> = {
  pose: null, mapDelta: null, mapPath: [], mapCollisions: [], lastReanchorAtMs: null,
  mapConfidence: null, mapSpread: null, mapParticles: null, slamLost: false, lastLocalizationEvent: null,
  localization: null, phase10: null, autonomyCue: null, ...NO_ROUTE, ...NOT_LIFTED,
};

export type RuntimeMode = 'manual' | 'patrol' | Exclude<AutonomyMode, 'idle'>;

/**
 * What pushing the joystick straight up means: BB-8's own front, or one fixed way across the room (ADR-023).
 * That way is wherever BB-8 faced on connecting until aiming makes it away from the driver.
 */
export type Steering = 'robot' | 'room';

export type RuntimeSnapshot = Readonly<{
  bluetoothReady: boolean;
  scanning: boolean;
  devices: readonly DeviceInfo[];
  connection: ConnectionState;
  /** Retrying the last robot after an unexpected drop (ADR-024). */
  reconnecting: boolean;
  connectedDevice: DeviceInfo | null;
  battery: PowerState | null;
  ledColor: Rgb | null;
  maxSpeed: number;
  steering: Steering;
  /** Where BB-8's front points, in degrees clockwise: the heading its stabilizer was last told to hold. */
  headingDeg: number;
  /** The heading the top of the joystick stands for. Holds still while a finger drives. */
  frameDeg: number;
  /** Aiming, on this connection, showed which way is away from the driver. */
  aligned: boolean;
  tailLight: boolean;
  /** "Better localization & return home" (doc 21): off by default, not persisted. */
  betterLocalization: boolean;
  /** Experimental Phase 10 autonomy (doc 23): off by default, not persisted. */
  phase10Autonomy: boolean;
  spatialPreviewAvailable: boolean;
  /** In 'room' steering, after aiming: up follows the way the phone points as the driver turns (ADR-025). */
  followPhone: boolean;
  aiming: boolean;
  aimHeadingDeg: number;
  lastError: ControllerError | null;
  mode: RuntimeMode;
  sessions: readonly SessionSummary[];
  sessionError: string | null;
  /** Saved room maps (doc 07 §10), newest first. */
  rooms: readonly RoomSummary[];
  /** The saved room the live map was loaded from or last saved as; null for a map not saved yet. */
  room: Readonly<{ id: string; name: string }> | null;
  roomBusy: boolean;
  roomError: string | null;
  /** Sounds, light flashes and gestures (doc 10, ADR-027). */
  expression: ExpressionSettings;
  mood: Readonly<Mood>;
  /** The gesture playing now, as `nod` or `nod:still`. */
  gesture: string | null;
  audioAvailable: boolean;
  latestSample: SensorSample | null;
  lastCollision: CollisionEvent | null;
  collisionCount: number;
  liveStats: SessionStats | null;
  diagnostics: DiagnosticsSnapshot;
} & RecordingSnapshot & LiveMapState & MlState & AssistState>;

export class Runtime {
  private readonly controller: Bb8Controller;
  private readonly telemetry = new Telemetry();
  private readonly liveMap: LiveMap;
  private readonly recording: RuntimeRecording;
  private readonly scheduler: Scheduler;
  private telemetryTimer?: TimerHandle;
  private patrol?: Patrol;
  private autonomy?: Navigation;
  private readonly brainLoop: BrainLoop;
  private seed = 0;
  private sessionListRequest = 0;
  private readonly listeners = new Set<() => void>();
  private readonly removeTransportListener: () => void;
  private readonly lifetimeCleanup?: () => void;
  private scanRequest?: symbol;
  private stoppingScan?: Promise<void>;
  private connectRequest?: symbol;
  private readonly reconnector: Reconnector;
  /** The robot whose map outlived an unexpected drop; reconnecting to it keeps the map (ADR-024). */
  private keptMapDeviceId?: string;
  private disposed = false;
  private ledRequest = 0;
  private ledApplied = 0;
  private aimBusy = false;
  private savedAimLed: Rgb | null = null;
  private driveFrame: number | null = null;
  private joystickLoggedAtMs = -Infinity;
  private roomFrame = 0;
  /** The phone's heading, clockwise from north, and what it was when BB-8 was aimed (ADR-025). */
  private phoneHeadingDeg: number | null = null;
  private phoneHeadingAtAim: number | null = null;
  private readonly personality: Personality;
  private moodPublishedAtMs = -Infinity;
  private batteryLowSaid = false;
  private readonly ml: RuntimeMl;
  private readonly assist: RuntimeAssist;
  private lastPhase10Status: Phase10Status | null = null;
  private readonly cueGate = new AutonomyCueGate();
  private snapshot: RuntimeSnapshot = {
    bluetoothReady: false,
    scanning: false,
    devices: [],
    connection: { kind: 'idle' },
    reconnecting: false,
    connectedDevice: null,
    battery: null,
    ledColor: null,
    maxSpeed: DEFAULT_MAX_SPEED,
    steering: 'room',
    headingDeg: 0,
    frameDeg: 0,
    aligned: false,
    tailLight: true,
    betterLocalization: false,
    phase10Autonomy: false,
    spatialPreviewAvailable: false,
    followPhone: false,
    aiming: false,
    aimHeadingDeg: 0,
    lastError: null,
    mode: 'manual',
    recording: false,
    recordingName: null,
    recordingStartedAtMs: null,
    recordingEvents: 0,
    sessions: [],
    sessionError: null,
    rooms: [],
    room: null,
    roomBusy: false,
    roomError: null,
    expression: DEFAULT_EXPRESSION,
    mood: { valence: 0, arousal: 0.2, confusion: 0 },
    gesture: null,
    audioAvailable: false,
    latestSample: null,
    lastCollision: null,
    collisionCount: 0,
    liveStats: null,
    diagnostics: this.telemetry.diagnostics(),
    ...NO_MAP,
    ...INITIAL_ML,
    ...INITIAL_ASSIST,
  };

  constructor(
    private readonly transport: BleTransport,
    bindBackground?: (onBackground: () => void) => () => void,
    private readonly options: RuntimeOptions = {},
  ) {
    this.liveMap = new LiveMap(options.mapper ?? 'baseline');
    if (options.spatialPreview && (options.mapper ?? 'baseline') === 'baseline') {
      this.snapshot = { ...this.snapshot, spatialPreviewAvailable: true, phase10Autonomy: true, betterLocalization: true };
      this.liveMap.setCorrection(true);
    }
    this.recording = new RuntimeRecording(options.sessionStorage, cause => {
      this.reportSessionError(cause);
      void this.finishRecording('error');
    });
    this.scheduler = options.scheduler ?? systemScheduler;
    this.ml = new RuntimeMl({
      now: () => this.scheduler.now(),
      log: event => this.log(event),
      publish: state => this.update(state),
      rlLost: reason => this.fallBackToClassicExplore(reason),
    }, options.models);
    this.assist = new RuntimeAssist({
      log: event => this.log(event),
      publish: state => this.update(state),
      clock: () => performance.now(),
    }, options.assistModel);
    this.reconnector = new Reconnector(this.scheduler, deviceId => void this.tryConnect(deviceId),
      reconnecting => this.update({ reconnecting }));
    this.controller = new Bb8Controller(transport, this.scheduler);
    this.personality = this.createPersonality(options.audio ?? null);
    this.snapshot = { ...this.snapshot, audioAvailable: this.personality.audioAvailable };
    this.brainLoop = new BrainLoop(this.scheduler, this.stepBrain, {
      onStop: (reason, cause) => {
        const nowMs = this.scheduler.now();
        if (reason === 'brain-error') {
          this.log({ k: 'diag', what: reason, detail: cause instanceof Error ? cause.message : String(cause) }, nowMs);
        } else this.log({ k: 'diag', what: reason, detail: null }, nowMs);
        if (!this.cancelBrain(reason)) return;
        void this.sendStop('brain');
        // Never silent (ADR-031): the Map says why BB-8 stopped.
        this.update({ autonomyNotice: { text: BRAIN_STOP_TEXT[reason], atMs: nowMs } });
      },
      onLate: (kind, lateMs) => {
        this.log({ k: 'diag', what: 'brain-late', detail: { kind, lateMs } });
        const nav = this.autonomy;
        if (nav) nav.lastMotion = undefined; // the next command goes out again, even when it is the same
        // A dropped step would leave BB-8 on an old command: stop until the next step drives again.
        if (kind === 'slow-step' && (nav || this.patrol)) void this.sendStop('brain');
      },
    });
    this.controller.onStateChange(connection => {
      if (connection.kind === 'ready') {
        const id = connection.deviceId;
        const nowMs = this.scheduler.now();
        this.assist.onConnected();
        this.reconnector.cancel();
        // A kept map is shown again, but the pose is unknown until BB-8 is back at home.
        const keptMap = this.keptMapDeviceId === id;
        this.keptMapDeviceId = undefined;
        if (keptMap) {
          this.liveMap.resumeAfterReconnect();
          this.log({ k: 'diag', what: 'map-kept', detail: { deviceId: id } }, nowMs);
        } else {
          this.seed = Date.now() >>> 0;
          this.liveMap.reset(this.seed);
          this.update({ room: null });
        }
        const battery = this.controller.powerState ?? null;
        this.ml.resetSession();
        this.telemetry.startSession(nowMs, battery);
        this.update({
          connection,
          ...this.liveMapState(),
          ...(keptMap
            ? { lifted: true, autonomyNotice: { text: AUTONOMY_NOTICE.reconnected, atMs: nowMs } }
            : { lastReanchorAtMs: null }),
          connectedDevice: this.snapshot.devices.find(device => device.id === id)
            ?? { id, name: null, rssi: null },
          battery,
          liveStats: this.telemetry.liveStats(nowMs),
        });
        this.publishHeading();
        this.applyTailLight();
        this.batteryLowSaid = false;
        if (!keptMap) this.personality.react({ kind: 'connected' });
      } else {
        this.driveFrame = null;
        this.roomFrame = 0;
        this.phoneHeadingAtAim = null;
        this.aimBusy = false;
        this.savedAimLed = null;
        this.lastPhase10Status = null;
        this.cancelBrain('disconnect');
        this.ml.clear();
        this.personality.reset();
        this.telemetry.clearSensors();
        const previous = this.snapshot.connection;
        const unexpected = connection.kind === 'disconnected' &&
          (connection.reason === 'remote' || connection.reason === 'timeout' || connection.reason === 'error');
        if (previous.kind === 'ready') {
          this.liveMap.setCommandedSpeed(0);
          if (unexpected) this.keptMapDeviceId = previous.deviceId;
          else this.forgetMap();
        }
        if (connection.kind === 'disconnected') {
          // A drop from ready starts the retries; a failed retry schedules the next one.
          const deviceId = previous.kind === 'ready' ? previous.deviceId : this.keptMapDeviceId;
          if (unexpected && deviceId && (previous.kind === 'ready' || this.reconnector.active)) {
            this.reconnector.schedule(deviceId);
          } else if (!unexpected) {
            this.reconnector.cancel();
          }
        }
        this.update({
          connection, connectedDevice: null, battery: null, ledColor: null, aiming: false, aimHeadingDeg: 0,
          aligned: false, steering: 'room',
          latestSample: null, lastCollision: null, collisionCount: 0, liveStats: null,
          ...NO_MAP,
        });
        if (this.recording.busy) void this.finishRecording('disconnect');
      }
    });
    this.controller.onDiagnostic(event => {
      const { kind, receivedAtMs, ...detail } = event;
      this.log({ k: 'diag', what: kind, detail }, receivedAtMs);
      this.telemetry.errorCount++;
      this.scheduleTelemetry();
      if (event.kind === 'command-error') {
        if (this.cancelBrain('error')) void this.sendStop('brain');
        this.report(event.error, false);
      }
    });
    this.controller.onPacketTrace(trace => {
      this.telemetry.addPacket(trace);
      if (this.recording.name) this.log({ k: trace.dir, hex: trace.hex, rttMs: trace.rttMs }, trace.atMs);
      this.scheduleTelemetry();
    });
    this.controller.onSample(({ sample, receivedAtMs }) => {
      this.brainLoop.onSample(receivedAtMs);
      this.telemetry.recordSample(sample, receivedAtMs);
      this.log({
        k: 'sample', x: sample.locatorX ?? null, y: sample.locatorY ?? null, vx: sample.vx ?? null, vy: sample.vy ?? null,
        yaw: sample.yaw ?? null, ax: sample.ax ?? null, ay: sample.ay ?? null, az: sample.az ?? null,
      }, receivedAtMs);
      if (this.snapshot.connection.kind === 'ready') {
        const { events, logBrain } = this.liveMap.onSample(sample, receivedAtMs);
        for (const line of this.liveMap.takeLocalizationEvents()) this.log({ k: 'loc', ...line }, receivedAtMs);
        if (logBrain) this.logBrain(events, receivedAtMs);
        // Predictions never run under a driving finger or while aiming, so they cannot stall either.
        if (!this.snapshot.lifted && this.driveFrame === null && !this.aimBusy && !this.snapshot.aiming) {
          this.ml.tick(this.liveMap.grid, this.liveMap.pose, receivedAtMs, this.liveMap.lastNewObstacleAtMs);
        }
        this.personality.tick(receivedAtMs, this.liveMap.spread?.posM ?? 0);
        if (receivedAtMs - this.moodPublishedAtMs >= MOOD_PUBLISH_MS) {
          this.moodPublishedAtMs = receivedAtMs;
          this.update({ mood: this.personality.mood });
        }
      }
      this.scheduleTelemetry();
    });
    this.controller.onCollision(event => {
      const { axes, receivedAtMs, ...data } = event;
      this.telemetry.recordCollision(event);
      if (this.patrol) this.patrol.collision = true;
      this.log({ k: 'collision', axis: axes, ...data }, receivedAtMs);
      if (this.snapshot.connection.kind === 'ready') {
        const autonomy = this.autonomy;
        const side = autonomy?.controller.wallFollowSide;
        const duringAnimation = this.personality.animating;
        const events = this.liveMap.onCollision(receivedAtMs, {
          fromWallFollow: side !== undefined, side, duringAnimation, relImpactRad: relativeImpactRad(data.ax, data.ay),
        });
        if (!duringAnimation) {
          this.personality.react({ kind: 'collision', strength: Math.min(1, Math.max(0.2, Math.max(data.magX, data.magY) / HARD_HIT)) });
        }
        if (autonomy) {
          const pose = this.liveMap.pose;
          const hit = events.find(event => 'x' in event);
          // Use the mapper's odometry-based direction; collision acceleration signs are not verified.
          autonomy.impactDirRad = hit ? Math.atan2(hit.y - pose.y, hit.x - pose.x) : pose.theta;
        }
        this.logBrain(events, receivedAtMs);
      }
      this.scheduleTelemetry();
    });
    this.controller.onPower(({ state, voltage, receivedAtMs }) => {
      this.telemetry.recordPower(state, voltage, receivedAtMs);
      this.log({ k: 'power', state, voltage }, receivedAtMs);
      if (state === POWER_CRITICAL) {
        const driving = this.patrol !== undefined || this.autonomy !== undefined;
        if (this.cancelBrain('critical-battery')) void this.sendStop('brain');
        // Never silent (ADR-031); a gesture cut short needs no notice.
        if (driving) this.update({ autonomyNotice: { text: AUTONOMY_NOTICE.criticalBattery, atMs: this.scheduler.now() } });
      }
      if ((state === BATTERY_LOW || state === POWER_CRITICAL) && !this.batteryLowSaid) {
        this.batteryLowSaid = true;
        this.personality.react({ kind: 'lowBattery' });
      }
      this.update({ battery: this.controller.powerState ?? null });
    });
    this.removeTransportListener = transport.onStateChange(state => {
      if (state.kind === 'idle' && this.snapshot.scanning) {
        this.scanRequest = undefined;
        this.update({ scanning: false });
      } else if (state.kind === 'disconnected' && state.reason === 'bluetooth-off') {
        this.scanRequest = undefined;
        this.reconnector.cancel();
        this.update({
          bluetoothReady: false, scanning: false,
          lastError: BLUETOOTH_OFF,
        });
      }
    });
    this.lifetimeCleanup = bindBackground?.(() => {
      void this.stopScan();
      void this.disconnect();
    });
  }

  readonly getSnapshot = (): RuntimeSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  reanchorHome(): void {
    if (this.disposed || this.snapshot.connection.kind !== 'ready') return;
    const nowMs = this.scheduler.now();
    this.log({ k: 'intent', kind: 'reanchor', source: 'button' }, nowMs);
    if (this.cancelAutonomy('reanchor')) void this.sendStop('brain');
    this.reanchor('button', nowMs);
  }

  private reanchor(source: 'button' | 'returnHome', nowMs: number): void {
    const events = this.liveMap.reanchor(nowMs);
    this.ml.clear();
    if (source === 'button') this.lastPhase10Status = null;
    this.log({ k: 'reanchor', source }, nowMs);
    this.logBrain(events, nowMs);
    this.update({ ...this.liveMapState(), ...NOT_LIFTED, lastReanchorAtMs: nowMs });
  }

  resetMap(): void {
    if (this.disposed || this.snapshot.connection.kind !== 'ready') return;
    if (this.cancelAutonomy('resetMap')) void this.sendStop('brain');
    this.seed = (this.seed + 1) >>> 0;
    this.log({ k: 'intent', kind: 'resetMap', seed: this.seed });
    this.liveMap.reset(this.seed);
    this.liveMap.setPaused(this.snapshot.lifted);
    this.ml.clear();
    this.lastPhase10Status = null;
    // A cleared map is a new, unsaved one; the saved room stays on disk.
    this.update({ ...this.liveMapState(), lastReanchorAtMs: null, room: null });
  }

  async refreshRooms(): Promise<void> {
    const storage = this.options.roomStorage;
    if (!storage || this.disposed) return;
    try {
      this.update({ rooms: await storage.listRooms() });
    } catch (cause) {
      this.reportRoomError(cause);
    }
  }

  /**
   * Saves the live map. With a name, as a new room; without one, over the room it came from (doc 07 §10).
   * The map frame is anchored at home, so saving works from anywhere.
   */
  async saveRoom(name?: string): Promise<void> {
    const storage = this.options.roomStorage;
    if (!storage || this.disposed || this.snapshot.roomBusy || this.snapshot.connection.kind !== 'ready') return;
    const current = name === undefined ? this.snapshot.room : null;
    const label = (name ?? current?.name ?? '').trim().slice(0, ROOM_NAME_MAX) ||
      `Room ${this.snapshot.rooms.length + 1}`;
    const wallMs = Date.now();
    const roomId = current?.id ?? this.newRoomId(wallMs);
    const createdAtMs = this.snapshot.rooms.find(room => room.id === roomId)?.createdAtMs ?? wallMs;
    this.log({ k: 'intent', kind: 'saveRoom', roomId, name: label });
    this.update({ roomBusy: true, roomError: null });
    try {
      await storage.saveRoom(encodeRoomMap(this.liveMap.grid, { roomId, name: label, createdAtMs, savedAtMs: wallMs }));
      if (!this.disposed) this.update({ room: { id: roomId, name: label } });
      await this.refreshRooms();
    } catch (cause) {
      this.reportRoomError(cause);
    } finally {
      if (!this.disposed) this.update({ roomBusy: false });
    }
  }

  /**
   * Replaces the live map with a saved room's and makes BB-8's spot home: the caller has put it at home,
   * facing the way it faced there (doc 07 §10: always start from home).
   */
  async loadRoom(roomId: string): Promise<void> {
    const storage = this.options.roomStorage;
    const connection = this.controller.state;
    if (!storage || this.disposed || this.snapshot.roomBusy || this.aimBusy || this.snapshot.aiming ||
        connection.kind !== 'ready') return;
    this.log({ k: 'intent', kind: 'loadRoom', roomId });
    if (this.cancelBrain('loadRoom')) void this.sendStop('brain');
    this.update({ roomBusy: true, roomError: null });
    try {
      const map = await storage.loadRoom(roomId);
      const grid = decodeRoomMap(map, { nowMs: Date.now() });
      if (this.disposed || this.controller.state !== connection) return;
      if (this.cancelBrain('loadRoom')) void this.sendStop('brain');
      const nowMs = this.scheduler.now();
      this.seed = (this.seed + 1) >>> 0;
      this.liveMap.reset(this.seed, grid);
      this.ml.clear();
      this.lastPhase10Status = null;
      this.log({ k: 'diag', what: 'room-loaded', detail: { roomId, name: map.meta.name, savedAtMs: map.meta.savedAtMs } }, nowMs);
      this.log({ k: 'reanchor', source: 'button' }, nowMs);
      this.update({
        ...this.liveMapState(), ...NOT_LIFTED, lastReanchorAtMs: nowMs,
        room: { id: roomId, name: map.meta.name },
      });
    } catch (cause) {
      this.reportRoomError(cause);
    } finally {
      if (!this.disposed) this.update({ roomBusy: false });
    }
  }

  /** Gives a saved room a new name. Its map, home and save time stay as they are. */
  async renameRoom(roomId: string, name: string): Promise<void> {
    const storage = this.options.roomStorage;
    const label = name.trim().slice(0, ROOM_NAME_MAX);
    if (!storage || this.disposed || this.snapshot.roomBusy || !label) return;
    this.log({ k: 'intent', kind: 'renameRoom', roomId, name: label });
    this.update({ roomBusy: true, roomError: null });
    try {
      const map = await storage.loadRoom(roomId);
      await storage.saveRoom({ ...map, meta: { ...map.meta, name: label } });
      if (!this.disposed && this.snapshot.room?.id === roomId) this.update({ room: { id: roomId, name: label } });
      await this.refreshRooms();
    } catch (cause) {
      this.reportRoomError(cause);
    } finally {
      if (!this.disposed) this.update({ roomBusy: false });
    }
  }

  /** Deletes a saved room. The live map stays, unsaved, if it came from it. */
  async deleteRoom(roomId: string): Promise<void> {
    const storage = this.options.roomStorage;
    if (!storage || this.disposed || this.snapshot.roomBusy) return;
    this.log({ k: 'intent', kind: 'deleteRoom', roomId });
    try {
      storage.deleteRoom(roomId);
      if (this.snapshot.room?.id === roomId) this.update({ room: null });
      await this.refreshRooms();
    } catch (cause) {
      this.reportRoomError(cause);
    }
  }

  private newRoomId(wallMs: number): string {
    const taken = new Set(this.snapshot.rooms.map(room => room.id));
    const stem = `room-${wallMs.toString(36)}`;
    let id = stem;
    for (let suffix = 2; taken.has(id); suffix++) id = `${stem}-${suffix}`;
    return id;
  }

  private reportRoomError(cause: unknown): void {
    if (!this.disposed) this.update({ roomError: cause instanceof Error ? cause.message : String(cause) });
  }

  inspectCell(x: number, y: number): CellInspection | null {
    if (this.disposed || this.aimBusy || this.snapshot.aiming || this.snapshot.connection.kind !== 'ready' ||
        !Number.isFinite(x) || !Number.isFinite(y)) return null;
    return this.liveMap.inspectCell(x, y);
  }

  getFullMapSnapshot(): LiveMapDelta | null {
    return !this.disposed && this.snapshot.connection.kind === 'ready' ? this.liveMap.fullSnapshot() : null;
  }

  async startScan(): Promise<void> {
    const connection = this.snapshot.connection.kind;
    if (this.disposed || this.scanRequest || this.connectRequest ||
        (connection !== 'idle' && connection !== 'disconnected')) return;

    this.reconnector.cancel();
    const request = Symbol();
    this.scanRequest = request;
    this.update({ lastError: null });

    await this.stoppingScan;
    if (this.scanRequest !== request) return;
    const ready = await this.transport.ensureReady();
    if (this.scanRequest !== request) return;
    if (!ready.ok) {
      this.scanRequest = undefined;
      this.update({ bluetoothReady: false, lastError: { kind: 'transport', cause: ready.error } });
      return;
    }

    this.update({ bluetoothReady: true, scanning: true, devices: [] });
    if (this.scanRequest !== request) return;
    const result = await this.transport.scan({ namePrefixes: [NAME_PREFIX], timeoutMs: SCAN_TIMEOUT_MS }, device => {
      if (this.scanRequest === request) this.upsertDevice(device);
    });
    if (!result.ok && this.scanRequest === request) {
      this.scanRequest = undefined;
      this.update({ scanning: false, lastError: { kind: 'transport', cause: result.error } });
    }
  }

  async stopScan(): Promise<void> {
    if (this.stoppingScan) return this.stoppingScan;
    if (!this.scanRequest && !this.snapshot.scanning) return;
    this.scanRequest = undefined;
    this.stoppingScan = Promise.resolve().then(() => this.transport.stopScan());
    this.update({ scanning: false });
    try {
      await this.stoppingScan;
    } finally {
      this.stoppingScan = undefined;
    }
  }

  async connect(deviceId: string): Promise<void> {
    // The user chose: no more automatic tries.
    this.reconnector.cancel();
    return this.tryConnect(deviceId);
  }

  private async tryConnect(deviceId: string): Promise<void> {
    const connection = this.snapshot.connection.kind;
    if (this.disposed || this.connectRequest || (connection !== 'idle' && connection !== 'disconnected')) return;

    const request = Symbol();
    this.connectRequest = request;
    this.update({ lastError: null });

    try {
      await this.stopScan();
      if (this.connectRequest !== request) return;
      if (!this.snapshot.bluetoothReady) {
        const ready = await this.transport.ensureReady();
        if (this.connectRequest !== request) return;
        if (!ready.ok) {
          this.report({ kind: 'transport', cause: ready.error });
          return;
        }
        this.update({ bluetoothReady: true });
        if (this.connectRequest !== request) return;
      }

      const result = await this.controller.connect(deviceId);
      if (!result.ok && this.connectRequest === request) this.report(result.error);
    } finally {
      if (this.connectRequest === request) this.connectRequest = undefined;
    }
  }

  async disconnect(): Promise<void> {
    this.connectRequest = undefined;
    this.reconnector.cancel();
    this.forgetMap();
    this.log({ k: 'intent', kind: 'disconnect' });
    if (this.controller.state.kind === 'ready') this.personality.react({ kind: 'disconnecting' });
    this.cancelBrain('disconnect');
    await this.controller.disconnect();
    if (this.recording.busy) await this.finishRecording('disconnect');
  }

  setJoystick(x: number, y: number): void {
    if (this.disposed || this.aimBusy || this.snapshot.aiming) return;
    const nowMs = this.scheduler.now();
    // A finger reports about 120 times a second; the commands it leads to are all logged.
    if (this.driveFrame === null || nowMs - this.joystickLoggedAtMs >= JOYSTICK_LOG_INTERVAL_MS) {
      this.joystickLoggedAtMs = nowMs;
      this.log({ k: 'intent', kind: 'joystick', x, y, frame: this.frameDeg() }, nowMs);
    }
    if (this.cancelBrain('joystick')) void this.sendStop('brain');
    // One frame per touch: re-reading BB-8's heading while it turns to obey would spin it forever.
    this.driveFrame ??= this.frameDeg();
    // Assisted driving (doc 20 §6) may only slow or bend the stick; the controller's caps still apply after it.
    const [ax, ay] = this.assist.adjust(nowMs, x, y, this.driveFrame, this.snapshot.maxSpeed, this.snapshot.pose,
      this.telemetry.latestSample, this.liveMap.grid);
    const command = this.controller.driveJoystick(ax, ay, this.snapshot.maxSpeed, this.driveFrame);
    this.assist.noteSent(nowMs, command);
    if (command) {
      this.liveMap.setCommandedSpeed(command.speed, nowMs);
      if (command.kind === 'roll') {
        this.log({ k: 'cmd', source: 'joystick', kind: 'roll', speed: command.speed, heading: command.heading }, nowMs);
      } else if (command.kind === 'stop') this.log({ k: 'cmd', source: 'joystick', kind: 'stop' }, nowMs);
    }
    this.publishHeading();
  }

  releaseJoystick(): Promise<void> {
    return this.emergencyStop();
  }

  async emergencyStop(): Promise<void> {
    if (this.disposed || this.controller.state.kind !== 'ready') return;
    this.log({ k: 'intent', kind: 'stop' });
    this.driveFrame = null;
    this.assist.reset();
    this.publishHeading();
    this.cancelBrain('stop');
    await this.sendStop('joystick');
  }

  private async sendStop(source: 'joystick' | 'brain'): Promise<void> {
    this.liveMap.setCommandedSpeed(0);
    this.log({ k: 'cmd', kind: 'stop', source });
    const result = await this.controller.stop();
    if (!result.ok && result.error.kind !== 'not-ready') this.report(result.error);
  }

  async beginAim(): Promise<void> {
    const connection = this.controller.state;
    if (this.disposed || connection.kind !== 'ready' || this.aimBusy || this.snapshot.aiming) return;
    this.personality.cancel('aim');
    this.aimBusy = true;
    this.savedAimLed = this.snapshot.ledColor;
    this.log({ k: 'intent', kind: 'beginAim' });
    this.cancelBrain('aim');
    this.liveMap.setCommandedSpeed(0);

    const result = await this.controller.beginAim();
    if (this.disposed || this.controller.state !== connection) return;
    if (!result.ok) {
      // Setup may have switched the main LED off before the back LED command failed.
      await this.controller.endAim(this.savedAimLed, this.tailBrightness());
      if (this.disposed || this.controller.state !== connection) return;
      this.savedAimLed = null;
      this.aimBusy = false;
      this.report(result.error);
      return;
    }
    this.aimBusy = false;
    this.driveFrame = null;
    this.update({ aiming: true, aimHeadingDeg: this.controller.headingDeg });
  }

  setAimHeading(headingDeg: number): void {
    if (this.disposed || this.aimBusy || !this.snapshot.aiming || !Number.isFinite(headingDeg)) return;
    const heading = norm360(Math.round(headingDeg));
    this.log({ k: 'intent', kind: 'aimHeading', heading });
    this.log({ k: 'cmd', kind: 'rotate', heading, source: 'joystick' });
    this.controller.aimHeading(heading);
    this.update({ aimHeadingDeg: heading });
    this.publishHeading();
  }

  confirmAim(): Promise<void> {
    return this.finishAim(true);
  }

  cancelAim(): Promise<void> {
    return this.finishAim(false);
  }

  private async finishAim(confirm: boolean): Promise<void> {
    if (this.disposed || this.aimBusy || !this.snapshot.aiming) return;
    const connection = this.controller.state;
    this.aimBusy = true;
    this.log({ k: 'intent', kind: confirm ? 'confirmAim' : 'cancelAim' });
    const result = await this.controller.endAim(this.savedAimLed, this.tailBrightness());
    if (this.disposed || this.controller.state !== connection) return;
    this.aimBusy = false;
    this.savedAimLed = null;
    if (confirm) {
      this.roomFrame = this.controller.headingDeg;
      this.phoneHeadingAtAim = this.phoneHeadingDeg;
    }
    this.update({
      aiming: false, aimHeadingDeg: 0,
      // Whoever aims wants to drive from where they stand.
      ...(confirm && { aligned: true, steering: 'room' as const }),
    });
    this.publishHeading();
    if (!result.ok) this.report(result.error);
  }

  async setMainLed(rgb: Rgb): Promise<void> {
    if (this.disposed || this.aimBusy || this.snapshot.aiming) return;
    const request = ++this.ledRequest;
    const connection = this.controller.state;
    const color = { ...rgb };
    this.log({ k: 'intent', kind: 'setMainLed', rgb: color });
    const result = await this.controller.setMainLed(color);
    if (this.controller.state !== connection || this.aimBusy || this.snapshot.aiming) return;
    if (!result.ok) {
      this.report(result.error);
      return;
    }
    if (request < this.ledApplied) return;

    this.ledApplied = request;
    const current = this.snapshot.ledColor;
    if (current?.r !== color.r || current.g !== color.g || current.b !== color.b) {
      this.update({ ledColor: color });
    }
  }

  setMaxSpeed(speed: number): void {
    if (!Number.isFinite(speed)) return;
    const maxSpeed = Math.min(255, Math.max(0, Math.round(speed)));
    this.log({ k: 'intent', kind: 'setMaxSpeed', maxSpeed });
    this.update({ maxSpeed });
    if (maxSpeed === 0) void this.emergencyStop();
  }

  /** Turning the driver turns what up means, once BB-8 is aimed (ADR-025). */
  setFollowPhone(on: boolean): void {
    if (on === this.snapshot.followPhone) return;
    this.log({ k: 'intent', kind: 'setFollowPhone', on });
    this.settleRoomFrame();
    this.update({ followPhone: on });
    this.publishHeading();
  }

  /** The phone's compass heading in degrees, clockwise; null when the sensor stops. */
  setPhoneHeading(headingDeg: number | null): void {
    if (headingDeg === null || !Number.isFinite(headingDeg)) {
      this.settleRoomFrame();
      this.phoneHeadingDeg = null;
      return;
    }
    this.phoneHeadingDeg = norm360(headingDeg);
    // Aimed before the sensor ran: up means away from where the driver faces now.
    if (this.snapshot.aligned && this.phoneHeadingAtAim === null) this.phoneHeadingAtAim = this.phoneHeadingDeg;
    // The dial shows the frame turning with the driver; a drag keeps its own frame.
    if (this.driveFrame === null && Math.abs(wrapDeg(this.frameDeg() - this.snapshot.frameDeg)) >= 2) this.publishHeading();
  }

  /** Keeps up where it points now when following stops, so the frame never jumps. */
  private settleRoomFrame(): void {
    this.roomFrame = this.followedRoomFrame();
    this.phoneHeadingAtAim = null;
  }

  /** A drag already under way keeps the meaning it started with. */
  setSteering(steering: Steering): void {
    this.log({ k: 'intent', kind: 'setSteering', steering });
    // Leaving Me keeps its frame where it points now, whatever the sensor does next.
    if (steering !== 'room' && this.snapshot.steering === 'room') this.settleRoomFrame();
    this.update({ steering });
    this.publishHeading();
  }

  /** BB-8's blue back light, which shows which end is which while driving. */
  setTailLight(on: boolean): void {
    this.log({ k: 'intent', kind: 'setTailLight', on });
    this.update({ tailLight: on });
    this.applyTailLight();
  }

  private tailBrightness(): number {
    return this.snapshot.tailLight ? TAIL_LIGHT : 0;
  }

  private applyTailLight(): void {
    if (this.disposed || this.aimBusy || this.snapshot.aiming || this.snapshot.connection.kind !== 'ready') return;
    void this.controller.setBackLed(this.tailBrightness()).then(result => {
      if (!result.ok && result.error.kind !== 'not-ready') this.report(result.error);
    });
  }

  private frameDeg(): number {
    if (this.driveFrame !== null) return this.driveFrame;
    if (this.snapshot.steering !== 'room') return this.controller.headingDeg;
    return this.followedRoomFrame();
  }

  /** The aimed frame, turned by as much as the driver has turned since Aim. */
  private followedRoomFrame(): number {
    const now = this.phoneHeadingDeg;
    const atAim = this.phoneHeadingAtAim;
    if (!this.snapshot.followPhone || !this.snapshot.aligned || now === null || atAim === null) return this.roomFrame;
    return norm360(Math.round(this.roomFrame + wrapDeg(now - atAim)));
  }

  private publishHeading(): void {
    this.update({ headingDeg: this.controller.headingDeg, frameDeg: this.frameDeg() });
  }

  /** Changes how BB-8 expresses itself: sounds, volume, light flashes and gestures after events. */
  setExpression(change: Partial<ExpressionSettings>): void {
    this.log({ k: 'intent', kind: 'setExpression', ...change });
    this.personality.configure(change);
  }

  /** Plays one sound now, even when event sounds are off (the Expression sheet). */
  playSound(recipe: RecipeName): void {
    if (this.disposed) return;
    this.log({ k: 'intent', kind: 'playSound', recipe });
    this.personality.playSound(recipe);
  }

  /** Plays a gesture. It moves only when nothing else is driving and there is room (doc 10). */
  playGesture(name: GestureName): void {
    if (this.disposed || this.aimBusy || this.snapshot.aiming || this.controller.state.kind !== 'ready') return;
    this.log({ k: 'intent', kind: 'playGesture', name });
    this.personality.playGesture(name);
  }

  cancelGesture(): void {
    this.log({ k: 'intent', kind: 'cancelGesture' });
    this.personality.cancel('user');
  }

  private createPersonality(audio: AudioOutput): Personality {
    const off: Rgb = { r: 0, g: 0, b: 0 };
    const ready = () => !this.disposed && this.controller.state.kind === 'ready';
    return new Personality({
      scheduler: this.scheduler,
      audio,
      ready,
      idle: () => ready() && !this.patrol && !this.autonomy && !this.aimBusy && !this.snapshot.aiming &&
        this.driveFrame === null && this.snapshot.maxSpeed > 0,
      roomToMove: cm => {
        if (this.snapshot.lifted) return false;
        if (cm <= 0) return true;
        const pose = this.liveMap.pose;
        return !hasOccupiedWithin(this.liveMap.grid, pose.x, pose.y, MAP_PARAMS.rRobot + cm / 100, MAP_PARAMS.tauOcc);
      },
      headingDeg: () => this.controller.headingDeg,
      roll: (speed, headingDeg) => {
        const nowMs = this.scheduler.now();
        const clamped = Math.min(speed, this.snapshot.maxSpeed);
        const heading = norm360(Math.round(headingDeg));
        this.liveMap.setCommandedSpeed(clamped, nowMs);
        this.log({ k: 'cmd', kind: 'roll', speed: clamped, heading, source: 'animation' }, nowMs);
        this.controller.roll(clamped, heading);
        this.publishHeading();
      },
      rotate: headingDeg => {
        const heading = norm360(Math.round(headingDeg));
        this.log({ k: 'cmd', kind: 'rotate', heading, source: 'animation' });
        this.controller.rotateInPlace(heading);
        this.publishHeading();
      },
      stop: () => {
        this.liveMap.setCommandedSpeed(0);
        this.log({ k: 'cmd', kind: 'stop', source: 'animation' });
        void this.controller.stop().then(result => {
          if (!result.ok && result.error.kind !== 'not-ready') this.report(result.error);
        });
      },
      showLed: ([r, g, b]: Rgb3) => void this.controller.setMainLed({ r, g, b }),
      // Back to the color chosen in Setup; with none chosen, the light goes off.
      restoreLed: () => void this.controller.setMainLed(this.snapshot.ledColor ?? off),
      log: event => this.log(event as SessionEvent),
      changed: () => this.update({
        expression: this.personality.settings, gesture: this.personality.gestureId,
        audioAvailable: this.personality.audioAvailable, mood: this.personality.mood,
      }),
    });
  }

  private expressMapEvents(events: readonly unknown[]): void {
    for (const event of events) {
      const kind = (event as { kind?: unknown }).kind;
      const reaction: ExpressionEvent | undefined = kind === 'NewObstacle' ? { kind: 'newObstacle' }
        : kind === 'KnownObstacleHit' ? { kind: 'knownObstacleHit' }
        : kind === 'Reanchored' ? { kind: 'reanchored' }
        : kind === 'Lost' ? { kind: 'lost' }
        : kind === 'Relocalized' ? { kind: 'relocalized' } : undefined;
      if (reaction) this.personality.react(reaction);
    }
  }

  /**
   * Clears one kind of error, or all of them. A banner clears only its own, so dismissing a
   * Bluetooth error never erases a recording or room problem nobody has seen yet.
   */
  clearError(kind?: 'lastError' | 'sessionError' | 'roomError'): void {
    this.update(kind ? { [kind]: null } : { lastError: null, sessionError: null, roomError: null });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.connectRequest = undefined;
    this.reconnector.cancel();
    this.lifetimeCleanup?.();
    this.removeTransportListener();
    this.listeners.clear();
    this.cancelBrain('disconnect');
    this.personality.reset();
    if (this.telemetryTimer !== undefined) this.scheduler.clearTimeout(this.telemetryTimer);
    await Promise.all([this.stopScan(), this.controller.dispose()]);
    await this.finishRecording('disconnect');
  }

  startPatrol(): void {
    if (this.patrol || !this.canStartBrain()) return;
    this.cancelAutonomy('patrol');
    this.personality.cancel('patrol');
    const heading = this.controller.headingDeg;
    this.patrol = { behavior: new PatrolBehavior(this.seed, heading), collision: false };
    this.log({ k: 'intent', kind: 'startPatrol', heading, seed: this.seed });
    this.log({ k: 'behavior', name: 'patrol' });
    this.telemetry.recordBehavior('patrol', this.scheduler.now());
    void this.sendStop('brain');
    this.brainLoop.start(this.telemetry.lastSampleAtMs);
    this.update({ mode: 'patrol' });
    this.brainLoop.tick();
  }

  async stopPatrol(): Promise<void> {
    this.log({ k: 'intent', kind: 'stopPatrol' });
    if (this.cancelPatrol('user')) await this.sendStop('brain');
  }

  startExplore(): void {
    this.startAutonomy({ kind: 'startExplore' });
  }

  /** Assisted driving (doc 20 §6): the joystick may be slowed or bent away from known obstacles. Off by default. */
  setAssistedDriving(on: boolean): void {
    if (this.disposed) return;
    this.log({ k: 'intent', kind: 'setAssistedDriving', on });
    this.assist.setEnabled(on);
  }

  /** The predicted-wall research overlay (doc 18 §3). Loads the map completer the first time. */
  /**
   * "Better localization & return home" (doc 21): heading-drift correction and wall re-anchoring of the
   * baseline map's odometry (from the next start at home), and a ReturnHome that retries instead of giving up.
   */
  setBetterLocalization(on: boolean): void {
    if (this.disposed) return;
    this.log({ k: 'intent', kind: 'setBetterLocalization', on });
    this.liveMap.setCorrection(on);
    this.update({ betterLocalization: on, localization: this.liveMap.localizationState });
  }

  /** Experimental Phase 10 autonomy (doc 23): off by default, falls back to classic Explore when off. */
  setPhase10Autonomy(on: boolean): void {
    if (this.disposed || on === this.snapshot.phase10Autonomy) return;
    this.log({ k: 'intent', kind: 'setPhase10Autonomy', on });
    if (!on) this.lastPhase10Status = null;
    this.update({ phase10Autonomy: on, ...(on ? {} : { phase10: null, mlNotice: null }) });
    const nav = this.autonomy;
    if (nav?.intent !== 'startExplore' || nav.controller.mode === 'returnHome') return;
    if (this.canStartBrain()) this.startAutonomy({ kind: 'startExplore' });
    else if (this.cancelAutonomy('phase10')) void this.sendStop('brain');
  }

  setPredictedWalls(on: boolean): void {
    if (this.disposed) return;
    this.log({ k: 'intent', kind: 'setPredictedWalls', on });
    this.ml.setPredictedWalls(on);
  }

  /** Validates the RL policy and the map completer, once, so the Map can offer RL. */
  checkExplorePolicy(): boolean {
    return !this.disposed && this.ml.checkRl();
  }

  /** Classic or RL Explore (doc 18 §4). Switching during an Explore restarts it the new way. */
  setExplorePolicy(policy: ExplorePolicy): void {
    if (this.disposed) return;
    this.log({ k: 'intent', kind: 'setExplorePolicy', policy });
    const before = this.ml.policySelected;
    const chosen = this.ml.setExplorePolicy(policy);
    const nav = this.autonomy;
    // A return home (low battery, or the policy's own) is left to finish.
    if (chosen === before || nav?.intent !== 'startExplore' || nav.controller.mode === 'returnHome') return;
    if (this.canStartBrain()) this.startAutonomy({ kind: 'startExplore' });
    else if (this.cancelAutonomy('policy')) void this.sendStop('brain');
  }

  /** The RL policy or its predictions failed: classic Explore takes over at once, or BB-8 stops. */
  private fallBackToClassicExplore(reason: string, decisionFailed = false): void {
    const nav = this.autonomy;
    this.log({ k: 'diag', what: 'rl-fallback', detail: { reason } });
    this.ml.setExplorePolicy('classic');
    this.update({ mlNotice: `RL explore stopped: ${reason}. Exploring the classic way.` });
    // Predictions lost on the way home change nothing: ReturnHome is classical and finishes.
    if (!nav?.rl || (!decisionFailed && nav.controller.mode === 'returnHome')) return;
    if (this.canStartBrain()) this.startAutonomy({ kind: 'startExplore' });
    else if (this.cancelAutonomy('rl-error')) void this.sendStop('brain');
  }

  goTo(x: number, y: number, safeRoute = false): void {
    if (Number.isFinite(x) && Number.isFinite(y)) this.startAutonomy({ kind: 'goTo', x, y, safeRoute });
  }

  /** Drives around the floor already mapped, then goes home (ADR-050). */
  startTour(): void {
    if (this.snapshot.mapPath.length < 2) return; // nothing mapped to drive on yet
    this.startAutonomy({ kind: 'tour' });
  }

  returnHome(): void {
    const nav = this.autonomy;
    const name = nav?.controller.behaviorName;
    if (nav && (name === 'Tour' || (nav.phase10 && name === 'Phase10Explore')) && this.canStartBrain()) {
      this.log({ k: 'intent', kind: 'returnHome' });
      nav.controller.startReturnHome();
      this.brainLoop.tick();
      return;
    }
    this.startAutonomy({ kind: 'returnHome' });
  }

  async stopAutonomy(): Promise<void> {
    if (this.disposed || this.aimBusy || this.snapshot.aiming || this.controller.state.kind !== 'ready') return;
    if (this.cancelAutonomy('user')) await this.sendStop('brain');
  }

  private canStartBrain(): boolean {
    return !this.disposed && !this.aimBusy && !this.snapshot.aiming && !this.snapshot.lifted &&
      this.snapshot.connection.kind === 'ready' && this.snapshot.maxSpeed > 0 &&
      this.controller.powerState?.state !== POWER_CRITICAL;
  }

  private startAutonomy(intent: AutonomyIntent): void {
    if (!this.canStartBrain()) return;
    this.cancelBrain('navigation');
    const controller = new AutonomyController();
    let rl = false;
    let phase10 = false;
    switch (intent.kind) {
      case 'startExplore': {
        if (this.snapshot.phase10Autonomy) {
          phase10 = true;
          this.lastPhase10Status = null;
          this.cueGate.reset();
          const localized = () => this.snapshot.betterLocalization && this.liveMap.localizationState !== null;
          const now = () => this.scheduler.now();
          const notice = (mlNotice: string) => this.update({ mlNotice });
          this.update({ mlNotice: null });
          if (this.snapshot.spatialPreviewAvailable && this.options.spatialPreview) {
            const spatial = spatialPreviewModels(this.options.spatialPreview, now, localized, notice);
            controller.startExplore({
              phase10: true, phase10SpatialDecide: spatial?.decide, phase10GeometryHints: spatial?.geometryHints,
            });
          } else {
            const loaded = localized() ? phase10Models(now, notice) : undefined;
            controller.startExplore({
              phase10: true, phase10Decide: loaded?.decide, phase10GeometryHints: loaded?.geometryHints,
            });
          }
        } else {
          const decide = this.ml.startRlExplore(this.liveMap.grid, this.liveMap.pose, this.scheduler.now());
          rl = decide !== undefined;
          controller.startExplore(decide && { decide });
        }
        break;
      }
      case 'goTo': controller.startGoTo({ x: intent.x, y: intent.y }, intent.safeRoute); break;
      case 'tour': controller.startTour({ seed: (Math.floor(this.scheduler.now()) % 1_000_000) + 1 }); break;
      case 'returnHome': controller.startReturnHome(); break;
    }
    this.autonomy = {
      controller, intent: intent.kind, rl, phase10, costMap: new PredictedCostMap(), lastObstacleAtMs: this.liveMap.lastNewObstacleAtMs,
    };
    this.log({
      k: 'intent', ...intent,
      ...(intent.kind === 'startExplore' && { policy: phase10 ? 'phase10' : rl ? 'rl' : 'classic' }),
    });
    void this.sendStop('brain');
    this.brainLoop.start(this.telemetry.lastSampleAtMs);
    this.update({
      mode: this.navigationMode(controller),
      ...this.navigationOverlay(),
      phase10: controller.phase10Status ?? this.lastPhase10Status,
    });
    this.brainLoop.tick();
  }

  private readonly stepBrain = (nowMs: number, acceptOutput: () => boolean): void => {
    const sample = this.telemetry.latestSample;
    if (this.patrol) this.stepPatrol(this.patrol, nowMs, acceptOutput);
    else if (this.autonomy && sample) this.stepAutonomy(this.autonomy, nowMs, sample, acceptOutput);
  };

  private stepPatrol(patrol: Patrol, nowMs: number, acceptOutput: () => boolean): void {
    const batteryState = this.controller.powerState?.state ?? null;
    const { command, status } = patrol.behavior.step({ nowMs, collision: patrol.collision, batteryState });
    patrol.collision = false;
    if (!acceptOutput()) return;
    if (status === 'stopped') {
      const critical = batteryState === POWER_CRITICAL;
      this.cancelPatrol(critical ? 'critical-battery' : 'duration');
      void this.sendStop('brain');
      const text = critical ? AUTONOMY_NOTICE.criticalBattery : AUTONOMY_NOTICE.patrolTimeLimit;
      this.update({ autonomyNotice: { text, atMs: nowMs } });
    } else this.applyBrainCommand(command, nowMs);
  }

  private stepAutonomy(nav: Navigation, nowMs: number, sample: SensorSample, acceptOutput: () => boolean): void {
    const { controller, costMap, impactDirRad } = nav;
    const pose = this.liveMap.pose;
    const side = controller.wallFollowSide;
    const { ax, ay, az, vx, vy } = sample;
    const lastObstacleAtMs = this.liveMap.lastNewObstacleAtMs;
    const newObstacle = nav.lastObstacleAtMs !== lastObstacleAtMs;
    nav.impactDirRad = undefined;
    nav.lastObstacleAtMs = lastObstacleAtMs;
    costMap.penalty = this.ml.penalty(this.liveMap.grid);
    const locState = this.liveMap.localizationState;
    const result = controller.step({
      nowMs, pose, costMap, grid: this.liveMap.grid, newObstacle, poseCorrectionAck: nav.poseCorrectionAck,
      telemetryAgeMs: nowMs - (this.telemetry.lastSampleAtMs ?? nowMs),
      ...(nav.rl && { predicted: this.ml.predicted() }),
      confidence: this.liveMap.confidence ?? 1, lost: this.liveMap.lost,
      maxSpeed: this.snapshot.maxSpeed, batteryState: this.controller.powerState?.state ?? null,
      collision: impactDirRad !== undefined, impactDirRad: impactDirRad ?? pose.theta,
      measuredSpeedMps: mmPerSecToMPerSec(Math.hypot(vx ?? 0, vy ?? 0)),
      commandedSpeedMps: this.liveMap.getCommandedSpeedMps(nowMs),
      accel: ax !== undefined && ay !== undefined && az !== undefined ? { ax, ay, az } : undefined,
      ...(this.snapshot.betterLocalization && { persistentReturnHome: true }),
      ...(locState && { localization: locState }),
      ...(nav.phase10 && this.liveMap.spread && { spread: this.liveMap.spread.posM }),
    });
    nav.poseCorrectionAck = undefined;
    if (!acceptOutput()) return;
    const rlFailure = nav.rl ? this.ml.takeRlFailure() : null;
    if (rlFailure) {
      // That step's output came from a failed decision: drop it and explore the classic way.
      this.fallBackToClassicExplore(rlFailure, true);
      return;
    }

    const mode = this.navigationMode(controller);
    const phase10Status = nav.phase10 ? controller.phase10Status : undefined;
    const events: unknown[] = [...(result.events ?? [])];
    let cueText: string | undefined;
    let lifted = false;
    let reanchor = false;
    let failureText: string | undefined;
    let arrivalText: string | undefined;
    for (const event of result.events ?? []) {
      switch (event.kind) {
        case 'BehaviorChanged': {
          const behaviorName = event.to === 'WallFollow' && result.wallFollowSide
            ? `WallFollow:${result.wallFollowSide}` : event.to === 'Manual' ? 'manual' : event.to;
          this.log({ k: 'behavior', name: behaviorName }, nowMs);
          this.telemetry.recordBehavior(behaviorName, nowMs);
          if (event.reason === 'explorationComplete') this.personality.react({ kind: 'explorationDone' });
          else if (event.to === 'Manual' && event.reason === 'succeeded' && event.from === 'GoTo') {
            this.personality.react({ kind: 'goalReached' });
          } else if (event.to === 'Manual' && event.reason === 'failed') this.personality.react({ kind: 'autonomyFailed' });
          if (event.to === 'Manual' && event.reason === 'failed') {
            failureText = event.from === 'GoTo' ? AUTONOMY_NOTICE.goToFailed
              : event.from === 'ReturnHome' ? AUTONOMY_NOTICE.returnHomeFailed
              : event.from === 'Relocalize' ? AUTONOMY_NOTICE.relocalizeFailed : AUTONOMY_NOTICE.failed;
          }
          break;
        }
        case 'SoftCollision': {
          events.push(...this.liveMap.onCollision(nowMs, { fromWallFollow: side !== undefined, side, softCollision: true }));
          break;
        }
        case 'Lifted':
          lifted = true;
          this.liveMap.setPaused(true);
          break;
        case 'ReanchorRequested':
          reanchor = true;
          if (event.arrivalConfidence === 'evidence') arrivalText = AUTONOMY_NOTICE.arrivedWithEvidence;
          else if (event.arrivalConfidence === 'estimated') arrivalText = AUTONOMY_NOTICE.arrivedEstimated;
          break;
        case 'PoseCorrection': {
          const applied = this.liveMap.applyPoseCorrection(event.dx, event.dy, nowMs);
          if (applied) nav.poseCorrectionAck = event.t;
          this.log({ k: 'diag', what: 'loop-closure-correction', detail: { dx: event.dx, dy: event.dy, applied } }, nowMs);
          break;
        }
        case 'Phase10Cue': {
          const power = this.controller.powerState?.state;
          const reaction = this.cueGate.admit(event.cue, event.t, nowMs, {
            // The mode before this step: an arrival ends autonomy, which must not silence it.
            manual: this.snapshot.mode === 'manual',
            recovering: phase10Status?.recovering === true,
            speedMps: this.liveMap.getCommandedSpeedMps(nowMs),
            batteryGuard: power === BATTERY_LOW || power === POWER_CRITICAL,
            arrivalEvidence: phase10Status?.arrivalConfidence === 'evidence',
          });
          this.log({ k: 'diag', what: 'phase10-cue', detail: { cue: event.cue, shown: reaction !== null } }, nowMs);
          if (reaction) {
            this.personality.react(reaction.event, { gesture: reaction.gesture });
            cueText = reaction.hud;
          }
          break;
        }
      }
    }
    if (phase10Status) this.lastPhase10Status = phase10Status;
    if (events.length) this.logBrain(events, nowMs, mode);
    this.applyBrainCommand(mode === 'manual' ? { kind: 'stop' } : result.command, nowMs, nav);
    if (this.autonomy !== nav) return;
    if (mode === 'manual') {
      this.autonomy = undefined;
      this.brainLoop.stop();
      if (nav.rl) this.ml.stopRlExplore();
    }
    const notice = lifted ? { text: AUTONOMY_NOTICE.lifted, atMs: nowMs }
      : failureText ? { text: failureText, atMs: nowMs }
      : arrivalText ? { text: arrivalText, atMs: nowMs } : undefined;
    if (mode !== this.snapshot.mode || notice || cueText) this.update({
      mode, ...this.navigationOverlay(),
      phase10: nav.phase10 ? (phase10Status ?? this.lastPhase10Status) : this.snapshot.phase10,
      ...(cueText && { autonomyCue: { text: cueText, atMs: nowMs } }),
      ...(lifted && { lifted: true }),
      ...(notice && { autonomyNotice: notice }),
    });
    if (reanchor) this.reanchor('returnHome', nowMs);
  }

  private applyBrainCommand(command: BehaviorCommand, nowMs: number, nav?: Navigation): void {
    if (command.kind === 'none') return;
    const speed = command.kind === 'roll' ? Math.min(command.speed, this.snapshot.maxSpeed) : 0;
    const heading = command.kind === 'stop' ? undefined : command.headingDeg;
    this.liveMap.setCommandedSpeed(speed, nowMs);
    // Identical requests refresh map telemetry, not motor writes; the controller owns keepalive.
    if (nav?.lastMotion?.speed === speed && nav.lastMotion.heading === heading) return;
    if (nav) nav.lastMotion = { speed, heading };
    if (command.kind === 'stop') {
      void this.sendStop('brain');
    } else {
      this.log({ k: 'cmd', kind: command.kind, heading, ...(command.kind === 'roll' && { speed }), source: 'brain' }, nowMs);
      if (command.kind === 'roll') this.controller.roll(speed, command.headingDeg);
      else this.controller.rotateInPlace(command.headingDeg);
      this.publishHeading();
    }
  }

  private cancelBrain(reason: string): boolean {
    const gesture = this.personality.cancel(reason);
    return this.cancelPatrol(reason) || this.cancelAutonomy(reason) || gesture;
  }

  private cancelPatrol(reason: string): boolean {
    if (!this.patrol) return false;
    this.patrol = undefined;
    this.brainLoop.stop();
    this.log({ k: 'intent', kind: 'patrolEnded', reason });
    this.log({ k: 'behavior', name: 'manual' });
    this.update({ mode: 'manual' });
    return true;
  }

  private cancelAutonomy(reason: string): boolean {
    if (!this.autonomy) return false;
    if (this.autonomy.rl) this.ml.stopRlExplore();
    this.autonomy = undefined;
    this.brainLoop.stop();
    this.log({ k: 'intent', kind: 'autonomyEnded', reason });
    this.log({ k: 'behavior', name: 'manual' });
    this.update({ mode: 'manual', ...NO_ROUTE });
    return true;
  }

  private navigationMode(controller: AutonomyController): RuntimeMode {
    const { mode } = controller;
    return mode === 'idle' ? 'manual' : mode;
  }

  private navigationOverlay(): NavigationOverlay {
    const controller = this.autonomy?.controller;
    if (!controller) return NO_ROUTE;
    const target = controller.goToTarget;
    return {
      plannedRoute: controller.plannedRoute?.map(({ x, y }): MapPoint => [x, y]) ?? NO_ROUTE.plannedRoute,
      frontiers: controller.frontiers.map(({ x, y }): MapPoint => [x, y]),
      goToTarget: target ? [target.x, target.y] : null,
    };
  }

  startRecording(label?: string): void {
    if (this.disposed || this.snapshot.connection.kind !== 'ready' || this.recording.busy ||
        !this.options.sessionStorage) return;
    const wallMs = Date.now();
    const battery = this.controller.powerState;
    const { n, m, pcnt, mask, mask2 } = DEFAULT_STREAMING;
    const maskHex = (value: number) => '0x' + value.toString(16).toUpperCase().padStart(8, '0');
    const N = this.liveMap.slamParticleCount;
    try {
      this.recording.start({
        t: 0, k: 'header', format: 'bb8-session', version: 1,
        app: { version: this.options.appVersion ?? 'unknown', commit: null },
        device: {
          name: this.snapshot.connectedDevice?.name ?? null,
          firmware: this.controller.versions ?? null,
          batteryStart: battery ? { state: battery.state, voltageRaw: battery.voltageRaw } : null,
        },
        phone: this.options.phone ?? { model: null, android: null },
        room: this.snapshot.room ? {
          id: this.snapshot.room.id,
          startedAtHome: !this.snapshot.lifted &&
            Math.hypot(this.liveMap.pose.x, this.liveMap.pose.y) <= AT_HOME_M,
        } : null,
        config: {
          streaming: { N: n, M: m, pcnt, mask: maskHex(mask), mask2: maskHex(mask2) },
          collision: DEFAULT_COLLISION,
          brainParams: {
            patrolMaxDurationMs: PATROL_MAX_DURATION_MS, mapper: this.liveMap.kind,
            betterLocalization: this.snapshot.betterLocalization,
            phase10Autonomy: this.snapshot.phase10Autonomy,
            ...(N !== undefined && { slam: { N } }),
          },
        },
        ml: this.ml.header(),
        seed: this.seed,
        label: label?.trim().slice(0, 120) || undefined,
        startedAtMs: wallMs,
      }, this.scheduler.now(), wallMs);
      const controller = this.autonomy?.controller;
      const side = controller?.wallFollowSide;
      this.log({ k: 'behavior', name: side ? `WallFollow:${side}` : controller?.behaviorName ?? this.snapshot.mode });
      this.update({ ...this.recording.snapshot(), sessionError: null });
    } catch (cause) {
      this.reportSessionError(cause);
    }
  }

  stopRecording(): Promise<void> {
    return this.finishRecording('user');
  }

  private async finishRecording(reason: SessionStopReason): Promise<void> {
    if (!this.recording.busy) return;
    const closed = this.recording.stop(reason, this.scheduler.now());
    this.update(this.recording.snapshot());
    try {
      await closed;
      await this.refreshSessions();
    } catch (cause) {
      this.reportSessionError(cause);
    }
  }

  addMark(label: string): void {
    const value = label.trim();
    if (value) {
      const nowMs = this.scheduler.now();
      this.telemetry.recordMark(value, nowMs);
      this.log({ k: 'mark', label: value }, nowMs);
    }
  }

  async refreshSessions(): Promise<void> {
    const storage = this.options.sessionStorage;
    if (!storage || this.disposed) return;
    const request = ++this.sessionListRequest;
    try {
      const sessions = await storage.listSessions();
      if (request === this.sessionListRequest) {
        this.update({ sessions: sessions.filter(session => session.name !== this.recording.name) });
      }
    } catch (cause) {
      if (request === this.sessionListRequest) this.reportSessionError(cause);
    }
  }

  async shareSession(name: string): Promise<void> {
    if (this.disposed || name === this.recording.name) return;
    try {
      await this.options.sessionStorage?.shareSession(name);
    } catch (cause) {
      this.reportSessionError(cause);
    }
  }

  async deleteSession(name: string): Promise<void> {
    if (this.disposed || name === this.recording.name) return;
    try {
      this.options.sessionStorage?.deleteSession(name);
      await this.refreshSessions();
    } catch (cause) {
      this.reportSessionError(cause);
    }
  }

  private logBrain(events: readonly unknown[], atMs: number, mode = this.snapshot.mode): void {
    this.expressMapEvents(events);
    if (!this.recording.name) return;
    const { plannedRoute, frontiers } = this.navigationOverlay();
    this.log({
      k: 'brain', pose: this.liveMap.pose, spread: this.liveMap.spread?.posM ?? 0, mode, events,
      ...(this.autonomy && { plannedRoute, frontiers }),
    }, atMs);
  }

  private log(event: SessionEvent, atMs?: number): void {
    if (!this.recording.name) return;
    this.recording.append(event, atMs ?? this.scheduler.now());
    this.scheduleTelemetry();
  }

  private reportSessionError(cause: unknown): void {
    this.update({ sessionError: cause instanceof Error ? cause.message : String(cause) });
  }

  private scheduleTelemetry(): void {
    if (this.disposed || this.telemetryTimer !== undefined) return;
    this.telemetryTimer = this.scheduler.setTimeout(() => {
      this.telemetryTimer = undefined;
      this.update({
        latestSample: this.telemetry.latestSample,
        lastCollision: this.telemetry.lastCollision,
        collisionCount: this.telemetry.collisionCount,
        liveStats: this.telemetry.liveStats(this.scheduler.now()),
        diagnostics: this.telemetry.diagnostics(),
        recordingEvents: this.recording.snapshot().recordingEvents,
        ...(this.snapshot.connection.kind === 'ready' ? this.liveMapState() : NO_MAP),
      });
    }, TELEMETRY_INTERVAL_MS);
  }

  /** Drops a map kept for reconnecting; the next connection starts a fresh one. */
  private forgetMap(): void {
    this.keptMapDeviceId = undefined;
    this.liveMap.reset(this.seed);
    this.ml.clear();
    this.lastPhase10Status = null;
    this.update({ room: null, phase10: null });
  }

  private liveMapState(): Omit<LiveMapState, 'lastReanchorAtMs' | 'lifted' | 'autonomyNotice' | 'autonomyCue'> {
    const activePhase10 = this.autonomy?.phase10 ? this.autonomy.controller.phase10Status ?? null : null;
    return {
      ...this.navigationOverlay(),
      pose: this.liveMap.pose,
      mapDelta: this.liveMap.flushDelta() ?? this.snapshot.mapDelta,
      mapPath: this.liveMap.copyPath(),
      mapCollisions: this.liveMap.copyCollisions(),
      mapConfidence: this.liveMap.confidence,
      mapSpread: this.liveMap.spread,
      mapParticles: this.liveMap.copyParticles(),
      slamLost: this.liveMap.lost,
      lastLocalizationEvent: this.liveMap.lastLocalizationEvent,
      localization: this.liveMap.localizationState,
      phase10: activePhase10 ?? this.lastPhase10Status,
    };
  }

  private upsertDevice(device: DeviceInfo): void {
    const { devices } = this.snapshot;
    const index = devices.findIndex(current => current.id === device.id);
    const current = devices[index];
    if (current && current.name === device.name &&
        (current.rssi === device.rssi ||
         (current.rssi !== null && device.rssi !== null && Math.abs(current.rssi - device.rssi) < 3))) return;
    const next = devices.slice();
    next[index < 0 ? next.length : index] = device;
    next.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999) || a.id.localeCompare(b.id));
    this.update({ devices: next });
  }

  private report(error: ControllerError, count = true): void {
    if (count) {
      if (this.cancelAutonomy('error')) void this.sendStop('brain');
      this.telemetry.errorCount++;
      this.log({ k: 'diag', what: 'command-error', detail: error });
      this.scheduleTelemetry();
    }
    if (JSON.stringify(error) !== JSON.stringify(this.snapshot.lastError)) this.update({ lastError: error });
  }

  private update(changes: Partial<RuntimeSnapshot>): void {
    if (this.disposed) return;
    const keys = Object.keys(changes) as (keyof RuntimeSnapshot)[];
    if (!keys.some(key => changes[key] !== this.snapshot[key])) return;
    this.snapshot = { ...this.snapshot, ...changes };
    for (const listener of this.listeners) listener();
  }
}
