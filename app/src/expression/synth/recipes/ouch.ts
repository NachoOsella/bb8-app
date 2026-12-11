import type { Recipe } from '../score';
import { finish, loudness } from '../score';

/** Collision: a short downward sweep, lower for a harder hit. */
export const ouch: Recipe = (params) => {
  const strength = params.intensity ?? 0.5;
  const start = 1500 - 700 * strength;
  return finish([
    { atMs: 0, durMs: 140, wave: 'square', fromHz: start, toHz: start * 0.45, gain: loudness(params) * 0.6,
      fm: { ratio: 0.5, depth: 120 + 200 * strength } },
    { atMs: 90, durMs: 110, wave: 'sine', fromHz: start * 0.6, toHz: start * 0.35, gain: loudness(params) * 0.5 },
  ]);
};
