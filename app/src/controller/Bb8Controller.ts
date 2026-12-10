import {
  ANTI_DOS_BYTES, ANTI_DOS_CHARACTERISTIC, ASYNC_DID_SLEEP, ASYNC_WILL_SLEEP, BLE_SERVICE,
  BYTE_MASK, CMD_SAFE_INTERVAL_MS, INACTIVITY_TIMEOUT_SECONDS,
  PacketCollector, RESPONSE_CHARACTERISTIC, ROBOT_SERVICE, TX_POWER, TX_POWER_CHARACTERISTIC,
  WAKE, WAKE_CHARACTERISTIC, WAKE_DELAY_MS,
  buildGetPowerState, buildGetVersions, buildPing, buildSetBackLed, buildSetHeading,
  buildSetInactivityTimeout, buildSetMainLed,
  parsePowerState, parseVersions, type ProtocolError,
} from '../protocol';
import { norm360, wrapDeg } from '../shared/angles';
import { err, ok, type Result } from '../shared/result';
import type { BleTransport, DisconnectReason, TransportError } from '../transport/BleTransport';
import { CommandQueue } from './CommandQueue';
import { transitionConnection, type ConnectionEvent } from './connectionMachine';
import {
  systemScheduler, type ConnectionState, type ControllerError, type DiagnosticEvent, type PowerState,
  type Rgb, type Scheduler, type TimerHandle, type VersionsInfo,
} from './types';

const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_PING_MS = 30_000; // doc 06
const JOYSTICK_DEAD_ZONE = 0.1; // doc 06
const JOYSTICK_MIN_SPEED = 34;
const JOYSTICK_CURVE_EXPONENT = 1.35;
const DEAD_MAN_MS = 500; // doc 06
const LED_OFF: Rgb = { r: 0, g: 0, b: 0 };

type Outcome<T> = Result<T, ControllerError>;
type HandshakeStep = Extract<ControllerError, { kind: 'handshake' }>['step'];
type StartupStep = Extract<ControllerError, { kind: 'startup' }>['step'];

type Session = {
  queue: CommandQueue;
  unsubscribe?: () => void;
  cancelWakeWait?: () => void;
  idlePing?: TimerHandle;
};

export class Bb8Controller {
  private connection: ConnectionState = { kind: 'idle' };
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly diagnosticListeners = new Set<(event: DiagnosticEvent) => void>();
  private readonly removeTransportListener: () => void;
  private session?: Session;
  private closing?: Promise<void>;
  private disposed = false;
  private lastHeading = 0;
  private lastJoystickSpeed = 0;
  private lastJoystickSentAt = -Infinity;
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

  async connect(deviceId: string): Promise<Outcome<void>> {
    if (this.disposed || this.closing || this.session) return this.notReady();

    const queue = new CommandQueue(this.transport, this.scheduler, error => {
      this.reportError(error);
      this.stopAndReport();
    }, () => this.scheduler.now() < this.deadManDeadline);
    const session: Session = { queue };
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

    const timeout = await this.retryStartup(session, 'setInactivityTimeout', () =>
      queue.enqueue(seq => buildSetInactivityTimeout(seq, INACTIVITY_TIMEOUT_SECONDS)));
    if (!timeout.ok) return this.failConnection(session, timeout.error);

    if (!this.isCurrent(session)) return this.notReady();
    this.firmware = versions.value;
    this.battery = power.value;
    session.idlePing = this.scheduler.setInterval(() => {
      if (this.readyQueue() === queue && !queue.moving) this.ping(queue);
    }, IDLE_PING_MS);
    this.transition({ kind: 'advance' });
    return ok(undefined);
  }

