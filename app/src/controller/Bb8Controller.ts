import {
  ANTI_DOS_BYTES, ANTI_DOS_CHARACTERISTIC, BLE_SERVICE, BYTE_MASK,
  DEFAULT_COLLISION, DEFAULT_LOCATOR, DEFAULT_STREAMING, INACTIVITY_TIMEOUT_SECONDS,
  PacketCollector, RESPONSE_CHARACTERISTIC, ROBOT_SERVICE, TX_POWER, TX_POWER_CHARACTERISTIC,
  WAKE, WAKE_CHARACTERISTIC, WAKE_DELAY_MS,
  MOTION_TIMEOUT_MS, PERSISTENT_OPTION_MOTION_TIMEOUT, TEMPORARY_OPTION_STOP_ON_DISCONNECT,
  buildGetPersistentOptions, buildSetMotionTimeout, buildSetPersistentOptions, buildSetTemporaryOptions, buildSetRotationRate,
  parseOptionFlags,
  buildGetPowerState, buildGetVersions, buildPing, buildSetBackLed, buildSetHeading,
  buildConfigureCollision, buildConfigureLocator, buildEnablePowerNotifications,
  buildSetDataStreaming, buildSetInactivityTimeout, buildSetMainLed,
  fieldsForMasks, parseAsyncMessage, parsePowerState, parseVersions, type AsyncPacket,
  type CollisionConfig, type LocatorConfig, type ProtocolError, type StreamingConfig, type StreamingField,
} from '../protocol';
import { norm360, wrapDeg } from '../shared/angles';
import { err, ok, type Result } from '../shared/result';
import type { BleTransport, DisconnectReason, TransportError } from '../transport/BleTransport';
import { CommandQueue, writeWithin } from './CommandQueue';
import { transitionConnection, type ConnectionEvent } from './connectionMachine';
import {
  systemScheduler, type CollisionEvent, type ConnectionState, type ControllerError, type DiagnosticEvent,
  type PacketTrace, type PowerEvent, type PowerState, type Rgb, type SampleEvent, type Scheduler,
  type TimerHandle, type VersionsInfo,
} from './types';

const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_PING_MS = 30_000; // doc 06
const JOYSTICK_DEAD_ZONE = 0.1; // doc 06
const JOYSTICK_MIN_SPEED = 24; // doc 06
const JOYSTICK_FULL_AT = 0.8; // doc 06: linear, and full speed before the edge of the dial
// doc 06: from rest, aim higher for a moment so BB-8's own ramp gets it rolling sooner. Never above max.
const START_BOOST_MS = 300;
const START_BOOST_FACTOR = 1.6;
const START_BOOST_MIN_EXTRA = 15;
/**
 * doc 06: Set rotation rate for quick turns. 0xFF is 255 × 0.784°/s ≈ 200°/s by [S8]'s units, or the
 * firmware maximum by some readings of the API PDF; [S8] warns it may lose control. UNVERIFIED on BB-8.
 */
const DRIVE_ROTATION_RATE = 0xff;
const DEAD_MAN_MS = 500; // doc 06
// Smaller changes than these are finger tremor. Anything more goes straight to the queue, which keeps
// only the latest roll and spaces the writes: dropping it here would lose where the finger came to rest.
const JOYSTICK_HEADING_STEP = 2;
const JOYSTICK_SPEED_STEP = 2;
const LED_OFF: Rgb = { r: 0, g: 0, b: 0 };
const STREAMING_OFF = { ...DEFAULT_STREAMING, mask: 0, mask2: 0 };
const HEX_BYTES = Array.from({ length: BYTE_MASK + 1 }, (_, byte) => byte.toString(16).padStart(2, '0').toUpperCase());

type Outcome<T> = Result<T, ControllerError>;
type HandshakeStep = Extract<ControllerError, { kind: 'handshake' }>['step'];
type StartupStep = Extract<ControllerError, { kind: 'startup' }>['step'];
type MotionSafetyStep = Extract<DiagnosticEvent, { kind: 'motion-safety' }>['step'];

type Session = {
  queue: CommandQueue;
  fields: readonly StreamingField[];
  unsubscribe?: () => void;
  cancelWakeWait?: () => void;
  idlePing?: TimerHandle;
};

