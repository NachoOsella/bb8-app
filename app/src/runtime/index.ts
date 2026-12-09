import type { BleTransport } from '../transport/BleTransport';
import { Runtime } from './Runtime';

export { Runtime, type RuntimeSnapshot } from './Runtime';
export type { DeviceInfo } from '../transport/BleTransport';
export type { ConnectionState, ControllerError, PowerState, Rgb } from '../controller';

export function createRuntime(transport?: BleTransport): Runtime {
  if (transport) return new Runtime(transport);

  // Load native modules only for the phone build, not for injected transports in Bun tools.
  const { NativeBleTransport }: typeof import('../transport/NativeBleTransport') = require('../transport/NativeBleTransport');
  const { AppState }: typeof import('react-native') = require('react-native');
  return new Runtime(new NativeBleTransport(), onBackground => {
    const listener = AppState.addEventListener('change', state => {
      if (state === 'background') onBackground();
    });
    return () => listener.remove();
  });
}
