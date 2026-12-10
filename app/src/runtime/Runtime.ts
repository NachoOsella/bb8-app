import { PatrolBehavior, PATROL_MAX_DURATION_MS } from '../brain/behaviors/patrol';
import type { Pose } from '../brain/map/params';
import {
  Bb8Controller, type CollisionEvent, type ConnectionState, type ControllerError, type PowerState,
  type Rgb, type SensorSample,
} from '../controller';
import { DEFAULT_COLLISION, DEFAULT_STREAMING, NAME_PREFIX, POWER_CRITICAL } from '../protocol';
import type { SessionEvent, SessionStopReason, SessionSummary } from '../recorder/schema';
import { norm360 } from '../shared/angles';
import type { BleTransport, DeviceInfo } from '../transport/BleTransport';
import { LiveMap, type LiveMapDelta, type LiveMapperKind, type LocalizationEvent, type MapCollision, type MapSpread } from './liveMap';
import { RuntimeRecording, type RecordingSnapshot } from './runtimeRecording';
import type { SessionStorage } from './sessionStorage';
import { Telemetry, type DiagnosticsSnapshot } from './telemetry';

const SCAN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_SPEED = 130;
const TELEMETRY_INTERVAL_MS = 250;
const PATROL_INTERVAL_MS = 100;
const PATROL_SAMPLE_TIMEOUT_MS = 500;
const TAIL_LIGHT = 255;

export type RuntimeOptions = {
  mapper?: LiveMapperKind;
  sessionStorage?: SessionStorage;
  appVersion?: string;
  phone?: { model: string | null; android: string | null };
};
const BLUETOOTH_OFF: ControllerError = { kind: 'transport', cause: { kind: 'bluetooth-off' } };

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
};

const NO_MAP: Readonly<LiveMapState> = {
  pose: null, mapDelta: null, mapPath: [], mapCollisions: [], lastReanchorAtMs: null,
  mapConfidence: null, mapSpread: null, mapParticles: null, slamLost: false, lastLocalizationEvent: null,
};

/** What pushing the joystick straight up means: BB-8's own front, or away from the driver, as set by aiming. */
export type Steering = 'robot' | 'room';

export type RuntimeSnapshot = Readonly<{
  bluetoothReady: boolean;
  scanning: boolean;
  devices: readonly DeviceInfo[];
  connection: ConnectionState;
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
  aiming: boolean;
  aimHeadingDeg: number;
  lastError: ControllerError | null;
  mode: 'manual' | 'patrol';
  sessions: readonly SessionSummary[];
  sessionError: string | null;
  latestSample: SensorSample | null;
  lastCollision: CollisionEvent | null;
  collisionCount: number;
  diagnostics: DiagnosticsSnapshot;
} & RecordingSnapshot & LiveMapState>;

export class Runtime {
  private readonly controller: Bb8Controller;
  private readonly telemetry = new Telemetry();
  private readonly liveMap: LiveMap;
  private readonly recording: RuntimeRecording;
  private telemetryTimer?: ReturnType<typeof setTimeout>;
  private patrol?: { behavior: PatrolBehavior; timer: ReturnType<typeof setInterval>; startedAtMs: number; collision: boolean };
  private seed = 0;
  private sessionListRequest = 0;
  private readonly listeners = new Set<() => void>();
  private readonly removeTransportListener: () => void;
  private readonly lifetimeCleanup?: () => void;
  private scanRequest?: symbol;
  private stoppingScan?: Promise<void>;
  private connectRequest?: symbol;
  private disposed = false;
  private ledRequest = 0;
  private ledApplied = 0;
  private aimBusy = false;
  private savedAimLed: Rgb | null = null;
  private driveFrame: number | null = null;
  private roomFrame = 0;
  private snapshot: RuntimeSnapshot = {
    bluetoothReady: false,
    scanning: false,
    devices: [],
    connection: { kind: 'idle' },
    connectedDevice: null,
    battery: null,
    ledColor: null,
    maxSpeed: DEFAULT_MAX_SPEED,
    steering: 'robot',
    headingDeg: 0,
    frameDeg: 0,
    aligned: false,
    tailLight: true,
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
    latestSample: null,
    lastCollision: null,
    collisionCount: 0,
    diagnostics: this.telemetry.diagnostics(),
    ...NO_MAP,
  };

