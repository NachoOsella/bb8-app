import type { Recipe } from '../score';
import { finish, loudness } from '../score';

/** Relocalized, back home: one soft, long downward sweep. */
export const relief: Recipe = (params) => finish([
  { atMs: 0, durMs: 520, wave: 'sine', fromHz: 1600, toHz: 520, gain: loudness(params) * 0.7 },
  { atMs: 60, durMs: 420, wave: 'sine', fromHz: 2400, toHz: 780, gain: loudness(params) * 0.25 },
]);
