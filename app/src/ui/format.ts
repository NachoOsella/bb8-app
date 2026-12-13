import type { ConnectionState, ControllerError, Phase10Action, Phase10Status, PowerState, RuntimeMode } from '../runtime';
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
    case 'idle': return { label: 'Not connected', color: colors.textSecondary };
    case 'connecting': return { label: 'Connecting…', color: colors.warning };
    case 'handshaking': return { label: 'Waking BB-8…', color: colors.warning };
    case 'configuring': return { label: 'Getting ready…', color: colors.warning };
    case 'ready': return { label: 'Connected', color: colors.success };
    case 'disconnected':
      return { label: DISCONNECT_LABELS[state.reason], color: state.reason === 'user' ? colors.textSecondary : colors.danger };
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
  return POWER_STATUS[power.state] ?? { label: 'Unknown', color: colors.textSecondary };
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

/** A mode in which BB-8 drives itself. */
export type DrivingMode = Exclude<RuntimeMode, 'manual'>;

type ModeWords = Readonly<{
  /** What BB-8 is doing, as a label: Drive's task card, the Map's HUD card, Diagnostics' trace. */
  label: string;
  /** A plain line on what it does, when Phase 10 has nothing better to say. */
  line: string;
  /** The one key that ends it, named by what pressing it does: the same on Drive and on the Map. */
  stop: string;
  /** The stop key's spoken name, when `stop` alone is too short to say what it stops. */
  stopAccessibility?: string;
}>;

/** Every mode in which BB-8 drives itself, in the driver's words (ia.md §5.5). The one table for all screens. */
export const MODES: Readonly<Record<DrivingMode, ModeWords>> = {
  patrol: { label: 'Patrolling', line: 'Wandering and turning away from bumps.', stop: 'Stop patrol' },
  explore: { label: 'Exploring', line: 'Mapping the room by itself.', stop: 'Stop exploring' },
  wallFollow: { label: 'Exploring', line: 'Following a wall.', stop: 'Stop exploring' },
  relocalize: { label: 'Finding its place', line: 'Looking for a known wall.', stop: 'Stop', stopAccessibility: 'Stop finding its place' },
  goTo: { label: 'Going to a spot', line: 'Heading to the spot you tapped.', stop: 'Stop going there' },
  tour: { label: 'Touring', line: 'Driving around the floor it already knows.', stop: 'Stop tour' },
  returnHome: { label: 'Returning home', line: 'Heading home.', stop: 'Stop going home' },
};

/** A recorded mode name ("manual", "explore") in words, for Stats. Unknown names stay as they are. */
export function modeWord(mode: string): string {
  if (mode === 'manual') return 'Manual';
  return mode in MODES ? MODES[mode as DrivingMode].label : mode;
}

/** Phase 10's intents in words, for when it gives no summary of its own (13B intent line). */
const PHASE10_INTENTS: Readonly<Record<Phase10Action, string>> = {
  TracePerimeter: 'Tracing the walls.',
  InvestigateOpening: 'Looking at a possible doorway.',
  ConfirmCorner: 'Confirming a corner.',
  BridgeWallGap: 'Checking a gap in a wall.',
  ExploreInterior: 'Exploring the middle of the room.',
  InspectObstacle: 'Probing an obstacle.',
  CloseLoop: 'Closing its loop around the room.',
  RecoverLocalization: 'Looking for a reference.',
  ReturnToZone: 'Going back to a zone.',
  ReturnHome: 'Heading home.',
};

/** Why BB-8 does what it does now, by Phase 10, or null without it. */
export function intentLine(phase10: Phase10Status | null): string | null {
  return phase10 ? phase10.intentSummary ?? PHASE10_INTENTS[phase10.intent] : null;
}

/** Top speed in words, and the raw speed cap behind each (doc 06): Drive shows the words, Diagnostics both. */
export const TOP_SPEEDS: readonly Readonly<{ value: number; label: string }>[] = [
  { value: 50, label: 'Slow' },
  { value: 85, label: 'Medium' },
  { value: 140, label: 'Fast' },
];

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
