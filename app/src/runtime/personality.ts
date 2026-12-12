import type { Scheduler, TimerHandle } from '../controller';
import {
  Expression, GESTURES, playScore, stillVersion, type Animation, type AudioContextLike, type ExpressionEvent,
  type GestureName, type Mood, type RecipeName, type Rgb3,
} from '../expression';

export type ExpressionSettings = Readonly<{ sounds: boolean; volume: number; lights: boolean; gestures: boolean }>;
export const DEFAULT_EXPRESSION: ExpressionSettings = { sounds: true, volume: 0.8, lights: true, gestures: true };

/** A Web Audio context, or nothing where audio is not available (tests, a build without the module). */
export type AudioOutput = { context: AudioContextLike } | null;

export type PersonalityPorts = {
  scheduler: Scheduler;
  audio: AudioOutput;
  ready(): boolean;
  /** Nothing else is driving BB-8: no finger, Patrol, autonomy or aim. */
  idle(): boolean;
  /** The known map has no obstacle within `cm` of BB-8, and BB-8 is not lifted. */
  roomToMove(cm: number): boolean;
  headingDeg(): number;
  roll(speed: number, headingDeg: number): void;
  rotate(headingDeg: number): void;
  stop(): void;
  showLed(rgb: Rgb3): void;
  restoreLed(): void;
  log(event: Record<string, unknown>): void;
  changed(): void;
};

type Running = {
  animation: Animation;
  timers: TimerHandle[];
  startHeadingDeg: number;
  moved: boolean;
  lit: boolean;
};

// Lets autonomy's own STOP land before a gesture that celebrates or regrets its result.
const EVENT_GESTURE_DELAY_MS = 300;

/** Sounds, light flashes and gestures (doc 10, ADR-027). Owns the timers; the runtime owns the robot. */
export class Personality {
  private readonly expression = new Expression();
  private settingsValue: ExpressionSettings = DEFAULT_EXPRESSION;
  private running?: Running;
  private pendingGesture?: TimerHandle;
  private flashTimer?: TimerHandle;
  private silence?: () => void;
  private audioFailed = false;

  constructor(private readonly ports: PersonalityPorts) {}

  get settings(): ExpressionSettings {
    return this.settingsValue;
  }

  get mood(): Readonly<Mood> {
    return this.expression.mood;
  }

  /** The gesture now playing, if any. Collisions meanwhile are not map observations (doc 10). */
  get animating(): boolean {
    return this.running !== undefined;
  }

  get gestureId(): string | null {
    return this.running?.animation.id ?? null;
  }

  get audioAvailable(): boolean {
    return this.ports.audio !== null && !this.audioFailed;
  }

  configure(change: Partial<ExpressionSettings>): void {
    const volume = change.volume === undefined ? this.settingsValue.volume : Math.min(1, Math.max(0, change.volume));
    this.settingsValue = { ...this.settingsValue, ...change, volume };
    if (!this.settingsValue.sounds) this.silence?.();
    this.ports.changed();
  }

  tick(nowMs: number, spreadM: number): void {
    this.expression.tick(nowMs, spreadM);
  }

  /** `gesture: false` keeps the lights and sound but never moves BB-8 (13B cue gate). */
  react(event: ExpressionEvent, options: { gesture?: boolean } = {}): void {
    const nowMs = this.ports.scheduler.now();
    const reaction = this.expression.react(event, nowMs);
    if (reaction.sound) this.play(reaction.sound.recipe, reaction.sound.score);
    if (reaction.flash && !this.running) this.flash(reaction.flash.rgb, reaction.flash.ms);
    if (reaction.gesture && this.settingsValue.gestures && options.gesture !== false) this.queueGesture(reaction.gesture);
  }

  /** A sound from the Expression sheet. */
  playSound(recipe: RecipeName): void {
    this.play(recipe, this.expression.compose(recipe), true);
  }

  /**
   * Plays a gesture now. It moves only when nothing else is driving and the map shows room around
   * BB-8; otherwise it plays its lights and sound in place.
   */
  playGesture(name: GestureName, withSound = true): void {
    if (!this.ports.ready()) return;
    this.cancel('gesture');
    this.clearPendingGesture();
    const full = GESTURES[name];
    const canMove = this.ports.idle() && this.ports.roomToMove(full.maxDisplacementCm);
    const still = canMove ? full : stillVersion(full);
    const animation = withSound ? still : { ...still, steps: still.steps.filter(step => step.kind !== 'sound') };
    const running: Running = { animation, timers: [], startHeadingDeg: this.ports.headingDeg(), moved: false, lit: false };
    this.running = running;
    this.ports.log({ k: 'behavior', name: `animation:${animation.id}` });
    for (const step of animation.steps) {
      running.timers.push(this.ports.scheduler.setTimeout(() => this.runStep(running, step), step.at));
    }
    running.timers.push(this.ports.scheduler.setTimeout(() => this.finish(running), animation.durationMs + 1));
    this.ports.changed();
  }

