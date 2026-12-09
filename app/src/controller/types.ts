import type { CollectorDiagnostic, ProtocolError } from '../protocol';
import type { DisconnectReason, TransportError } from '../transport/BleTransport';

export type { PowerState, Rgb, VersionsInfo } from '../protocol';

export type ConnectionState =
  | { kind: 'idle' }
  | { kind: 'connecting'; deviceId: string }
  | { kind: 'handshaking'; deviceId: string }
  | { kind: 'configuring'; deviceId: string }
  | { kind: 'ready'; deviceId: string }
  | { kind: 'disconnected'; reason: DisconnectReason };

export type ControllerError =
  | { kind: 'transport'; cause: TransportError }
  | { kind: 'protocol'; cause: ProtocolError }
  | { kind: 'timeout'; cid: number; did: number }
  | { kind: 'robot'; code: number; cid: number; did: number }
  | { kind: 'not-ready'; state: ConnectionState['kind'] }
  | { kind: 'handshake'; step: 'antiDos' | 'txPower' | 'subscribe' | 'wake'; cause: TransportError }
  | { kind: 'startup'; step: 'getVersions' | 'getPowerState' | 'setInactivityTimeout'; cause: ControllerError };

export type DiagnosticEvent = { receivedAtMs: number } & (
  | CollectorDiagnostic
  | { kind: 'unexpected-response'; seq: number }
  | { kind: 'command-error'; error: ControllerError }
);

export type TimerHandle = number | ReturnType<typeof setTimeout>;

export interface Scheduler {
  now(): number;
  setTimeout(cb: () => void, delayMs: number): TimerHandle;
  clearTimeout(timer: TimerHandle): void;
  setInterval(cb: () => void, delayMs: number): TimerHandle;
  clearInterval(timer: TimerHandle): void;
}

export const systemScheduler: Scheduler = {
  now: () => performance.now(),
  setTimeout: (cb, delay) => setTimeout(cb, delay),
  clearTimeout: timer => clearTimeout(timer),
  setInterval: (cb, delay) => setInterval(cb, delay),
  clearInterval: timer => clearInterval(timer),
};
