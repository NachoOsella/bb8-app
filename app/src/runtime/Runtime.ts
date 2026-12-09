import { Bb8Controller, type ConnectionState, type ControllerError, type PowerState, type Rgb } from '../controller';
import { NAME_PREFIX } from '../protocol';
import type { BleTransport, DeviceInfo } from '../transport/BleTransport';

const SCAN_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_SPEED = 60;
const BLUETOOTH_OFF: ControllerError = { kind: 'transport', cause: { kind: 'bluetooth-off' } };

export type RuntimeSnapshot = Readonly<{
  bluetoothReady: boolean;
  scanning: boolean;
  devices: readonly DeviceInfo[];
  connection: ConnectionState;
  connectedDevice: DeviceInfo | null;
  battery: PowerState | null;
  ledColor: Rgb | null;
  maxSpeed: number;
  lastError: ControllerError | null;
}>;

export class Runtime {
  private readonly controller: Bb8Controller;
  private readonly listeners = new Set<() => void>();
  private readonly removeTransportListener: () => void;
  private readonly lifetimeCleanup?: () => void;
  private scanRequest?: symbol;
  private stoppingScan?: Promise<void>;
  private connectRequest?: symbol;
  private disposed = false;
  private ledRequest = 0;
  private ledApplied = 0;
  private snapshot: RuntimeSnapshot = {
    bluetoothReady: false,
    scanning: false,
    devices: [],
    connection: { kind: 'idle' },
    connectedDevice: null,
    battery: null,
    ledColor: null,
    maxSpeed: DEFAULT_MAX_SPEED,
    lastError: null,
  };

  constructor(
    private readonly transport: BleTransport,
    bindBackground?: (onBackground: () => void) => () => void,
  ) {
    this.controller = new Bb8Controller(transport);
    this.controller.onStateChange(connection => {
      if (connection.kind === 'ready') {
        const id = connection.deviceId;
        this.update({
          connection,
          connectedDevice: this.snapshot.devices.find(device => device.id === id)
            ?? { id, name: null, rssi: null },
          battery: this.controller.powerState ?? null,
        });
      } else {
        this.update({ connection, connectedDevice: null, battery: null, ledColor: null });
      }
    });
    this.controller.onDiagnostic(event => {
      if (event.kind === 'command-error') this.report(event.error);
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
    await this.controller.disconnect();
  }

  setJoystick(x: number, y: number): void {
    if (!this.disposed) this.controller.driveJoystick(x, y, this.snapshot.maxSpeed);
  }

  releaseJoystick(): Promise<void> {
    return this.emergencyStop();
  }

  async emergencyStop(): Promise<void> {
    if (this.disposed || this.controller.state.kind !== 'ready') return;
    const result = await this.controller.stop();
    if (!result.ok && result.error.kind !== 'not-ready') this.report(result.error);
  }

  async setMainLed(rgb: Rgb): Promise<void> {
    if (this.disposed) return;
    const request = ++this.ledRequest;
    const connection = this.controller.state;
    const color = { ...rgb };
    const result = await this.controller.setMainLed(color);
    if (this.controller.state !== connection) return;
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
    this.update({ maxSpeed });
    if (maxSpeed === 0) void this.emergencyStop();
  }

  clearError(): void {
    this.update({ lastError: null });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.connectRequest = undefined;
    this.lifetimeCleanup?.();
    this.removeTransportListener();
    this.listeners.clear();
    await Promise.all([this.stopScan(), this.controller.dispose()]);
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

  private report(error: ControllerError): void {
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
