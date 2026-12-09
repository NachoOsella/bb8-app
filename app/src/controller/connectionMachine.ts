import type { DisconnectReason } from '../transport/BleTransport';
import type { ConnectionState } from './types';

export type ConnectionEvent =
  | { kind: 'connect'; deviceId: string }
  | { kind: 'advance' }
  | { kind: 'disconnect'; reason: DisconnectReason };

export function transitionConnection(state: ConnectionState, event: ConnectionEvent): ConnectionState {
  if (event.kind === 'disconnect') {
    if (state.kind === 'disconnected' && state.reason === event.reason) return state;
    return { kind: 'disconnected', reason: event.reason };
  }
  if (event.kind === 'connect') {
    return state.kind === 'idle' || state.kind === 'disconnected'
      ? { kind: 'connecting', deviceId: event.deviceId }
      : state;
  }
  switch (state.kind) {
    case 'connecting': return { kind: 'handshaking', deviceId: state.deviceId };
    case 'handshaking': return { kind: 'configuring', deviceId: state.deviceId };
    case 'configuring': return { kind: 'ready', deviceId: state.deviceId };
    default: return state;
  }
}
