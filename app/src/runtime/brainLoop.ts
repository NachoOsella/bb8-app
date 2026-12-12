import type { Scheduler, TimerHandle } from '../controller';

const TICK_MS = 100;
const TIMEOUT_MS = 500;
/** Late events in a row, with no accepted output between them, that end the loop (ADR-031). */
const MAX_LATE_IN_A_ROW = 3;

export type BrainLoopEndReason = 'sensor-timeout' | 'brain-timeout' | 'brain-error';
/**
 * `stall`: the whole JS thread was busy for at least 500 ms (a render, garbage collection, a model load),
 * so neither the brain nor the sensors can be blamed. `slow-step`: one brain step itself took 500 ms or more,
 * and its output was dropped.
 */
export type BrainLoopLate = 'stall' | 'slow-step';

type ActiveLoop = {
  timer: TimerHandle;
  watchdog: TimerHandle;
  startedAtMs: number;
  sampleAtMs: number | null;
  outputAtMs: number;
  /** When the loop last got to run: a tick, the watchdog or a sample. */
  beatAtMs: number;
  /** After a stall, samples queued behind it get this long to arrive. */
  graceUntilMs: number;
  lateInARow: number;
};

export type BrainLoopHooks = {
  onStop: (reason: BrainLoopEndReason, cause?: unknown) => void;
  /** The loop kept running after a late tick or step; the caller should resend its next command. */
  onLate?: (kind: BrainLoopLate, lateMs: number) => void;
};

export class BrainLoop {
  private active?: ActiveLoop;
  private readonly hooks: BrainLoopHooks;

  constructor(
    private readonly scheduler: Scheduler,
    private readonly step: (nowMs: number, acceptOutput: () => boolean) => void,
    hooks: BrainLoopHooks | BrainLoopHooks['onStop'],
  ) {
    this.hooks = typeof hooks === 'function' ? { onStop: hooks } : hooks;
  }

  start(sampleAtMs: number | null): void {
    this.stop();
    const nowMs = this.scheduler.now();
    if (sampleAtMs !== null && nowMs - sampleAtMs >= TIMEOUT_MS) sampleAtMs = null;
    this.active = {
      startedAtMs: nowMs, sampleAtMs, outputAtMs: nowMs, beatAtMs: nowMs, graceUntilMs: -Infinity, lateInARow: 0,
      timer: this.scheduler.setInterval(this.tick, TICK_MS),
      watchdog: this.scheduler.setTimeout(this.checkWatchdog, (sampleAtMs ?? nowMs) + TIMEOUT_MS - nowMs),
    };
  }

  onSample(atMs: number): void {
    const loop = this.active;
    if (!loop) return;
    if (this.stalled(loop, atMs)) {
      if (this.active === loop) loop.sampleAtMs = atMs;
      return;
    }
    // A late sample cannot revive a loop whose deadline has already passed.
    if (this.checkDeadline(loop, atMs)) loop.sampleAtMs = atMs;
  }

  stop(): void {
    if (!this.active) return;
    this.scheduler.clearInterval(this.active.timer);
    this.scheduler.clearTimeout(this.active.watchdog);
    this.active = undefined;
  }

  readonly tick = (): void => {
    const loop = this.active;
    const nowMs = this.scheduler.now();
    // After a stall, the samples that arrived meanwhile are still queued behind this tick: step on the next one.
    if (!loop || this.stalled(loop, nowMs) || !this.checkDeadline(loop, nowMs) || loop.sampleAtMs === null) return;
    try {
      this.step(nowMs, () => {
        const atMs = this.scheduler.now();
        if (this.active !== loop) return false;
        loop.beatAtMs = atMs;
        if (atMs - nowMs >= TIMEOUT_MS) {
          // This step alone ran past the deadline: drop its output instead of acting on stale sensors.
          this.late(loop, 'slow-step', atMs - nowMs, atMs);
          return false;
        }
        if (!this.checkDeadline(loop, atMs)) return false;
        // 'none' is a valid output: the controller maintains the previous roll.
        loop.outputAtMs = atMs;
        loop.lateInARow = 0;
        return true;
      });
    } catch (cause) {
      if (this.active === loop) this.fail('brain-error', cause);
    }
  };

  private readonly checkWatchdog = (): void => {
    const loop = this.active;
    const nowMs = this.scheduler.now();
    if (!loop) return;
    if (!this.stalled(loop, nowMs) && !this.checkDeadline(loop, nowMs)) return;
    if (this.active !== loop) return;
    const deadline = Math.min(this.sampleDeadline(loop), loop.outputAtMs + TIMEOUT_MS);
    loop.watchdog = this.scheduler.setTimeout(this.checkWatchdog, Math.max(1, deadline - nowMs));
  };

  /**
   * Whether the loop could not run for TIMEOUT_MS because the whole JS thread was busy. Then the deadlines start
   * over from now, so a phone that froze once does not end autonomy the way a silent robot or a hung brain does.
   */
  private stalled(loop: ActiveLoop, nowMs: number): boolean {
    const gap = nowMs - loop.beatAtMs;
    loop.beatAtMs = nowMs;
    if (gap < TIMEOUT_MS) return false;
    loop.outputAtMs = nowMs;
    loop.graceUntilMs = nowMs + TIMEOUT_MS;
    this.late(loop, 'stall', gap, nowMs);
    return true;
  }

  private late(loop: ActiveLoop, kind: BrainLoopLate, lateMs: number, nowMs: number): void {
    loop.lateInARow++;
    if (loop.lateInARow >= MAX_LATE_IN_A_ROW) {
      this.fail('brain-timeout');
      return;
    }
    if (kind === 'slow-step') loop.outputAtMs = nowMs;
    this.hooks.onLate?.(kind, Math.round(lateMs));
  }

  private sampleDeadline(loop: ActiveLoop): number {
    return Math.max((loop.sampleAtMs ?? loop.startedAtMs) + TIMEOUT_MS, loop.graceUntilMs);
  }

  private checkDeadline(loop: ActiveLoop, nowMs: number): boolean {
    if (this.active !== loop) return false;
    if (nowMs >= this.sampleDeadline(loop)) this.fail('sensor-timeout');
    else if (nowMs - loop.outputAtMs >= TIMEOUT_MS) this.fail('brain-timeout');
    else return true;
    return false;
  }

  private fail(reason: BrainLoopEndReason, cause?: unknown): void {
    this.stop();
    this.hooks.onStop(reason, cause);
  }
}
