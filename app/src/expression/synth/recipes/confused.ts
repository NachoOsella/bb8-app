import type { Recipe } from '../score';
import { finish, jitter, loudness, scaleNote, tempo } from '../score';

/** Lost: notes rise and fall without resolving, with an uneven rhythm. */
export const confused: Recipe = (params, rng) => {
  const notes = [];
  const gain = loudness(params) * 0.85;
  const irregular = { ...params, confusion: Math.max(0.6, params.confusion) };
  let at = 0;
  for (let i = 0; i < 5; i++) {
    const from = scaleNote(600, rng, 2);
    const to = i % 2 ? from * (0.7 + rng() * 0.2) : from * (1.2 + rng() * 0.3);
    const dur = 70 + rng() * 60;
    notes.push({ atMs: at, durMs: dur, wave: 'triangle' as const, fromHz: from, toHz: to, gain, fm: { ratio: 1.5, depth: 60 } });
    at += jitter((dur + 40) * tempo(params), irregular, rng);
  }
  return finish(notes);
};
