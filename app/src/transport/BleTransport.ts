import type { Result } from '../shared/result';

export type DeviceInfo = { id: string; name: string | null; rssi: number | null };

export type DisconnectReason = 'user' | 'remote' | 'timeout' | 'bluetooth-off' | 'error';

export type TransportState =
  | { kind: 'idle' }
  | { kind: 'scanning' }
  | { kind: 'connecting'; deviceId: string }
  | { kind: 'connected'; deviceId: string }
  | { kind: 'disconnected'; reason: DisconnectReason };

export type TransportError =
  | { kind: 'permission-denied' }
  | { kind: 'bluetooth-off' }
  | { kind: 'not-connected' }
  | { kind: 'busy' }
  | { kind: 'timeout' }
  | { kind: 'native'; operation: string; message: string };

export interface BleTransport {
  ensureReady(): Promise<Result<void, TransportError>>;
  scan(
    opts: { namePrefixes: string[]; timeoutMs: number },
    onDevice: (device: DeviceInfo) => void,
  ): Promise<Result<void, TransportError>>;
  stopScan(): Promise<void>;
  connect(deviceId: string, opts: { timeoutMs: number }): Promise<Result<void, TransportError>>;
  disconnect(): Promise<void>;
  write(
    service: string, characteristic: string, data: Uint8Array, opts?: { withResponse?: boolean },
  ): Promise<Result<void, TransportError>>;
  subscribe(
    service: string, characteristic: string, onData: (data: Uint8Array) => void,
  ): Promise<Result<() => void, TransportError>>;
  requestMtu(mtu: number): Promise<Result<number, TransportError>>;
  readonly mtu: number;
  onStateChange(cb: (state: TransportState) => void): () => void;
}
