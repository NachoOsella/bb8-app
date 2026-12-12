import { expect, test } from 'bun:test';
import { GamepadDriver, PAD_STALE_MS, type PadTarget } from './gamepad';

function setup() {
  const calls: string[] = [];
  const target: PadTarget = {
    getSnapshot: () => ({ aiming: false, aimHeadingDeg: 0, mode: 'manual', maxSpeed: 85 }),
    setJoystick: () => void calls.push('drive'),
    releaseJoystick: async () => void calls.push('release'),
    emergencyStop: async () => void calls.push('stop'),
    beginAim: async () => undefined,
    confirmAim: async () => undefined,
    cancelAim: async () => undefined,
    setAimHeading: () => undefined,
    returnHome: () => undefined,
    startPatrol: () => undefined,
    stopPatrol: async () => undefined,
    setMaxSpeed: () => undefined,
  };
  return { calls, pad: new GamepadDriver(target, [50, 85, 140]) };
}

test('the pad never leaves BB-8 rolling: centering, silence and losing the pad each stop it once, and STOP holds', () => {
  // Centering the stick stops once; a resting stick inside the deadzone never drives.
  const centered = setup();
  centered.pad.stick(0, 0, -1);
  centered.pad.stick(50, 0.05, 0.05);
  centered.pad.stick(60, 0.02, 0);
  centered.pad.tick(400);
  expect(centered.calls).toEqual(['drive', 'release']);

  // A held stick keeps feeding the dead man, until the pad has been silent too long.
  const silent = setup();
  silent.pad.stick(0, 0, -1);
  for (let t = 100; t < PAD_STALE_MS; t += 100) silent.pad.tick(t);
  expect(silent.calls.at(-1)).toBe('drive');
  silent.pad.tick(PAD_STALE_MS);
  silent.pad.tick(PAD_STALE_MS + 1000);
  expect(silent.calls.filter(call => call === 'release')).toHaveLength(1);
  expect(silent.calls.at(-1)).toBe('release');

  // STOP with the stick still pushed: a jittering stick drives again only after centering.
  const stopped = setup();
  stopped.pad.stick(0, 0, -1);
  stopped.pad.button('circle', true);
  stopped.pad.stick(50, 0.01, -0.99);
  stopped.pad.tick(400);
  stopped.pad.stick(500, 0, 0);
  stopped.pad.stick(600, 0, -1);
  expect(stopped.calls).toEqual(['drive', 'stop', 'drive']);

  // The pad disconnecting mid-drive stops BB-8, and later ticks send nothing.
  const lost = setup();
  lost.pad.stick(0, 1, 0);
  lost.pad.stop();
  lost.pad.tick(1000);
  expect(lost.calls).toEqual(['drive', 'release']);
});
