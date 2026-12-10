import type { ConnectionState, ControllerError, PowerState, RuntimeMode } from '../runtime';
import { colors } from './theme';

type TransportError = Extract<ControllerError, { kind: 'transport' }>['cause'];
export type Status = { label: string; color: string };

const DISCONNECT_LABELS: Record<Extract<ConnectionState, { kind: 'disconnected' }>['reason'], string> = {
  user: 'Disconnected',
  remote: 'Connection lost',
  timeout: 'Connection timed out',
  'bluetooth-off': 'Bluetooth is off',
  error: 'Connection failed',
};

export function connectionStatus(state: ConnectionState): Status {
  switch (state.kind) {
    case 'idle': return { label: 'Not connected', color: colors.muted };
    case 'connecting': return { label: 'Connecting…', color: colors.warning };
    case 'handshaking': return { label: 'Waking BB-8…', color: colors.warning };
    case 'configuring': return { label: 'Getting ready…', color: colors.warning };
    case 'ready': return { label: 'Connected', color: colors.success };
    case 'disconnected':
      return { label: DISCONNECT_LABELS[state.reason], color: state.reason === 'user' ? colors.muted : colors.danger };
  }
}

// Power state codes: doc 04 §4.1.
const POWER_STATUS: Record<number, Status> = {
  1: { label: 'Charging', color: colors.success },
  2: { label: 'OK', color: colors.success },
  3: { label: 'Low', color: colors.warning },
  4: { label: 'Critical', color: colors.danger },
};

export function powerStatus(power: Pick<PowerState, 'state'>): Status {
  return POWER_STATUS[power.state] ?? { label: 'Unknown', color: colors.muted };
}

function transportMessage(error: TransportError): string {
  switch (error.kind) {
    case 'permission-denied':
      return 'Bluetooth permission is missing. Allow it for this app in Android Settings, then try again.';
    case 'bluetooth-off': return 'Bluetooth is off. Turn it on, then try again.';
    case 'not-connected': return 'BB-8 is no longer connected. Connect again to keep driving.';
    case 'busy': return 'Bluetooth is busy. Wait a moment, then try again.';
    case 'timeout': return 'BB-8 did not answer in time. Wake it, move closer, and try again.';
    case 'native': return `Bluetooth error (${error.operation}): ${error.message}`;
  }
}

export function errorMessage(error: ControllerError): string {
  switch (error.kind) {
    case 'transport': return transportMessage(error.cause);
    case 'handshake': return `Could not wake BB-8. ${transportMessage(error.cause)}`;
    case 'startup': return `BB-8 connected but did not finish starting. ${errorMessage(error.cause)}`;
    case 'timeout': return 'BB-8 did not answer a command. Move closer and try again.';
    case 'robot': return `BB-8 rejected a command (code ${error.code}).`;
    case 'protocol': return 'BB-8 sent a reply the app could not read. Try again.';
    case 'not-ready': return 'BB-8 is not connected. Connect it and try again.';
  }
}

/** What BB-8 is doing by itself: in full, and short enough for the trace's tab. */
export const MODES: Record<Exclude<RuntimeMode, 'manual'>, { label: string; tab: string }> = {
  patrol: { label: 'Patrolling', tab: 'Patrol' },
  explore: { label: 'Exploring', tab: 'Explore' },
  wallFollow: { label: 'Following wall', tab: 'Wall' },
  goTo: { label: 'Going to target', tab: 'Go to' },
  returnHome: { label: 'Returning home', tab: 'Home' },
  relocalize: { label: 'Relocalizing', tab: 'Locate' },
};

/** Critical battery, doc 04 §4.1: the runtime refuses to drive by itself. */
export const isCritical = (power: PowerState | null) => power?.state === 4;

/** A reading with a true minus sign and no "-0", or a dash when there is none. */
export function measure(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined) return '–';
  const text = value.toFixed(digits);
  return Number(text) === 0 ? text.replace('-', '') : text.replace('-', '−');
}

export const plural = (count: number, noun: string) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const pad = (value: number) => String(value).padStart(2, '0');
  return minutes < 60
    ? `${minutes}:${pad(seconds % 60)}`
    : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(seconds % 60)}`;
}

export function distance(meters: number): string {
  return meters >= 1000 ? `${(meters / 1000).toFixed(2)} km` : `${meters.toFixed(meters >= 100 ? 0 : 1)} m`;
}

export const fileSize = (bytes: number) =>
  bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;

export const moment = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