  private async handshake(session: Session): Promise<Outcome<void>> {
    const handshakeWrite = async (step: HandshakeStep, characteristic: string, data: Uint8Array) => {
      if (!this.isCurrent(session)) return this.notReady();
      const result = await this.transport.write(BLE_SERVICE, characteristic, data, { withResponse: true });
      return result.ok ? result : this.handshakeError(step, result.error);
    };

    const antiDos = await handshakeWrite('antiDos', ANTI_DOS_CHARACTERISTIC, Uint8Array.from(ANTI_DOS_BYTES));
    if (!antiDos.ok) return antiDos;
    const txPower = await handshakeWrite('txPower', TX_POWER_CHARACTERISTIC, Uint8Array.of(TX_POWER));
    if (!txPower.ok) return txPower;
    if (!this.isCurrent(session)) return this.notReady();

    const collector = new PacketCollector(packet => {
      if (!this.isCurrent(session)) return;
      if (packet.kind === 'response') {
        if (!session.queue.receive(packet)) {
          this.diagnose({ kind: 'unexpected-response', seq: packet.seq, receivedAtMs: this.scheduler.now() });
        }
      } else if (packet.id === ASYNC_DID_SLEEP) {
        void this.close('remote', false);
      } else if (packet.id === ASYNC_WILL_SLEEP && this.connection.kind === 'ready') {
        this.ping(session.queue);
      }
    }, event => this.diagnose({ ...event, receivedAtMs: this.scheduler.now() }));

    const subscription = await this.transport.subscribe(
      ROBOT_SERVICE, RESPONSE_CHARACTERISTIC, data => collector.push(data),
    );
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

  driveJoystick(x: number, y: number, maxSpeed: number): void {
    const queue = this.readyQueue();
    if (!queue) return;
    const radius = Number.isFinite(x) && Number.isFinite(y) ? Math.min(1, Math.hypot(x, y)) : 0;
    const clampedMax = Number.isFinite(maxSpeed) ? Math.min(BYTE_MASK, Math.max(0, maxSpeed)) : 0;
    const minSpeed = Math.min(clampedMax, JOYSTICK_MIN_SPEED);
    const speed = radius > JOYSTICK_DEAD_ZONE
      ? Math.round(minSpeed + (clampedMax - minSpeed) *
        Math.pow((radius - JOYSTICK_DEAD_ZONE) / (1 - JOYSTICK_DEAD_ZONE), JOYSTICK_CURVE_EXPONENT))
      : 0;
    if (speed === 0) {
      if (queue.moving) this.stopAndReport();
      return;
    }

    const now = this.scheduler.now();
    this.deadManDeadline = now + DEAD_MAN_MS;
    if (this.deadManTimer === undefined) {
      this.deadManTimer = this.scheduler.setTimeout(this.checkDeadMan, DEAD_MAN_MS);
    }

    const heading = norm360(Math.round(Math.atan2(x, y) * 180 / Math.PI));
    if (this.lastJoystickSpeed !== 0) {
      const headingChange = Math.abs(wrapDeg(heading - this.lastHeading));
      const speedChange = Math.abs(speed - this.lastJoystickSpeed);
      if (headingChange <= 3 && speedChange <= 5) return;
      if (now - this.lastJoystickSentAt < CMD_SAFE_INTERVAL_MS && headingChange < 12 && speedChange < 20) return;
    }

    this.lastJoystickSentAt = now;
    this.lastJoystickSpeed = speed;
    this.lastHeading = heading;
    queue.roll(speed, heading);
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
    const queue = this.readyQueue();
    if (!queue || !Number.isFinite(headingDeg)) return;
    this.clearJoystick();
    this.lastHeading = norm360(Math.round(headingDeg));
    queue.roll(0, this.lastHeading);
  }

  async endAim(confirm: boolean, restoreLed?: Rgb | null): Promise<Outcome<void>> {
    const queue = this.readyQueue();
    if (!queue) return this.notReady();
    const stopped = await this.stop();
    const aim = stopped.ok && confirm ? await this.sendSetting(queue, seq => buildSetHeading(seq, 0)) : stopped;
    if (confirm && aim.ok && this.readyQueue() === queue) this.lastHeading = 0;

    const back = await this.sendSetting(queue, seq => buildSetBackLed(seq, 0));
    const main = restoreLed ? await this.sendSetting(queue, seq => buildSetMainLed(seq, restoreLed)) : ok(undefined);
    return !aim.ok ? aim : !back.ok ? back : main;
  }

  private async sendSetting(
    queue: CommandQueue | undefined, build: (seq: number) => Result<Uint8Array, ProtocolError>,
  ): Promise<Outcome<void>> {
    if (!queue || this.readyQueue() !== queue) return this.notReady();
    const result = await queue.enqueue(build);
    return result.ok ? ok(undefined) : result;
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
  }

  private close(reason: DisconnectReason, stop: boolean): Promise<void> {
    if (this.closing) return this.closing;
    const session = this.session;
    if (!session) return Promise.resolve();

    this.clearJoystick();
    // Queue STOP synchronously, before any pending roll can claim the next write.
    const stopped = stop ? session.queue.stop(this.lastHeading) : undefined;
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

  private diagnose(event: DiagnosticEvent): void {
    for (const listener of this.diagnosticListeners) listener(event);
  }
}
