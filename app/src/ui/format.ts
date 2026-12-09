import type { ConnectionState, ControllerError, PowerState } from '../runtime';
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

export type PowerStatus = Status & { surface: string };

// Power state codes: doc 04 §4.1.
const POWER_STATUS: Record<number, PowerStatus> = {
  1: { label: 'Charging', color: colors.success, surface: colors.successSurface },
  2: { label: 'OK', color: colors.success, surface: colors.successSurface },
  3: { label: 'Low', color: colors.warning, surface: colors.warningSurface },
  4: { label: 'Critical', color: colors.plate, surface: colors.red },
};

export function powerStatus(power: PowerState): PowerStatus {
  return POWER_STATUS[power.state] ?? { label: 'Unknown', color: colors.muted, surface: colors.recess };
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
