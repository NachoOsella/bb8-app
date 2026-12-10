import type { Rng } from '../../shared';
import type { Mood } from '../mood';

export type Wave = 'sine' | 'triangle' | 'square';

/** One droid tone: a frequency sweep with a short envelope, optionally FM-modulated. */
export type Note = {
  atMs: number;
  durMs: number;
  wave: Wave;
  fromHz: number;
  toHz: number;
  gain: number; // 0 … 1
  fm?: { ratio: number; depth: number }; // modulator at fromHz × ratio, depth in Hz
};

export type Score = { notes: Note[]; durationMs: number };

export type RecipeParams = Mood & { intensity?: number };
export type Recipe = (params: RecipeParams, rng: Rng) => Score;

export const MIN_HZ = 200;
export const MAX_HZ = 4000;
export const MAX_EVENT_MS = 800;

export function hz(value: number): number {
  return Math.min(MAX_HZ, Math.max(MIN_HZ, value));
}

/** Clamps every note to 200–4000 Hz and the score to `maxMs`. */
export function finish(notes: Note[], maxMs = MAX_EVENT_MS): Score {
  const kept = notes
    .filter(note => note.atMs < maxMs)
    .map(note => ({
      ...note,
      durMs: Math.max(10, Math.min(note.durMs, maxMs - note.atMs)),
      fromHz: hz(note.fromHz),
      toHz: hz(note.toHz),
      gain: Math.min(1, Math.max(0, note.gain)),
    }));
  const durationMs = kept.reduce((end, note) => Math.max(end, note.atMs + note.durMs), 0);
  return { notes: kept, durationMs };
}

/** Arousal speeds a recipe up: 0 → ×1.25 longer, 1 → ×0.75. */
export function tempo({ arousal }: RecipeParams): number {
  return 1.25 - 0.5 * arousal;
}

export function loudness({ arousal }: RecipeParams): number {
  return 0.55 + 0.35 * arousal;
}

/** Confusion makes timing irregular: up to ±40% of `ms`. */
export function jitter(ms: number, { confusion }: RecipeParams, rng: Rng): number {
  return ms * (1 + (rng() * 2 - 1) * 0.4 * confusion);
}

/** A random pitch from a pentatonic scale over `baseHz`, `octaves` wide. */
export function scaleNote(baseHz: number, rng: Rng, octaves = 1): number {
  const steps = [0, 2, 4, 7, 9];
  const octave = Math.floor(rng() * octaves);
  const step = steps[Math.floor(rng() * steps.length)]!;
  return baseHz * 2 ** (octave + step / 12);
}
