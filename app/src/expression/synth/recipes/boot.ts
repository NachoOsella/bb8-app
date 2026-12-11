import type { Recipe } from '../score';
import { finish, loudness } from '../score';

/** Connected: a rising arpeggio. */
export const boot: Recipe = (params) => {
  const gain = loudness(params) * 0.8;
  const pitches = [523, 659, 784, 1047, 1319];
  return finish([
    ...pitches.map((pitch, i) => ({ atMs: i * 90, durMs: 85, wave: 'square' as const, fromHz: pitch, toHz: pitch, gain: gain * 0.6 })),
    { atMs: 450, durMs: 220, wave: 'sine', fromHz: 1319, toHz: 2093, gain },
  ]);
};
