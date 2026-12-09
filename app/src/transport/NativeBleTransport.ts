import { PermissionsAndroid, Platform } from 'react-native';
import BleManager, { BleState, ConnectionPriority } from 'react-native-ble-manager';
import { err, ok, type Result } from '../shared/result';
import type { BleTransport, DeviceInfo, DisconnectReason, TransportError, TransportState } from './BleTransport';

const DEFAULT_ATT_MTU = 23;

type Link = { id: string; connected: boolean; end: (reason: DisconnectReason) => void };

function nativeError(operation: string, cause: unknown): TransportError {
  return { kind: 'native', operation, message: cause instanceof Error ? cause.message : String(cause) };
}

export class NativeBleTransport implements BleTransport {
  private readonly listeners = new Set<(state: TransportState) => void>();
  private removeBluetoothListener?: () => void;
  private scanCleanup?: () => void;
  private scanStop?: Promise<void>;
  private link?: Link;
  private closing?: Promise<void>;
  private effectiveMtu = DEFAULT_ATT_MTU;

  get mtu(): number {
    return this.effectiveMtu;
  }

  async ensureReady(): Promise<Result<void, TransportError>> {
    try {
      if (Platform.OS === 'android') {
        const { PERMISSIONS, RESULTS } = PermissionsAndroid;
        const permissions = Platform.Version >= 31
          ? [PERMISSIONS.BLUETOOTH_SCAN, PERMISSIONS.BLUETOOTH_CONNECT]
          : [PERMISSIONS.ACCESS_FINE_LOCATION];
        const grants = await PermissionsAndroid.requestMultiple(permissions);
        if (permissions.some(permission => grants[permission] !== RESULTS.GRANTED)) {
          return err({ kind: 'permission-denied' });
        }
      }
      await BleManager.start();
      const state = await BleManager.checkState();
      return state === BleState.On ? ok(undefined) : err({ kind: 'bluetooth-off' });
    } catch (cause) {
      return err(nativeError('ensureReady', cause));
    }
  }

  async scan(
    { namePrefixes, timeoutMs }: { namePrefixes: string[]; timeoutMs: number },
    onDevice: (device: DeviceInfo) => void,
  ): Promise<Result<void, TransportError>> {
    if (this.scanCleanup || this.scanStop || this.link || this.closing) return err({ kind: 'busy' });
    const discovered = BleManager.onDiscoverPeripheral(({ name, advertising, id, rssi }) => {
      const advertisedName = advertising?.localName || name;
      if (advertisedName && namePrefixes.some(prefix => advertisedName.startsWith(prefix))) {
        onDevice({ id, name: advertisedName, rssi: rssi ?? null });
      }
    });
    const stopped = BleManager.onStopScan(() => this.finishScan());
    const cleanup = () => {
      discovered.remove();
      stopped.remove();
    };
    this.scanCleanup = cleanup;

    try {
      const started = BleManager.scan({ seconds: Math.max(1, Math.ceil(timeoutMs / 1000)) });
      this.emit({ kind: 'scanning' });
      await started;
      return ok(undefined);
    } catch (cause) {
      if (this.scanCleanup === cleanup) this.finishScan();
      return err(nativeError('scan', cause));
    }
  }

  async stopScan(): Promise<void> {
    if (this.scanStop) return this.scanStop;
    if (!this.scanCleanup) return;

    this.scanStop = BleManager.stopScan().catch(() => undefined);
    await this.scanStop;
    this.scanStop = undefined;
    this.finishScan();
  }

  private finishScan(): void {
    if (!this.scanCleanup) return;
    this.scanCleanup();
    this.scanCleanup = undefined;
    this.emit({ kind: 'idle' });
  }

