import type { Phase10CueKind } from '../shared/phase10';
import type { ExpressionEvent } from './Expression';

/*
 * Phase 13B: expression synchronized to real autonomy decisions (doc 10 §13B).
 *
 * The brain emits a cue only when something really happened (a zone entered, a corner touched, an
 * arrival classified). This gate decides which of those cues BB-8 shows, so that emotion stays
 * credible: per-cue cooldowns, a global rate limit, a separate channel for safety/return cues, and
 * suppression while the user drives, while a recovery maneuver runs, while BB-8 moves fast or the
 * battery guard is on. Late cues are dropped, never replayed. Pure: time and state come in.
 */

/** Safety/return > discovery > ambience. */
export type CueChannel = 'priority' | 'discovery' | 'ambience';

/** What the runtime knows when a cue arrives. */
export type CueContext = Readonly<{
  /** The user is driving (or autonomy already handed the wheel back). */
  manual: boolean;
  /** A recovery-ladder maneuver is running. */
  recovering: boolean;
  /** Commanded speed, m/s. */
  speedMps: number;
  /** Low-battery guard is active. */
  batteryGuard: boolean;
  /** The brain classified the arrival as evidence-supported (`arrivalConfidence === 'evidence'`). */
  arrivalEvidence: boolean;
}>;

export type CueReaction = Readonly<{
  event: ExpressionEvent;
  /** Whether the reaction may play a physical gesture. */
  gesture: boolean;
  /** Short HUD line explaining the cue. */
  hud: string;
  channel: CueChannel;
}>;

type CueSpec = Readonly<{
  channel: CueChannel;
  event: ExpressionEvent;
  hud: string;
  /** Minimum time between two reactions to this cue; Infinity = once per mission. */
  cooldownMs: number;
}>;

const ONCE = Infinity;

const CUES: Readonly<Record<Phase10CueKind, CueSpec>> = {
  returnHomeStarted: { channel: 'priority', event: { kind: 'phase10ReturnHome' }, hud: 'Saving time to get back home', cooldownMs: ONCE },
  arrivedHomeEvidence: { channel: 'priority', event: { kind: 'phase10HomeEvidence' }, hud: 'Arrived home', cooldownMs: ONCE },
  arrivedHomeEstimated: { channel: 'priority', event: { kind: 'phase10HomeEstimated' }, hud: 'I think I’m home', cooldownMs: ONCE },
  localizationDegraded: { channel: 'priority', event: { kind: 'phase10Uncertain' }, hud: 'Looking for a reference', cooldownMs: 20_000 },
  openingDiscovered: { channel: 'discovery', event: { kind: 'phase10Discovery' }, hud: 'Entered another zone', cooldownMs: 15_000 },
  cornerConfirmed: { channel: 'discovery', event: { kind: 'phase10Confirmed' }, hud: 'Corner confirmed', cooldownMs: 20_000 },
  loopClosed: { channel: 'discovery', event: { kind: 'phase10Confirmed' }, hud: 'Recognized a known place', cooldownMs: 20_000 },
  localizationRecovered: { channel: 'discovery', event: { kind: 'phase10Confirmed' }, hud: 'Position confirmed', cooldownMs: 20_000 },
  recoveryResolved: { channel: 'discovery', event: { kind: 'phase10Confirmed' }, hud: 'Back on track', cooldownMs: 25_000 },
  obstacleProbed: { channel: 'discovery', event: { kind: 'phase10Curious' }, hud: 'Probed an unknown object', cooldownMs: 20_000 },
  goalsExhausted: { channel: 'discovery', event: { kind: 'phase10Confirmed' }, hud: 'Nothing left to explore', cooldownMs: ONCE },
  openingSelected: { channel: 'ambience', event: { kind: 'phase10Curious' }, hud: 'Investigating a passage', cooldownMs: 30_000 },
  loopRecovery: { channel: 'ambience', event: { kind: 'phase10Uncertain' }, hud: 'Going around in circles — changing plan', cooldownMs: 30_000 },
};

