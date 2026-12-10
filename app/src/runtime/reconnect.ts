import type { Scheduler, TimerHandle } from '../controller';

/** Waits before each try after an unexpected drop (ADR-024). Three tries over about 12 s, then the user reconnects. */
export const RECONNECT_DELAYS_MS = [1000, 3000, 8000] as const;

/**
 * Retries the last robot after the link drops on its own. It never starts motion: a reconnect
 * ends with the map paused until the user says BB-8 is at home.
 */
export class Reconnector {
  private deviceId?: string;
  private attempt = 0;
  private timer?: TimerHandle;

  constructor(
    private readonly scheduler: Scheduler,
    private readonly tryConnect: (deviceId: string) => void,
    private readonly onActiveChange: (active: boolean) => void = () => {},
  ) {}

  get active(): boolean {
    return this.deviceId !== undefined;
  }

  /** The link to `deviceId` dropped, or the last try failed: wait, then try again, or give up. */
  schedule(deviceId: string): void {
    if (this.deviceId !== deviceId) this.attempt = 0;
    const delayMs = RECONNECT_DELAYS_MS[this.attempt];
    this.clearTimer();
    if (delayMs === undefined) {
      this.cancel();
      return;
    }
    this.deviceId = deviceId;
    this.attempt++;
    this.onActiveChange(true);
    this.timer = this.scheduler.setTimeout(() => {
      this.timer = undefined;
      if (this.deviceId === deviceId) this.tryConnect(deviceId);
    }, delayMs);
  }

  cancel(): void {
    this.clearTimer();
    const wasActive = this.active;
    this.deviceId = undefined;
    this.attempt = 0;
    if (wasActive) this.onActiveChange(false);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) this.scheduler.clearTimeout(this.timer);
    this.timer = undefined;
  }
}