  async connect(deviceId: string, { timeoutMs }: { timeoutMs: number }): Promise<Result<void, TransportError>> {
    if (this.link || this.closing || this.scanCleanup || this.scanStop) return err({ kind: 'busy' });

    let interrupt!: (reason: DisconnectReason) => void;
    const interrupted = new Promise<DisconnectReason>(resolve => { interrupt = resolve; });
    const subscription = BleManager.onDisconnectPeripheral(({ peripheral }) => {
      if (peripheral === deviceId && this.link === current) void this.closeLink('remote', false);
    });
    const current: Link = {
      id: deviceId,
      connected: false,
      end: reason => {
        subscription.remove();
        interrupt(reason);
      },
    };
    this.link = current;

    const timer = setTimeout(() => {
      if (this.link === current) void this.closeLink('timeout');
    }, timeoutMs);
    try {
      const attempt = async () => {
        await BleManager.connect(deviceId, { autoconnect: false });
        if (this.link === current) await BleManager.retrieveServices(deviceId);
      };
      const connected = attempt();
      connected.catch(() => undefined);
      this.emit({ kind: 'connecting', deviceId });
      const reason = await Promise.race([connected, interrupted]);
      if (reason === 'timeout') return err({ kind: 'timeout' });
      if (reason === 'bluetooth-off') return err({ kind: 'bluetooth-off' });
      if (this.link !== current) return err({ kind: 'not-connected' });
      current.connected = true;
      this.emit({ kind: 'connected', deviceId });
      return ok(undefined);
    } catch (cause) {
      if (this.link === current) await this.closeLink('error');
      return err(nativeError('connect', cause));
    } finally {
      clearTimeout(timer);
    }
  }

  async disconnect(): Promise<void> {
    return this.closeLink('user');
  }

  private async closeLink(reason: DisconnectReason, disconnect = true): Promise<void> {
    if (this.closing) return this.closing;
    const link = this.link;
    if (!link) return;

    this.link = undefined;
    this.effectiveMtu = DEFAULT_ATT_MTU;
    link.end(reason);
    if (disconnect) {
      this.closing = BleManager.disconnect(link.id).catch(() => undefined);
      await this.closing;
      this.closing = undefined;
    }
    this.emit({ kind: 'disconnected', reason });
  }

  async write(
    service: string, characteristic: string, data: Uint8Array, { withResponse = true } = {},
  ): Promise<Result<void, TransportError>> {
    const link = this.link;
    if (!link?.connected) return err({ kind: 'not-connected' });
    try {
      const bytes = Array.from(data);
      // The controller already fragments packets. Suppress the library's default 20-byte split.
      if (withResponse) await BleManager.write(link.id, service, characteristic, bytes, bytes.length);
      else await BleManager.writeWithoutResponse(link.id, service, characteristic, bytes, bytes.length);
      return ok(undefined);
    } catch (cause) {
      return err(nativeError('write', cause));
    }
  }

  async subscribe(
    service: string, characteristic: string, onData: (data: Uint8Array) => void,
  ): Promise<Result<() => void, TransportError>> {
    const link = this.link;
    if (!link?.connected) return err({ kind: 'not-connected' });

    const listener = BleManager.onDidUpdateValueForCharacteristic(event => {
      if (this.link === link && event.peripheral === link.id &&
          event.service.toLowerCase() === service.toLowerCase() &&
          event.characteristic.toLowerCase() === characteristic.toLowerCase()) {
        onData(Uint8Array.from(event.value));
      }
    });
    try {
      await BleManager.startNotification(link.id, service, characteristic);
      return ok(() => {
        listener.remove();
        if (this.link === link) {
          void BleManager.stopNotification(link.id, service, characteristic).catch(() => undefined);
        }
      });
    } catch (cause) {
      listener.remove();
      return err(nativeError('subscribe', cause));
    }
  }

  async requestMtu(mtu: number): Promise<Result<number, TransportError>> {
    const link = this.link;
    if (!link?.connected) return err({ kind: 'not-connected' });
    try {
      const negotiated = await BleManager.requestMTU(link.id, mtu);
      if (this.link !== link) return err({ kind: 'not-connected' });
      this.effectiveMtu = negotiated;
      await BleManager.requestConnectionPriority(link.id, ConnectionPriority.high).catch(() => undefined);
      return ok(negotiated);
    } catch (cause) {
      return err(nativeError('requestMtu', cause));
    }
  }

  onStateChange(cb: (state: TransportState) => void): () => void {
    this.listeners.add(cb);
    if (!this.removeBluetoothListener) {
      const listener = BleManager.onDidUpdateState(({ state }) => {
        if (state !== BleState.Off && state !== BleState.TurningOff) return;
        this.finishScan();
        if (this.link) void this.closeLink('bluetooth-off', false);
        else if (!this.closing) this.emit({ kind: 'disconnected', reason: 'bluetooth-off' });
      });
      this.removeBluetoothListener = () => listener.remove();
    }

    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0) {
        this.removeBluetoothListener?.();
        this.removeBluetoothListener = undefined;
      }
    };
  }

  private emit(state: TransportState): void {
    for (const listener of this.listeners) listener(state);
  }
}
