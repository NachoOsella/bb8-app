import type { Scheduler, TimerHandle } from '../controller';

const TICK_MS = 100;
const TIMEOUT_MS = 500;

type EndReason = 'sensor-timeout' | 'brain-timeout' | 'brain-error';
type ActiveLoop = {
  timer: TimerHandle;
  watchdog: TimerHandle;
  startedAtMs: number;
  sampleAtMs: number | null;
  outputAtMs: number;
};

export class BrainLoop {
  private active?: ActiveLoop;

  constructor(
    private readonly scheduler: Scheduler,
    private readonly step: (nowMs: number, acceptOutput: () => boolean) => void,
    private readonly onStop: (reason: EndReason, cause?: unknown) => void,
  ) {}

  start(sampleAtMs: number | null): void {
    this.stop();
    const nowMs = this.scheduler.now();
    if (sampleAtMs !== null && nowMs - sampleAtMs >= TIMEOUT_MS) sampleAtMs = null;
    this.active = {
      startedAtMs: nowMs, sampleAtMs, outputAtMs: nowMs,
      timer: this.scheduler.setInterval(this.tick, TICK_MS),
      watchdog: this.scheduler.setTimeout(this.checkWatchdog, (sampleAtMs ?? nowMs) + TIMEOUT_MS - nowMs),
    };
  }

  onSample(atMs: number): void {
    const loop = this.active;
    // A late sample cannot revive a loop whose deadline has already passed.
    if (loop && this.checkDeadline(loop, atMs)) loop.sampleAtMs = atMs;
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
    if (!loop || !this.checkDeadline(loop, nowMs) || loop.sampleAtMs === null) return;
    try {
      this.step(nowMs, () => {
        const atMs = this.scheduler.now();
        if (!this.checkDeadline(loop, atMs)) return false;
        // 'none' is a valid output: the controller maintains the previous roll.
        loop.outputAtMs = atMs;
        return true;
      });
    } catch (cause) {
      if (this.active === loop) this.fail('brain-error', cause);
    }
  };

  private readonly checkWatchdog = (): void => {
    const loop = this.active;
    const nowMs = this.scheduler.now();
    if (loop && this.checkDeadline(loop, nowMs)) {
      const deadline = Math.min(this.sampleDeadline(loop), loop.outputAtMs + TIMEOUT_MS);
      loop.watchdog = this.scheduler.setTimeout(this.checkWatchdog, deadline - nowMs);
    }
  };

  private sampleDeadline(loop: ActiveLoop): number {
    return (loop.sampleAtMs ?? loop.startedAtMs) + TIMEOUT_MS;
  }

  private checkDeadline(loop: ActiveLoop, nowMs: number): boolean {
    if (this.active !== loop) return false;
    if (nowMs >= this.sampleDeadline(loop)) this.fail('sensor-timeout');
    else if (nowMs - loop.outputAtMs >= TIMEOUT_MS) this.fail('brain-timeout');
    else return true;
    return false;
  }

  private fail(reason: EndReason, cause?: unknown): void {
    this.stop();
    this.onStop(reason, cause);
  }
}