export const CUE_GATE_PARAMS = {
  /** A cue older than this is dropped, not played late. */
  maxAgeMs: 1_500,
  /** Minimum gap between two priority reactions (their own channel). */
  priorityGapMs: 1_200,
  /** Minimum gap between a discovery/ambience reaction and any earlier reaction. */
  globalGapMs: 3_000,
  /** Sliding window and cap for discovery/ambience reactions. */
  windowMs: 60_000,
  maxPerWindow: 5,
  /** Above this speed only priority cues show, and none moves BB-8. */
  fastMps: 0.35,
  /** Below this speed BB-8 counts as stopped (a gesture may move it). */
  stoppedMps: 0.02,
} as const;

export class AutonomyCueGate {
  private readonly lastAtMs = new Map<Phase10CueKind, number>();
  /** Ring buffer of discovery/ambience reaction times: fixed size, no allocation per cue. */
  private readonly window = new Float64Array(CUE_GATE_PARAMS.maxPerWindow).fill(-Infinity);
  private windowHead = 0;
  private lastAnyAtMs = -Infinity;
  private lastPriorityAtMs = -Infinity;

  /** New mission: once-per-mission cues may play again. */
  reset(): void {
    this.lastAtMs.clear();
    this.window.fill(-Infinity);
    this.windowHead = 0;
    this.lastAnyAtMs = -Infinity;
    this.lastPriorityAtMs = -Infinity;
  }

  /**
   * The reaction to show for a cue the brain emitted at `cueAtMs`, or null to stay quiet.
   * Only an evidence-supported arrival celebrates; anything else is the soft "I think I'm home".
   */
  admit(cue: Phase10CueKind, cueAtMs: number, nowMs: number, ctx: CueContext): CueReaction | null {
    if (nowMs - cueAtMs > CUE_GATE_PARAMS.maxAgeMs) return null;
    if (ctx.manual || ctx.recovering) return null;

    let kind = cue;
    // Never celebrate without the brain's evidence flag, whatever the cue says.
    if (kind === 'arrivedHomeEvidence' && !ctx.arrivalEvidence) kind = 'arrivedHomeEstimated';
    const spec = CUES[kind];
    const fast = ctx.speedMps > CUE_GATE_PARAMS.fastMps;
    if (spec.channel !== 'priority' && (fast || ctx.batteryGuard)) return null;

    if (nowMs - (this.lastAtMs.get(kind) ?? -Infinity) < spec.cooldownMs) return null;
    if (spec.channel === 'priority') {
      if (nowMs - this.lastPriorityAtMs < CUE_GATE_PARAMS.priorityGapMs) return null;
    } else {
      if (nowMs - this.lastAnyAtMs < CUE_GATE_PARAMS.globalGapMs) return null;
      // The oldest slot of the ring: if it is still inside the window, the cap is reached.
      if (nowMs - (this.window[this.windowHead] ?? -Infinity) < CUE_GATE_PARAMS.windowMs) return null;
      this.window[this.windowHead] = nowMs;
      this.windowHead = (this.windowHead + 1) % this.window.length;
    }

    this.lastAtMs.set(kind, nowMs);
    // Both arrival cues are once per mission, together.
    if (kind === 'arrivedHomeEstimated' || kind === 'arrivedHomeEvidence') {
      this.lastAtMs.set('arrivedHomeEstimated', nowMs);
      this.lastAtMs.set('arrivedHomeEvidence', nowMs);
    }
    this.lastAnyAtMs = nowMs;
    if (spec.channel === 'priority') this.lastPriorityAtMs = nowMs;

    const stopped = ctx.speedMps <= CUE_GATE_PARAMS.stoppedMps;
    const gesture = kind === 'arrivedHomeEvidence' && ctx.arrivalEvidence && stopped && !ctx.batteryGuard;
    return { event: spec.event, gesture, hud: spec.hud, channel: spec.channel };
  }
}