export class Bb8Controller {
  private connection: ConnectionState = { kind: 'idle' };
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly diagnosticListeners = new Set<(event: DiagnosticEvent) => void>();
  private readonly sampleListeners = new Set<(event: SampleEvent) => void>();
  private readonly collisionListeners = new Set<(event: CollisionEvent) => void>();
  private readonly powerListeners = new Set<(event: PowerEvent) => void>();
  private readonly packetListeners = new Set<(trace: PacketTrace) => void>();
  private readonly removeTransportListener: () => void;
  private session?: Session;
  private closing?: Promise<void>;
  private disposed = false;
  private lastHeading = 0;
  private lastJoystickSpeed = 0;
  private joystickTarget = 0;
  private boostUntil = -Infinity;
  private boostTimer?: TimerHandle;
  private deadManDeadline = Infinity;
  private deadManTimer?: TimerHandle;
  private battery?: PowerState;
  private firmware?: VersionsInfo;

  constructor(
    private readonly transport: BleTransport,
    private readonly scheduler: Scheduler = systemScheduler,
  ) {
    this.removeTransportListener = transport.onStateChange(state => {
      if (state.kind !== 'disconnected') return;
      if (this.session || (this.connection.kind === 'disconnected' && state.reason === 'bluetooth-off')) {
        this.clearSession();
        this.transition({ kind: 'disconnect', reason: state.reason });
      }
    });
  }

  get state(): ConnectionState {
    return this.connection;
  }

  get powerState(): PowerState | undefined {
    return this.battery;
  }

  get versions(): VersionsInfo | undefined {
    return this.firmware;
  }

  get headingDeg(): number {
    return this.lastHeading;
  }

