import { createRng, type Rng } from '../shared';
import type { GestureName, Rgb3 } from './animation';
import { applyMoodEvent, decayMood, NEUTRAL_MOOD, type Mood, type MoodEvent } from './mood';
import type { Score } from './synth/score';
import { RECIPES, type RecipeName } from './synth/recipes';

// What happened, as the runtime saw it. Only events the live mapper and autonomy really emit.
export type ExpressionEvent =
  | { kind: 'connected' }
  | { kind: 'disconnecting' }
  | { kind: 'collision'; strength: number } // 0 … 1
  | { kind: 'newObstacle' }
  | { kind: 'knownObstacleHit' }
  | { kind: 'reanchored' }
  | { kind: 'lost' }
  | { kind: 'relocalized' }
  | { kind: 'goalReached' }
  | { kind: 'explorationDone' }
  | { kind: 'autonomyFailed' }
  | { kind: 'lowBattery' }
  /** Phase 10 autonomy meaningful transitions (reusing synthesized cues/colors/safe gestures). */
  | { kind: 'phase10Discovery' }
  | { kind: 'phase10Confirmed' }
  | { kind: 'phase10Uncertain' }
  | { kind: 'phase10ReturnHome' }
  | { kind: 'phase10HomeEvidence' }
  | { kind: 'phase10HomeEstimated' }
  /** 13B: brief, optional curiosity (a doorway chosen, an unknown object probed). No mood change. */
  | { kind: 'phase10Curious' };

export type Reaction = {
  sound?: { recipe: RecipeName; score: Score };
  flash?: { rgb: Rgb3; ms: number };
  gesture?: GestureName;
};

export const SOUND_GAP_MS = 400;

// Doc 10: ouch < curious < confused/relief < chirpHappy. boot and sleepy are not event sounds
// and always play.
const PRIORITY: Record<RecipeName, number> = { ouch: 1, curious: 2, confused: 3, relief: 3, chirpHappy: 4, boot: 5, sleepy: 5 };

const COLORS = {
  ouch: [255, 30, 0],
  curious: [255, 170, 0],
  happy: [0, 255, 60],
  relief: [0, 120, 255],
  confused: [170, 0, 255],
  sleepy: [40, 20, 80],
} satisfies Record<string, Rgb3>;

type Plan = { recipe?: RecipeName; intensity?: number; flash?: Rgb3; flashMs?: number; gesture?: GestureName; mood?: MoodEvent };

function plan(event: ExpressionEvent): Plan {
  switch (event.kind) {
    case 'connected': return { recipe: 'boot', flash: COLORS.happy, flashMs: 500 };
    case 'disconnecting': return { recipe: 'sleepy' };
    case 'collision': return { recipe: 'ouch', intensity: event.strength, flash: COLORS.ouch, flashMs: 250, mood: event };
    case 'newObstacle': return { recipe: 'curious', flash: COLORS.curious, flashMs: 300, mood: event };
    case 'knownObstacleHit': return { mood: event };
    case 'reanchored': return { recipe: 'relief', flash: COLORS.relief, flashMs: 500 };
    case 'lost': return { recipe: 'confused', flash: COLORS.confused, flashMs: 600, mood: event };
    case 'relocalized': return { recipe: 'relief', flash: COLORS.relief, flashMs: 500, mood: event };
    case 'goalReached': return { recipe: 'chirpHappy', flash: COLORS.happy, flashMs: 600, gesture: 'nod', mood: event };
    case 'explorationDone': return { recipe: 'chirpHappy', flash: COLORS.happy, flashMs: 800, mood: event };
    case 'autonomyFailed': return { recipe: 'confused', flash: COLORS.confused, flashMs: 600, gesture: 'shakeNo' };
    case 'lowBattery': return { recipe: 'sleepy', flash: COLORS.sleepy, flashMs: 800, mood: event };
    case 'phase10Discovery': return { recipe: 'curious', flash: COLORS.curious, flashMs: 350, mood: { kind: 'newObstacle' } };
    case 'phase10Confirmed': return { recipe: 'relief', flash: COLORS.relief, flashMs: 450, mood: { kind: 'relocalized' } };
    case 'phase10Uncertain': return { recipe: 'confused', flash: COLORS.confused, flashMs: 500, mood: { kind: 'lost' } };
    case 'phase10ReturnHome': return { recipe: 'curious', flash: COLORS.relief, flashMs: 400 };
    case 'phase10HomeEvidence': return { recipe: 'chirpHappy', flash: COLORS.happy, flashMs: 700, gesture: 'nod', mood: { kind: 'explorationDone' } };
    case 'phase10Curious': return { recipe: 'curious', intensity: 0.4, flash: COLORS.curious, flashMs: 250 };
    case 'phase10HomeEstimated': return { recipe: 'relief', flash: COLORS.relief, flashMs: 500, mood: { kind: 'goalReached' } };
  }
}

/** Turns events into sounds, light flashes and gestures, and keeps the mood. Pure: time comes in. */
export class Expression {
  private moodValue: Mood = { ...NEUTRAL_MOOD };
  private readonly rng: Rng;
  private lastSoundAtMs = -Infinity;
  private lastPriority = 0;
  private lastDecayAtMs?: number;

  constructor(seed = 1) {
    this.rng = createRng(seed);
  }

  get mood(): Readonly<Mood> {
    return this.moodValue;
  }

  /** Call about once a second; confusion follows the map's spread. */
  tick(nowMs: number, spreadM: number): void {
    const dt = this.lastDecayAtMs === undefined ? 0 : nowMs - this.lastDecayAtMs;
    this.lastDecayAtMs = nowMs;
    this.moodValue = decayMood(this.moodValue, dt, spreadM);
  }

  react(event: ExpressionEvent, nowMs: number): Reaction {
    const { recipe, intensity, flash, flashMs, gesture, mood } = plan(event);
    if (mood) this.moodValue = applyMoodEvent(this.moodValue, mood);
    const reaction: Reaction = {};
    if (flash) reaction.flash = { rgb: flash, ms: flashMs ?? 300 };
    if (gesture) reaction.gesture = gesture;
    if (recipe && this.soundAllowed(recipe, nowMs)) reaction.sound = { recipe, score: this.compose(recipe, intensity) };
    return reaction;
  }

  /** A sound on request (the Expression sheet), outside the event limit. */
  compose(recipe: RecipeName, intensity?: number): Score {
    return RECIPES[recipe]({ ...this.moodValue, intensity }, this.rng);
  }

  // At most one event sound per 400 ms, unless the new one matters more.
  private soundAllowed(recipe: RecipeName, nowMs: number): boolean {
    const priority = PRIORITY[recipe];
    if (nowMs - this.lastSoundAtMs < SOUND_GAP_MS && priority <= this.lastPriority) return false;
    this.lastSoundAtMs = nowMs;
    this.lastPriority = priority;
    return true;
  }
}
