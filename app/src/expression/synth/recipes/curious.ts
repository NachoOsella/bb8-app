import type { Recipe } from '../score';
import { finish, jitter, loudness, tempo } from '../score';

/** New obstacle: two notes, the second higher, like a question. */
export const curious: Recipe = (params, rng) => {
  const base = 700 + rng() * 200;
  const gap = jitter(130 * tempo(params), params, rng);
  const gain = loudness(params);
  return finish([
    { atMs: 0, durMs: 100, wave: 'triangle', fromHz: base, toHz: base * 1.05, gain },
    { atMs: gap, durMs: 170, wave: 'sine', fromHz: base * 1.2, toHz: base * 1.9, gain, fm: { ratio: 2, depth: 40 } },
  ]);
};