  onStateChange(cb: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  onDiagnostic(cb: (event: DiagnosticEvent) => void): () => void {
    this.diagnosticListeners.add(cb);
    return () => this.diagnosticListeners.delete(cb);
  }

  onSample(cb: (event: SampleEvent) => void): () => void {
    this.sampleListeners.add(cb);
    return () => this.sampleListeners.delete(cb);
  }

  onCollision(cb: (event: CollisionEvent) => void): () => void {
    this.collisionListeners.add(cb);
    return () => this.collisionListeners.delete(cb);
  }

  onPower(cb: (event: PowerEvent) => void): () => void {
    this.powerListeners.add(cb);
    return () => this.powerListeners.delete(cb);
  }

  onPacketTrace(cb: (trace: PacketTrace) => void): () => void {
    this.packetListeners.add(cb);
    return () => this.packetListeners.delete(cb);
  }

  async connect(deviceId: string): Promise<Outcome<void>> {
    if (this.disposed || this.closing || this.session) return this.notReady();

    const queue = new CommandQueue(this.transport, this.scheduler, error => {
      this.reportError(error);
      this.stopAndReport();
    }, () => this.scheduler.now() < this.deadManDeadline,
    (bytes, atMs) => this.tracePacket('tx', bytes, atMs),
    () => {
      if (this.session === session) void this.close('timeout', false);
    });
    const session: Session = { queue, fields: fieldsForMasks(DEFAULT_STREAMING.mask, DEFAULT_STREAMING.mask2) };
    this.session = session;
    this.lastHeading = 0;
    this.transition({ kind: 'connect', deviceId });
    if (!this.isCurrent(session)) return this.notReady();

    const link = await this.transport.connect(deviceId, { timeoutMs: CONNECT_TIMEOUT_MS });
    if (!link.ok) {
      const reason = link.error.kind === 'timeout' ? 'timeout'
        : link.error.kind === 'bluetooth-off' ? 'bluetooth-off' : 'error';
      return this.failConnection(session, { kind: 'transport', cause: link.error }, reason);
    }
    if (!this.isCurrent(session)) return this.notReady();
    this.transition({ kind: 'advance' });

    const handshake = await this.handshake(session);
    if (!handshake.ok) return this.failConnection(session, handshake.error);
    if (!this.isCurrent(session)) return this.notReady();
    this.transition({ kind: 'advance' });

    const versions = await this.retryStartup(session, 'getVersions', async () =>
      this.parse(await queue.enqueue(buildGetVersions), parseVersions));
    if (!versions.ok) return this.failConnection(session, versions.error);

    const power = await this.retryStartup(session, 'getPowerState', async () =>
      this.parse(await queue.enqueue(buildGetPowerState), parsePowerState));
    if (!power.ok) return this.failConnection(session, power.error);
    if (!this.isCurrent(session)) return this.notReady();
    this.firmware = versions.value;
    this.battery = power.value;

    const setup = [
      ['setInactivityTimeout', (seq: number) => buildSetInactivityTimeout(seq, INACTIVITY_TIMEOUT_SECONDS)],
      // Wherever BB-8 faces now is heading 0, even if it stayed awake, turned, since the last connection.
      // Before the locator reset, so the map and the headings start out agreeing.
      ['setHeading', (seq: number) => buildSetHeading(seq, 0)],
      ['resetLocator', (seq: number) => buildConfigureLocator(seq, DEFAULT_LOCATOR)],
      ['configureCollisions', (seq: number) => buildConfigureCollision(seq, DEFAULT_COLLISION)],
      ['enablePowerNotifications', (seq: number) => buildEnablePowerNotifications(seq, true)],
      ['configureStreaming', (seq: number) => buildSetDataStreaming(seq, DEFAULT_STREAMING)],
    ] as const;
    for (const [step, build] of setup) {
      const result = await this.retryStartup(session, step, () => queue.enqueue(build));
      if (!result.ok) return this.failConnection(session, result.error);
      if (step === 'setInactivityTimeout') await this.configureMotionSafety(session);
    }

    // Quicker turns toward a new heading (doc 06 §Joystick). Best effort, like motion safety.
    const rotation = await queue.enqueue(seq => buildSetRotationRate(seq, DRIVE_ROTATION_RATE));
    if (!rotation.ok && this.isCurrent(session)) {
      this.diagnose({ kind: 'drive-tuning', step: 'setRotationRate', error: rotation.error, receivedAtMs: this.scheduler.now() });
    }

    if (!this.isCurrent(session)) return this.notReady();
    session.idlePing = this.scheduler.setInterval(() => {
      if (this.readyQueue() === queue && !queue.moving) this.ping(queue);
    }, IDLE_PING_MS);
    this.transition({ kind: 'advance' });
    return ok(undefined);
  }

  /**
   * Lets the robot stop by itself when the app hangs or the link drops (doc 04 §10 step 4b, D6).
   * Best effort: the robot may refuse a step, which is logged and does not fail the connection.
   */
  private async configureMotionSafety(session: Session): Promise<void> {
    const { queue } = session;
    const step = async <T>(name: MotionSafetyStep, result: Promise<Outcome<T>>): Promise<Outcome<T>> => {
      const outcome = await result;
      if (!outcome.ok && this.isCurrent(session)) {
        this.diagnose({ kind: 'motion-safety', step: name, error: outcome.error, receivedAtMs: this.scheduler.now() });
      }
      return outcome;
    };

    await step('stopOnDisconnect', queue.enqueue(seq => buildSetTemporaryOptions(seq, TEMPORARY_OPTION_STOP_ON_DISCONNECT)));
    if (!this.isCurrent(session)) return;
    const options = await step('getPersistentOptions',
      queue.enqueue(buildGetPersistentOptions).then(packet => this.parse(packet, parseOptionFlags)));
    if (!this.isCurrent(session)) return;
    if (options.ok && (options.value & PERSISTENT_OPTION_MOTION_TIMEOUT) === 0) {
      // Writes the robot's config block, so only when the bit is clear: once per robot, not per connection.
      const flags = (options.value | PERSISTENT_OPTION_MOTION_TIMEOUT) >>> 0;
      await step('enableMotionTimeout', queue.enqueue(seq => buildSetPersistentOptions(seq, flags)));
      if (!this.isCurrent(session)) return;
    }
    // Sent even when the bit could not be read or set: harmless if motion timeouts are off.
    await step('setMotionTimeout', queue.enqueue(seq => buildSetMotionTimeout(seq, MOTION_TIMEOUT_MS)));
  }

  private async handshake(session: Session): Promise<Outcome<void>> {
    const handshakeWrite = async (step: HandshakeStep, characteristic: string, data: Uint8Array) => {
      if (!this.isCurrent(session)) return this.notReady();
      this.tracePacket('tx', data, this.scheduler.now());
      const result = await writeWithin(this.transport, this.scheduler, BLE_SERVICE, characteristic, data, { withResponse: true });
      return result.ok ? result : this.handshakeError(step, result.error);
    };

    const antiDos = await handshakeWrite('antiDos', ANTI_DOS_CHARACTERISTIC, Uint8Array.from(ANTI_DOS_BYTES));
    if (!antiDos.ok) return antiDos;
    const txPower = await handshakeWrite('txPower', TX_POWER_CHARACTERISTIC, Uint8Array.of(TX_POWER));
    if (!txPower.ok) return txPower;
    if (!this.isCurrent(session)) return this.notReady();

    let notificationRtt: number | undefined;
    let notificationAsync: AsyncPacket[] | undefined;
    const collector = new PacketCollector(packet => {
      if (this.session !== session) return;
      if (packet.kind === 'response') {
        const rtt = session.queue.receive(packet);
        if (rtt !== undefined) notificationRtt = rtt;
        else if (!this.closing) {
          this.diagnose({ kind: 'unexpected-response', seq: packet.seq, receivedAtMs: this.scheduler.now() });
        }
      } else if (!this.closing) {
        (notificationAsync ??= []).push(packet);
      }
    }, event => this.diagnose({ ...event, receivedAtMs: this.scheduler.now() }));

    const subscription = await this.transport.subscribe(ROBOT_SERVICE, RESPONSE_CHARACTERISTIC, data => {
      if (this.session !== session) return;
      const atMs = this.scheduler.now();
      notificationRtt = undefined;
      collector.push(data);
      // Publish arrival bytes before decoded events can trigger another write.
      const messages = notificationAsync;
      notificationAsync = undefined;
      this.tracePacket('rx', data, atMs, notificationRtt);
      if (messages) for (const packet of messages) {
        if (!this.isCurrent(session)) break;
        this.handleAsync(session, packet, atMs);
      }
    });
    if (!subscription.ok) return this.handshakeError('subscribe', subscription.error);
    if (!this.isCurrent(session)) {
      subscription.value();
      return this.notReady();
    }
    session.unsubscribe = subscription.value;

    const wake = await handshakeWrite('wake', WAKE_CHARACTERISTIC, Uint8Array.of(WAKE));
    if (!wake.ok) return wake;
    if (!this.isCurrent(session)) return this.notReady();

    await new Promise<void>(resolve => {
      const timer = this.scheduler.setTimeout(resolve, WAKE_DELAY_MS);
      session.cancelWakeWait = () => {
        this.scheduler.clearTimeout(timer);
        resolve();
      };
    });
    session.cancelWakeWait = undefined;
    if (!this.isCurrent(session)) return this.notReady();

    let ping = await session.queue.enqueue(buildPing);
    if (!ping.ok && ping.error.kind === 'timeout' && this.isCurrent(session)) {
      ping = await session.queue.enqueue(buildPing);
    }
    return ping.ok ? ok(undefined) : ping;
  }

  private handleAsync(session: Session, packet: AsyncPacket, receivedAtMs: number): void {
    const parsed = parseAsyncMessage(packet, session.fields);
    if (!parsed.ok) {
      this.diagnose({ kind: 'invalid-async', id: packet.id, cause: parsed.error, receivedAtMs });
      return;
    }
    const message = parsed.value;
    switch (message?.kind) {
      case 'sample':
        for (const cb of this.sampleListeners) cb({ sample: message.sample, receivedAtMs });
        break;
      case 'collision':
        for (const cb of this.collisionListeners) cb({ ...message.collision, receivedAtMs });
        break;
      case 'power':
        if (this.battery) this.battery = { ...this.battery, state: message.state };
        for (const cb of this.powerListeners) cb({ state: message.state, voltage: this.battery?.voltage ?? null, receivedAtMs });
        break;
      case 'will-sleep':
        if (this.connection.kind === 'ready') this.ping(session.queue);
        break;
      case 'did-sleep':
        void this.close('remote', false);
        break;
    }
  }

  private async retryStartup<T>(
    session: Session, step: StartupStep, command: () => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    if (!this.isCurrent(session)) return this.notReady();
    let result = await command();
    if (!result.ok && this.isCurrent(session)) result = await command();
    return result.ok ? result : err({ kind: 'startup', step, cause: result.error });
  }

  private parse<T>(
    packet: Outcome<Uint8Array>, parse: (data: Uint8Array) => Result<T, ProtocolError>,
  ): Outcome<T> {
    if (!packet.ok) return packet;
    const parsed = parse(packet.value);
    return parsed.ok ? parsed : err({ kind: 'protocol', cause: parsed.error });
  }

  private handshakeError(step: HandshakeStep, cause: TransportError): Outcome<never> {
    return err({ kind: 'handshake', step, cause });
  }

  private async failConnection(
    session: Session, error: ControllerError, reason: DisconnectReason = 'error',
  ): Promise<Outcome<never>> {
    if (this.isCurrent(session)) await this.close(reason, false);
    return err(error);
  }

  private isCurrent(session: Session): boolean {
    return !this.closing && this.session === session;
  }

  private readyQueue(): CommandQueue | undefined {
    return !this.closing && this.connection.kind === 'ready' ? this.session?.queue : undefined;
  }

  private notReady(): Outcome<never> {
    return err({ kind: 'not-ready', state: this.connection.kind });
  }

  roll(speed: number, headingDeg: number): void {
    const queue = this.readyQueue();
    if (!queue || !Number.isFinite(speed) || !Number.isFinite(headingDeg)) return;
    const value = Math.min(255, Math.max(0, Math.round(speed)));
    if (value === 0) {
      this.stopAndReport();
      return;
    }
    this.clearJoystick();
    this.lastHeading = norm360(Math.round(headingDeg));
    queue.roll(value, this.lastHeading);
  }

  /**
   * `frameDeg` is the heading that pushing the stick straight up means. Returns what BB-8 is now
   * commanded to do: `hold` is the roll already sent.
   */
  driveJoystick(x: number, y: number, maxSpeed: number, frameDeg = 0) {
    const queue = this.readyQueue();
    if (!queue) return;
    const radius = Number.isFinite(x) && Number.isFinite(y) ? Math.min(1, Math.hypot(x, y)) : 0;
    const clampedMax = Number.isFinite(maxSpeed) ? Math.min(BYTE_MASK, Math.max(0, maxSpeed)) : 0;
    const minSpeed = Math.min(clampedMax, JOYSTICK_MIN_SPEED);
    const push = Math.min(1, (radius - JOYSTICK_DEAD_ZONE) / (JOYSTICK_FULL_AT - JOYSTICK_DEAD_ZONE));
    const target = radius > JOYSTICK_DEAD_ZONE
      ? Math.round(minSpeed + (clampedMax - minSpeed) * push)
      : 0;
    if (target === 0) {
      if (!queue.moving) return;
      this.stopAndReport();
      return { kind: 'stop', speed: 0 } as const;
    }

    const now = this.scheduler.now();
    if (this.lastJoystickSpeed === 0 && !queue.moving) this.startBoost(now);
    this.joystickTarget = target;
    const speed = now < this.boostUntil
      ? Math.min(clampedMax, Math.max(target + START_BOOST_MIN_EXTRA, Math.round(target * START_BOOST_FACTOR)))
      : target;
    this.deadManDeadline = now + DEAD_MAN_MS;
    if (this.deadManTimer === undefined) {
      this.deadManTimer = this.scheduler.setTimeout(this.checkDeadMan, DEAD_MAN_MS);
    }

    const heading = norm360(Math.round(Math.atan2(x, y) * 180 / Math.PI + frameDeg));
    if (this.lastJoystickSpeed !== 0) {
      const headingChange = Math.abs(wrapDeg(heading - this.lastHeading));
      const speedChange = Math.abs(speed - this.lastJoystickSpeed);
      if (headingChange <= JOYSTICK_HEADING_STEP && speedChange <= JOYSTICK_SPEED_STEP) {
        return { kind: 'hold', speed: this.lastJoystickSpeed } as const;
      }
    }

    this.lastJoystickSpeed = speed;
    this.lastHeading = heading;
    queue.roll(speed, heading);
    return { kind: 'roll', speed, heading } as const;
  }

  private startBoost(now: number): void {
    this.boostUntil = now + START_BOOST_MS;
    if (this.boostTimer !== undefined) this.scheduler.clearTimeout(this.boostTimer);
    this.boostTimer = this.scheduler.setTimeout(() => {
      this.boostTimer = undefined;
      // Settle on what the finger asks for, even if it has not moved since.
      const queue = this.readyQueue();
      if (!queue || this.lastJoystickSpeed === 0 || this.lastJoystickSpeed === this.joystickTarget) return;
      this.lastJoystickSpeed = this.joystickTarget;
      queue.roll(this.joystickTarget, this.lastHeading);
    }, START_BOOST_MS);
  }

  private readonly checkDeadMan = (): void => {
    this.deadManTimer = undefined;
    const remaining = this.deadManDeadline - this.scheduler.now();
    if (remaining <= 0) this.stopAndReport();
    else if (Number.isFinite(remaining)) this.deadManTimer = this.scheduler.setTimeout(this.checkDeadMan, remaining);
  };

  private clearJoystick(): void {
    if (this.deadManTimer !== undefined) this.scheduler.clearTimeout(this.deadManTimer);
    this.deadManTimer = undefined;
    this.deadManDeadline = Infinity;
    this.lastJoystickSpeed = 0;
    this.joystickTarget = 0;
    this.boostUntil = -Infinity;
    if (this.boostTimer !== undefined) this.scheduler.clearTimeout(this.boostTimer);
    this.boostTimer = undefined;
  }

  private stopAndReport(): void {
    void this.stop().then(result => {
      if (!result.ok && result.error.kind !== 'not-ready') this.reportError(result.error);
    });
  }

  async stop(): Promise<Outcome<void>> {
    const queue = this.readyQueue();
    if (!queue) return this.notReady();
    this.clearJoystick();
    const result = await queue.stop(this.lastHeading);
    return result.ok ? ok(undefined) : result;
  }

  async setMainLed(rgb: Rgb): Promise<Outcome<void>> {
    return this.sendSetting(this.readyQueue(), seq => buildSetMainLed(seq, rgb));
  }

  async setBackLed(brightness: number): Promise<Outcome<void>> {
    return this.sendSetting(this.readyQueue(), seq => buildSetBackLed(seq, brightness));
  }

  async beginAim(): Promise<Outcome<void>> {
    const queue = this.readyQueue();
    if (!queue) return this.notReady();
    const stopped = await this.stop();
    if (!stopped.ok) return stopped;
    const main = await this.sendSetting(queue, seq => buildSetMainLed(seq, LED_OFF));
    if (!main.ok) return main;
    return this.sendSetting(queue, seq => buildSetBackLed(seq, BYTE_MASK));
  }

  aimHeading(headingDeg: number): void {
    this.rotateInPlace(headingDeg);
  }

  rotateInPlace(headingDeg: number): void {
    const queue = this.readyQueue();
    if (!queue || !Number.isFinite(headingDeg)) return;
    this.clearJoystick();
    this.lastHeading = norm360(Math.round(headingDeg));
    queue.roll(0, this.lastHeading);
  }

  /** Leaves heading 0 alone: redefining it here would turn the map under the robot (doc 06). */
  async endAim(restoreLed?: Rgb | null, restoreBackLed = 0): Promise<Outcome<void>> {
    const queue = this.readyQueue();
    if (!queue) return this.notReady();
    const stopped = await this.stop();
    const back = await this.sendSetting(queue, seq => buildSetBackLed(seq, restoreBackLed));
    const main = restoreLed ? await this.sendSetting(queue, seq => buildSetMainLed(seq, restoreLed)) : ok(undefined);
    return !stopped.ok ? stopped : !back.ok ? back : main;
  }

  private async sendSetting(
    queue: CommandQueue | undefined, build: (seq: number) => Result<Uint8Array, ProtocolError>,
  ): Promise<Outcome<void>> {
    if (!queue || this.readyQueue() !== queue) return this.notReady();
    const result = await queue.enqueue(build);
    return result.ok ? ok(undefined) : result;
  }

  async configureStreaming(config: StreamingConfig = DEFAULT_STREAMING): Promise<Outcome<void>> {
    const session = this.session;
    if (!session || this.readyQueue() !== session.queue) return this.notReady();
    if (config.m !== 1) return err({ kind: 'protocol', cause: { kind: 'invalid-parameter', field: 'm', value: config.m } });
    const fields = fieldsForMasks(config.mask, config.mask2);
    const result = await this.sendSetting(session.queue, seq => buildSetDataStreaming(seq, config));
    if (result.ok) session.fields = fields;
    return result;
  }

  configureCollisions(config: CollisionConfig = DEFAULT_COLLISION): Promise<Outcome<void>> {
    return this.sendSetting(this.readyQueue(), seq => buildConfigureCollision(seq, config));
  }

  resetLocator(config: LocatorConfig = DEFAULT_LOCATOR): Promise<Outcome<void>> {
    return this.sendSetting(this.readyQueue(), seq => buildConfigureLocator(seq, config));
  }

  enablePowerNotifications(enabled = true): Promise<Outcome<void>> {
    return this.sendSetting(this.readyQueue(), seq => buildEnablePowerNotifications(seq, enabled));
  }

  async getPowerState(): Promise<Outcome<PowerState>> {
    const queue = this.readyQueue();
    if (!queue) return this.notReady();
    const power = this.parse(await queue.enqueue(buildGetPowerState), parsePowerState);
    if (power.ok && this.readyQueue() === queue) this.battery = power.value;
    return power;
  }

  private ping(queue: CommandQueue): void {
    void queue.enqueue(buildPing).then(result => {
      if (!result.ok && this.readyQueue() === queue) this.reportError(result.error);
    });
  }

  disconnect(): Promise<void> {
    return this.close('user', this.connection.kind === 'ready');
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.disconnect();
    this.removeTransportListener();
    this.stateListeners.clear();
    this.diagnosticListeners.clear();
    this.sampleListeners.clear();
    this.collisionListeners.clear();
    this.powerListeners.clear();
    this.packetListeners.clear();
  }

  private close(reason: DisconnectReason, stop: boolean): Promise<void> {
    if (this.closing) return this.closing;
    const session = this.session;
    if (!session) return Promise.resolve();

    this.clearJoystick();
    // Queue STOP synchronously, before any pending roll can claim the next write.
    const stopped = stop ? session.queue.stop(this.lastHeading, seq => buildSetDataStreaming(seq, STREAMING_OFF)) : undefined;
    if (!stop) this.clearSession();
    this.closing = Promise.resolve().then(async () => {
      try {
        const result = await stopped;
        if (result && !result.ok && result.error.kind !== 'not-ready') this.reportError(result.error);
        if (!stop || this.session === session) {
          if (stop) this.clearSession();
          await this.transport.disconnect();
        }
      } finally {
        this.closing = undefined;
        if (this.connection.kind !== 'disconnected') this.transition({ kind: 'disconnect', reason });
      }
    });
    return this.closing;
  }

  private clearSession(): void {
    const session = this.session;
    this.session = undefined;
    this.clearJoystick();
    this.battery = undefined;
    this.firmware = undefined;
    if (session?.idlePing !== undefined) this.scheduler.clearInterval(session.idlePing);
    session?.cancelWakeWait?.();
    session?.queue.close();
    session?.unsubscribe?.();
  }

  private transition(event: ConnectionEvent): void {
    const next = transitionConnection(this.connection, event);
    if (this.connection === next) return;
    this.connection = next;
    for (const listener of this.stateListeners) listener(next);
  }

  private reportError(error: ControllerError): void {
    this.diagnose({ kind: 'command-error', error, receivedAtMs: this.scheduler.now() });
  }

  private tracePacket(dir: PacketTrace['dir'], bytes: Uint8Array, atMs: number, rttMs?: number): void {
    if (this.packetListeners.size === 0) return;
    // Hex is built only when someone reads it (Diagnostics open or a recording), not for every packet.
    const trace: PacketTrace = new LazyPacketTrace(dir, bytes.slice(), atMs, rttMs);
    for (const cb of this.packetListeners) cb(trace);
  }

  private diagnose(event: DiagnosticEvent): void {
    for (const listener of this.diagnosticListeners) listener(event);
  }
}

class LazyPacketTrace implements PacketTrace {
  private text: string | undefined;

  constructor(
    readonly dir: PacketTrace['dir'],
    private readonly bytes: Uint8Array,
    readonly atMs: number,
    readonly rttMs?: number,
  ) {}

  get hex(): string {
    if (this.text === undefined) {
      let hex = '';
      for (const byte of this.bytes) hex += (hex ? ' ' : '') + HEX_BYTES[byte]!;
      this.text = hex;
    }
    return this.text;
  }
}