  constructor(
    private readonly transport: BleTransport,
    bindBackground?: (onBackground: () => void) => () => void,
    private readonly options: RuntimeOptions = {},
  ) {
    this.liveMap = new LiveMap(options.mapper ?? 'baseline');
    this.recording = new RuntimeRecording(options.sessionStorage, cause => {
      this.reportSessionError(cause);
      void this.finishRecording('error');
    });
    this.controller = new Bb8Controller(transport);
    this.controller.onStateChange(connection => {
      if (connection.kind === 'ready') {
        const id = connection.deviceId;
        this.seed = Date.now() >>> 0;
        this.liveMap.reset(this.seed);
        this.update({
          connection,
          ...this.liveMapState(),
          lastReanchorAtMs: null,
          connectedDevice: this.snapshot.devices.find(device => device.id === id)
            ?? { id, name: null, rssi: null },
          battery: this.controller.powerState ?? null,
        });
        this.publishHeading();
        this.applyTailLight();
      } else {
        this.driveFrame = null;
        this.roomFrame = 0;
        this.aimBusy = false;
        this.savedAimLed = null;
        this.cancelPatrol('disconnect');
        this.telemetry.clearSensors();
        if (this.snapshot.connection.kind === 'ready') {
          this.liveMap.setCommandedSpeed(0);
          this.liveMap.reset(this.seed);
        }
        this.update({
          connection, connectedDevice: null, battery: null, ledColor: null, aiming: false, aimHeadingDeg: 0,
          aligned: false, steering: 'robot',
          latestSample: null, lastCollision: null, collisionCount: 0,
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
        if (this.cancelPatrol('error')) void this.sendStop('brain');
        this.report(event.error, false);
      }
    });
    this.controller.onPacketTrace(trace => {
      this.telemetry.addPacket(trace);
      this.log({ k: trace.dir, hex: trace.hex, rttMs: trace.rttMs }, trace.atMs);
      this.scheduleTelemetry();
    });
    this.controller.onSample(({ sample, receivedAtMs }) => {
      this.telemetry.latestSample = sample;
      this.telemetry.lastSampleAtMs = receivedAtMs;
      this.log({
        k: 'sample', x: sample.locatorX ?? null, y: sample.locatorY ?? null, vx: sample.vx ?? null, vy: sample.vy ?? null,
        yaw: sample.yaw ?? null, ax: sample.ax ?? null, ay: sample.ay ?? null, az: sample.az ?? null,
      }, receivedAtMs);
      if (this.snapshot.connection.kind === 'ready') {
        const { pose, spread, events, logBrain } = this.liveMap.onSample(sample, receivedAtMs);
        if (logBrain) this.log({ k: 'brain', pose, spread, mode: this.snapshot.mode, events }, receivedAtMs);
      }
      this.scheduleTelemetry();
    });
    this.controller.onCollision(event => {
      const { axes, receivedAtMs, ...data } = event;
      this.telemetry.lastCollision = event;
      this.telemetry.collisionCount++;
      if (this.patrol) this.patrol.collision = true;
      this.log({ k: 'collision', axis: axes, ...data }, receivedAtMs);
      if (this.snapshot.connection.kind === 'ready') {
        const events = this.liveMap.onCollision(receivedAtMs);
        this.log({
          k: 'brain', pose: this.liveMap.pose, spread: this.liveMap.spread?.posM ?? 0, mode: this.snapshot.mode, events,
        }, receivedAtMs);
      }
      this.scheduleTelemetry();
    });
    this.controller.onPower(({ state, voltage, receivedAtMs }) => {
      this.log({ k: 'power', state, voltage }, receivedAtMs);
      if (state === POWER_CRITICAL && this.cancelPatrol('critical-battery')) void this.sendStop('brain');
      this.update({ battery: this.controller.powerState ?? null });
    });
    this.removeTransportListener = transport.onStateChange(state => {
      if (state.kind === 'idle' && this.snapshot.scanning) {
        this.scanRequest = undefined;
        this.update({ scanning: false });
      } else if (state.kind === 'disconnected' && state.reason === 'bluetooth-off') {
        this.scanRequest = undefined;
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
    const nowMs = performance.now();
    this.log({ k: 'intent', kind: 'reanchor', source: 'button' }, nowMs);
    const events = this.liveMap.reanchor(nowMs);
    this.log({ k: 'reanchor', source: 'button' }, nowMs);
    this.log({
      k: 'brain', pose: this.liveMap.pose, spread: this.liveMap.spread?.posM ?? 0, mode: this.snapshot.mode, events,
    }, nowMs);
    this.update({ ...this.liveMapState(), lastReanchorAtMs: nowMs });
  }

  resetMap(): void {
    if (this.disposed || this.snapshot.connection.kind !== 'ready') return;
    this.seed = (this.seed + 1) >>> 0;
    this.log({ k: 'intent', kind: 'resetMap', seed: this.seed });
    this.liveMap.reset(this.seed);
    this.update({ ...this.liveMapState(), lastReanchorAtMs: null });
  }

  getFullMapSnapshot(): LiveMapDelta | null {
    return !this.disposed && this.snapshot.connection.kind === 'ready' ? this.liveMap.fullSnapshot() : null;
  }

  async startScan(): Promise<void> {
    const connection = this.snapshot.connection.kind;
    if (this.disposed || this.scanRequest || this.connectRequest ||
        (connection !== 'idle' && connection !== 'disconnected')) return;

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
    this.log({ k: 'intent', kind: 'disconnect' });
    this.cancelPatrol('disconnect');
    await this.controller.disconnect();
    if (this.recording.busy) await this.finishRecording('disconnect');
  }

  setJoystick(x: number, y: number): void {
    if (this.disposed || this.aimBusy || this.snapshot.aiming) return;
    this.log({ k: 'intent', kind: 'joystick', x, y, frame: this.frameDeg() });
    if (this.cancelPatrol('joystick')) void this.sendStop('brain');
    // One frame per touch: re-reading BB-8's heading while it turns to obey would spin it forever.
    this.driveFrame ??= this.frameDeg();
    const command = this.controller.driveJoystick(x, y, this.snapshot.maxSpeed, this.driveFrame);
    if (command) {
      this.liveMap.setCommandedSpeed(command.kind === 'roll' ? command.speed : 0, performance.now());
      this.log({ k: 'cmd', source: 'joystick', ...command });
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
    this.publishHeading();
    this.cancelPatrol('stop');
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
    this.aimBusy = true;
    this.savedAimLed = this.snapshot.ledColor;
    this.log({ k: 'intent', kind: 'beginAim' });
    this.cancelPatrol('aim');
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
    if (confirm) this.roomFrame = this.controller.headingDeg;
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

  /** A drag already under way keeps the meaning it started with. */
  setSteering(steering: Steering): void {
    this.log({ k: 'intent', kind: 'setSteering', steering });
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
    return this.driveFrame ?? (this.snapshot.steering === 'room' ? this.roomFrame : this.controller.headingDeg);
  }

  private publishHeading(): void {
    this.update({ headingDeg: this.controller.headingDeg, frameDeg: this.frameDeg() });
  }

  clearError(): void {
    this.update({ lastError: null, sessionError: null });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.connectRequest = undefined;
    this.lifetimeCleanup?.();
    this.removeTransportListener();
    this.listeners.clear();
    this.cancelPatrol('disconnect');
    if (this.telemetryTimer !== undefined) clearTimeout(this.telemetryTimer);
    await Promise.all([this.stopScan(), this.controller.dispose()]);
    await this.finishRecording('disconnect');
  }

  startPatrol(): void {
    if (this.disposed || this.patrol || this.aimBusy || this.snapshot.aiming ||
        this.snapshot.connection.kind !== 'ready' || this.snapshot.maxSpeed === 0 ||
        this.controller.powerState?.state === POWER_CRITICAL) return;

    const heading = this.controller.headingDeg;
    const startedAtMs = performance.now();
    const behavior = new PatrolBehavior(this.seed, heading);
    const timer = setInterval(this.stepPatrol, PATROL_INTERVAL_MS);
    this.patrol = { behavior, timer, startedAtMs, collision: false };
    this.log({ k: 'intent', kind: 'startPatrol', heading, seed: this.seed });
    this.log({ k: 'behavior', name: 'patrol' });
    void this.sendStop('brain');
    this.update({ mode: 'patrol' });
    this.stepPatrol();
  }

  async stopPatrol(): Promise<void> {
    this.log({ k: 'intent', kind: 'stopPatrol' });
    if (this.cancelPatrol('user')) await this.sendStop('brain');
  }

  private readonly stepPatrol = (): void => {
    const patrol = this.patrol;
    if (!patrol) return;
    const nowMs = performance.now();
    const lastSample = this.telemetry.lastSampleAtMs;
    if (nowMs - Math.max(lastSample ?? -Infinity, patrol.startedAtMs) >= PATROL_SAMPLE_TIMEOUT_MS) {
      if (this.cancelPatrol('sensor-timeout')) void this.sendStop('brain');
      return;
    }
    // Do not start moving without a fresh streaming sample.
    if (lastSample === null || nowMs - lastSample >= PATROL_SAMPLE_TIMEOUT_MS) return;
    const batteryState = this.controller.powerState?.state ?? null;
    const { command, status } = patrol.behavior.step({ nowMs, collision: patrol.collision, batteryState });
    patrol.collision = false;
    if (status === 'stopped') {
      this.cancelPatrol(batteryState === POWER_CRITICAL ? 'critical-battery' : 'duration');
      void this.sendStop('brain');
    } else if (command.kind === 'roll') {
      const speed = Math.min(command.speed, this.snapshot.maxSpeed);
      this.liveMap.setCommandedSpeed(speed, nowMs);
      this.log({ k: 'cmd', kind: 'roll', speed, heading: command.headingDeg, source: 'brain' }, nowMs);
      this.controller.roll(speed, command.headingDeg);
      this.publishHeading();
    } else if (command.kind === 'rotate') {
      this.liveMap.setCommandedSpeed(0);
      this.log({ k: 'cmd', kind: 'rotate', heading: command.headingDeg, source: 'brain' }, nowMs);
      this.controller.rotateInPlace(command.headingDeg);
      this.publishHeading();
    }
  };

  private cancelPatrol(reason: string): boolean {
    if (!this.patrol) return false;
    clearInterval(this.patrol.timer);
    this.patrol = undefined;
    this.log({ k: 'intent', kind: 'patrolEnded', reason });
    this.log({ k: 'behavior', name: 'manual' });
    this.update({ mode: 'manual' });
    return true;
  }

  startRecording(label?: string): void {
    if (this.disposed || this.snapshot.connection.kind !== 'ready' || this.recording.busy ||
        !this.options.sessionStorage) return;
    const wallMs = Date.now();
    const battery = this.controller.powerState;
    const { n, m, pcnt, mask, mask2 } = DEFAULT_STREAMING;
    const maskHex = (value: number) => '0x' + value.toString(16).toUpperCase().padStart(8, '0');
    const model = { modelId: null, modelVersion: null, weightsSha256: null };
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
        room: null,
        config: {
          streaming: { N: n, M: m, pcnt, mask: maskHex(mask), mask2: maskHex(mask2) },
          collision: DEFAULT_COLLISION,
          brainParams: {
            patrolMaxDurationMs: PATROL_MAX_DURATION_MS, mapper: this.liveMap.kind,
            ...(N !== undefined && { slam: { N } }),
          },
        },
        ml: { mapCompleter: model, exploration: { ...model, policy: 'classic' } },
        seed: this.seed,
        label: label?.trim().slice(0, 120) || undefined,
        startedAtMs: wallMs,
      }, performance.now(), wallMs);
      this.log({ k: 'behavior', name: this.snapshot.mode });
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
    const closed = this.recording.stop(reason, performance.now());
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
    if (value) this.log({ k: 'mark', label: value });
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

  private log(event: SessionEvent, atMs?: number): void {
    if (!this.recording.name) return;
    this.recording.append(event, atMs ?? performance.now());
    this.scheduleTelemetry();
  }

  private reportSessionError(cause: unknown): void {
    this.update({ sessionError: cause instanceof Error ? cause.message : String(cause) });
  }

  private scheduleTelemetry(): void {
    if (this.disposed || this.telemetryTimer !== undefined) return;
    this.telemetryTimer = setTimeout(() => {
      this.telemetryTimer = undefined;
      this.update({
        latestSample: this.telemetry.latestSample,
        lastCollision: this.telemetry.lastCollision,
        collisionCount: this.telemetry.collisionCount,
        diagnostics: this.telemetry.diagnostics(),
        recordingEvents: this.recording.snapshot().recordingEvents,
        ...(this.snapshot.connection.kind === 'ready' ? this.liveMapState() : NO_MAP),
      });
    }, TELEMETRY_INTERVAL_MS);
  }

  private liveMapState(): Omit<LiveMapState, 'lastReanchorAtMs'> {
    return {
      pose: this.liveMap.pose,
      mapDelta: this.liveMap.flushDelta() ?? this.snapshot.mapDelta,
      mapPath: this.liveMap.copyPath(),
      mapCollisions: this.liveMap.copyCollisions(),
      mapConfidence: this.liveMap.confidence,
      mapSpread: this.liveMap.spread,
      mapParticles: this.liveMap.copyParticles(),
      slamLost: this.liveMap.lost,
      lastLocalizationEvent: this.liveMap.lastLocalizationEvent,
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
