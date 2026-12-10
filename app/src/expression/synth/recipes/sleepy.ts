import type { Recipe } from '../score';
import { finish, loudness } from '../score';

/** Low battery or goodbye: a slow downward sweep. */
export const sleepy: Recipe = (params) => finish([
  { atMs: 0, durMs: 700, wave: 'triangle', fromHz: 900, toHz: 240, gain: loudness(params) * 0.6, fm: { ratio: 0.25, depth: 30 } },
]);
