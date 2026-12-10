import { norm360 } from '../../shared/angles';
import { createRng, type Rng } from '../../shared/rng';

const DRIVE_SPEED = 65;
const REVERSE_SPEED = 55;
const REVERSE_MS = 350;
const TURN_MS = 300;
const CRITICAL_BATTERY_STATE = 4; // doc 08 §1

export const PATROL_MAX_DURATION_MS = 5 * 60_000;

export type PatrolCommand =
  | { kind: 'roll'; speed: number; headingDeg: number }
  | { kind: 'rotate'; headingDeg: number }
  | { kind: 'stop' }
  | { kind: 'none' };
export type PatrolPhase = 'driving' | 'reversing' | 'turning';
type PatrolInput = { nowMs: number; collision: boolean; batteryState: number | null };
type PatrolResult = { command: PatrolCommand; status: 'running' | 'stopped'; phase: PatrolPhase };

export class PatrolBehavior {
  private readonly rng: Rng;
  private phase: PatrolPhase = 'driving';
  private heading: number;
  private startedAt?: number;
  private phaseEndsAt = 0;
  private stopped = false;

  constructor(seed: number, headingDeg = 0, private readonly maxDurationMs = PATROL_MAX_DURATION_MS) {
    this.rng = createRng(seed);
    this.heading = norm360(headingDeg);
  }

  step({ nowMs, collision, batteryState }: PatrolInput): PatrolResult {
    const first = this.startedAt === undefined;
    this.startedAt ??= nowMs;
    let command: PatrolCommand = { kind: 'none' };
    if (this.stopped) return { command, status: 'stopped', phase: this.phase };
    if (batteryState === CRITICAL_BATTERY_STATE || nowMs - this.startedAt >= this.maxDurationMs) {
      this.stopped = true;
      return { command: { kind: 'stop' }, status: 'stopped', phase: this.phase };
    }

    if (this.phase === 'driving' && collision) {
      this.phase = 'reversing';
      this.phaseEndsAt = nowMs + REVERSE_MS;
      command = { kind: 'roll', speed: REVERSE_SPEED, headingDeg: norm360(this.heading + 180) };
    } else if (this.phase === 'reversing' && nowMs >= this.phaseEndsAt) {
      this.phase = 'turning';
      this.phaseEndsAt = nowMs + TURN_MS;
      this.heading = norm360(this.heading + 100 + Math.floor(this.rng() * 101));
      command = { kind: 'rotate', headingDeg: this.heading };
    } else if (first || (this.phase === 'turning' && nowMs >= this.phaseEndsAt)) {
      this.phase = 'driving';
      command = { kind: 'roll', speed: DRIVE_SPEED, headingDeg: this.heading };
    }

    return { command, status: 'running', phase: this.phase };
  }
}
