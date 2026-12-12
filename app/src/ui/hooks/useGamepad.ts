import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { Gamepad } from '../../../modules/bb8-gamepad';
import { GamepadDriver } from '../../runtime/gamepad';
import { TOP_SPEEDS } from '../format';
import { useRuntime } from './useRuntime';

const TICK_MS = 100;
/** The Top speed stops, slowest first, for the D-pad. */
const SPEED_VALUES: readonly number[] = TOP_SPEEDS.map(speed => speed.value);

/**
 * Drives BB-8 with a Bluetooth gamepad while the Drive screen is mounted (ADR-048). Returns the
 * connected pad's name, or null. Losing the pad, leaving the app, or closing the screen stops BB-8.
 */
export function useGamepad(): string | null {
  const runtime = useRuntime();
  const [pad, setPad] = useState<string | null>(null);

  useEffect(() => {
    const native = Gamepad;
    if (!native) return undefined;
    const driver = new GamepadDriver(runtime, SPEED_VALUES);
    const now = () => Date.now();
    const subscriptions = [
      native.addListener('onStick', ({ x, y }) => driver.stick(now(), x, y)),
      native.addListener('onButton', ({ button, pressed }) => driver.button(button, pressed)),
      native.addListener('onControllers', ({ names }) => {
        if (names.length === 0) driver.stop();
        setPad(names[0] ?? null);
      }),
      AppState.addEventListener('change', state => {
        if (state !== 'active') driver.stop();
      }),
    ];
    setPad(native.controllers()[0] ?? null);
    const timer = setInterval(() => driver.tick(now()), TICK_MS);

    return () => {
      clearInterval(timer);
      subscriptions.forEach(subscription => subscription.remove());
      driver.stop();
    };
  }, [runtime]);

  return pad;
}
