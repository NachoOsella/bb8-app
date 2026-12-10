import type { CollectorDiagnostic, CollisionData, ProtocolError, SensorSample } from '../protocol';
import type { DisconnectReason, TransportError } from '../transport/BleTransport';

export type { PowerState, Rgb, SensorSample, VersionsInfo } from '../protocol';

export type SampleEvent = { sample: SensorSample; receivedAtMs: number };
export type CollisionEvent = CollisionData & { receivedAtMs: number };
export type PowerEvent = { state: number; voltage: number | null; receivedAtMs: number };
export type PacketTrace = { readonly dir: 'tx' | 'rx'; readonly hex: string; readonly atMs: number; readonly rttMs?: number };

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
  | { kind: 'startup'; step: 'getVersions' | 'getPowerState' | 'setInactivityTimeout' | 'setHeading' | 'resetLocator'
      | 'configureCollisions' | 'enablePowerNotifications' | 'configureStreaming'; cause: ControllerError };

export type DiagnosticEvent = { receivedAtMs: number } & (
  | CollectorDiagnostic
  | { kind: 'unexpected-response'; seq: number }
  | { kind: 'invalid-async'; id: number; cause: ProtocolError }
  | { kind: 'command-error'; error: ControllerError }
  // The robot refused or did not answer a motion-safety step; it may keep rolling if the app dies.
  | { kind: 'drive-tuning'; step: 'setRotationRate'; error: ControllerError }
  | { kind: 'motion-safety'; step: 'stopOnDisconnect' | 'getPersistentOptions' | 'enableMotionTimeout' | 'setMotionTimeout';
      error: ControllerError }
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