  /** Stops a gesture. A gesture that moved always ends with STOP. Returns whether one was playing. */
  cancel(reason: string): boolean {
    this.clearPendingGesture();
    const running = this.running;
    if (!running) return false;
    this.ports.log({ k: 'diag', what: 'animation-canceled', detail: { id: running.animation.id, reason } });
    this.end(running);
    return true;
  }

  /** On disconnect or dispose: nothing may play on, and nothing may write to the robot. */
  reset(): void {
    this.clearPendingGesture();
    if (this.flashTimer !== undefined) this.ports.scheduler.clearTimeout(this.flashTimer);
    this.flashTimer = undefined;
    if (this.running) {
      for (const timer of this.running.timers) this.ports.scheduler.clearTimeout(timer);
      this.running = undefined;
      this.ports.log({ k: 'behavior', name: 'manual' });
      this.ports.changed();
    }
  }

  private queueGesture(name: GestureName): void {
    this.clearPendingGesture();
    this.pendingGesture = this.ports.scheduler.setTimeout(() => {
      this.pendingGesture = undefined;
      // Only when the user is not driving again: an event gesture never fights the joystick.
      if (this.ports.ready() && this.ports.idle()) this.playGesture(name, false);
    }, EVENT_GESTURE_DELAY_MS);
  }

  private clearPendingGesture(): void {
    if (this.pendingGesture !== undefined) this.ports.scheduler.clearTimeout(this.pendingGesture);
    this.pendingGesture = undefined;
  }

  private runStep(running: Running, step: Animation['steps'][number]): void {
    if (this.running !== running || !this.ports.ready()) return;
    switch (step.kind) {
      case 'roll':
        running.moved = true;
        this.ports.roll(step.speed, running.startHeadingDeg + step.headingDelta);
        break;
      case 'rotate':
        running.moved = true;
        this.ports.rotate(running.startHeadingDeg + step.headingDelta);
        break;
      case 'stop':
        if (running.moved) this.ports.stop();
        break;
      case 'led':
        running.lit = true;
        if (this.settingsValue.lights) this.ports.showLed(step.rgb);
        break;
      case 'backLed':
        break; // The tail light is the driver's; gestures leave it alone.
      case 'sound':
        this.play(step.recipe, this.expression.compose(step.recipe, step.params?.intensity));
        break;
    }
  }

  private finish(running: Running): void {
    if (this.running === running) this.end(running);
  }

  private end(running: Running): void {
    for (const timer of running.timers) this.ports.scheduler.clearTimeout(timer);
    this.running = undefined;
    if (running.moved && this.ports.ready()) this.ports.stop();
    if (running.lit) this.ports.restoreLed();
    this.ports.log({ k: 'behavior', name: 'manual' });
    this.ports.changed();
  }

  private flash(rgb: Rgb3, ms: number): void {
    if (!this.settingsValue.lights || !this.ports.ready()) return;
    if (this.flashTimer !== undefined) this.ports.scheduler.clearTimeout(this.flashTimer);
    this.ports.showLed(rgb);
    this.flashTimer = this.ports.scheduler.setTimeout(() => {
      this.flashTimer = undefined;
      if (this.ports.ready() && !this.running) this.ports.restoreLed();
    }, ms);
  }

  private play(recipe: RecipeName, score: Parameters<typeof playScore>[1], requested = false): void {
    const audio = this.ports.audio;
    if (!audio || this.audioFailed || (!this.settingsValue.sounds && !requested)) return;
    this.ports.log({ k: 'diag', what: 'sound', detail: { recipe } });
    try {
      this.silence?.();
      this.silence = playScore(audio.context, score, this.settingsValue.volume);
    } catch (cause) {
      // A broken audio device must never break driving: sounds turn off for this session.
      this.audioFailed = true;
      this.ports.log({ k: 'diag', what: 'audio-error', detail: { message: String(cause) } });
      this.ports.changed();
    }
  }
}
