import type { Recipe } from '../score';
import { finish, jitter, loudness, scaleNote, tempo } from '../score';

/** Goal reached, exploration complete: a fast, high, rising trill. */
export const chirpHappy: Recipe = (params, rng) => {
  const count = 5 + Math.round(2 * params.arousal);
  const step = 55 * tempo(params);
  const gain = loudness(params);
  const lift = 1 + 0.15 * Math.max(0, params.valence);
  const notes = [];
  let at = 0;
  let pitch = 1100 * lift;
  for (let i = 0; i < count; i++) {
    const next = Math.max(pitch, scaleNote(1100 * lift, rng)) * (1 + i * 0.03);
    notes.push({ atMs: at, durMs: step * 0.8, wave: 'sine' as const, fromHz: pitch, toHz: next, gain });
    pitch = next;
    at += jitter(step, params, rng);
  }
  notes.push({ atMs: at, durMs: 120, wave: 'triangle' as const, fromHz: pitch, toHz: pitch * 1.2, gain: gain * 0.9 });
  return finish(notes);
};
