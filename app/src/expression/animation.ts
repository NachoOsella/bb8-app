import type { RecipeName } from './synth/recipes';

export type Rgb3 = [number, number, number];

// Doc 10 §Animations. `headingDelta` is relative to the heading when the animation starts, so
// a canceled or late animation can always return to where it began.
export type AnimationStep =
  | { at: number; kind: 'roll'; speed: number; headingDelta: number }
  | { at: number; kind: 'rotate'; headingDelta: number }
  | { at: number; kind: 'stop' }
  | { at: number; kind: 'led'; rgb: Rgb3 }
  | { at: number; kind: 'backLed'; brightness: number }
  | { at: number; kind: 'sound'; recipe: RecipeName; params?: Record<string, number> };

export type Animation = {
  id: string;
  steps: AnimationStep[];
  durationMs: number;
  maxDisplacementCm: number;
};

export type GestureName = 'lookAround' | 'nod' | 'shakeNo' | 'shiver';

function end(steps: AnimationStep[], durationMs: number, rotated: boolean): AnimationStep[] {
  // Every gesture ends facing where it started, stopped.
  return [...steps, ...(rotated ? [{ at: durationMs - 1, kind: 'rotate' as const, headingDelta: 0 }] : []),
    { at: durationMs, kind: 'stop' as const }];
}

const LOOK = 450;
const lookAround: Animation = {
  id: 'lookAround',
  durationMs: LOOK * 4,
  maxDisplacementCm: 0,
  steps: end([
    { at: 0, kind: 'sound', recipe: 'curious' },
    { at: 0, kind: 'rotate', headingDelta: 40 },
    { at: LOOK * 1.5, kind: 'rotate', headingDelta: -40 },
    { at: LOOK * 3, kind: 'rotate', headingDelta: 0 },
  ], LOOK * 4, true),
};

// The head bobs when the carriage starts and stops: two short pushes forward.
const nod: Animation = {
  id: 'nod',
  durationMs: 600,
  maxDisplacementCm: 6,
  steps: end([
    { at: 0, kind: 'sound', recipe: 'chirpHappy' },
    { at: 0, kind: 'roll', speed: 40, headingDelta: 0 },
    { at: 120, kind: 'stop' },
    { at: 300, kind: 'roll', speed: 40, headingDelta: 0 },
    { at: 420, kind: 'stop' },
  ], 600, false),
};

const SHAKE = 140;
const shakeNo: Animation = {
  id: 'shakeNo',
  durationMs: SHAKE * 7,
  maxDisplacementCm: 0,
  steps: end([
    { at: 0, kind: 'sound', recipe: 'confused' },
    ...[0, 1, 2].flatMap(i => [
      { at: SHAKE * 2 * i, kind: 'rotate' as const, headingDelta: 20 },
      { at: SHAKE * (2 * i + 1), kind: 'rotate' as const, headingDelta: -20 },
    ]),
  ], SHAKE * 7, true),
};

// ±5° at 10 Hz for 600 ms.
const shiver: Animation = {
  id: 'shiver',
  durationMs: 700,
  maxDisplacementCm: 0,
  steps: end([
    { at: 0, kind: 'sound', recipe: 'ouch' },
    ...Array.from({ length: 12 }, (_, i) => ({ at: i * 50, kind: 'rotate' as const, headingDelta: i % 2 ? -5 : 5 })),
  ], 700, true),
};

export const GESTURES: Record<GestureName, Animation> = { lookAround, nod, shakeNo, shiver };
export const GESTURE_NAMES = Object.keys(GESTURES) as GestureName[];

/** The same gesture without moving: lights and sound only (doc 10, no room to move). */
export function stillVersion(animation: Animation): Animation {
  return {
    ...animation,
    id: `${animation.id}:still`,
    maxDisplacementCm: 0,
    steps: animation.steps.filter(step => step.kind !== 'roll' && step.kind !== 'rotate'),
  };
}
