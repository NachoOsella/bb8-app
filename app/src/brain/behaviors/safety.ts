import type { Waypoint } from '../planning';
import type { BehaviorCommand, BehaviorContext } from './types';

export const BATTERY_LOW = 3;
export const BATTERY_CRITICAL = 4;

const MIN_COMMAND_MPS = 0.10;
const STALL_SPEED_MPS = 0.02;
const STALL_MS = 400;
const SCRAPE_MS = 300;
const COMMAND_GRACE_MS = 500;
const SCRAPE_RATIO = 0.4;
const FREE_FALL_G = 0.4;
const UPRIGHT_MIN_G = 0.85;
const UPRIGHT_MAX_G = 1.15;
const TILT_MS = 400;
const NEAR_ZERO_HORIZONTAL_G = 0.05;

export function isScraping(ctx: BehaviorContext): boolean {
  return ctx.commandedSpeedMps > 0 && ctx.measuredSpeedMps < SCRAPE_RATIO * ctx.commandedSpeedMps;
}

export class SoftCollisionDetector {
  private command?: Exclude<BehaviorCommand, { kind: 'none' }>;
  private changedAt?: number;
  private stalledSince?: number;

  reset(nowMs: number): void {
    this.command = undefined;
    this.changedAt = nowMs;
    this.stalledSince = undefined;
  }

  observeCommand(command: BehaviorCommand, nowMs: number): void {
    if (command.kind === 'none') return;
    const previous = this.command;
    if (previous?.kind !== command.kind ||
        (previous.kind === 'roll' && command.kind === 'roll' &&
          (previous.speed !== command.speed || previous.headingDeg !== command.headingDeg)) ||
        (previous.kind === 'rotate' && command.kind === 'rotate' && previous.headingDeg !== command.headingDeg)) {
      this.changedAt = nowMs;
      this.stalledSince = undefined;
    }
    this.command = command;
  }

  step(ctx: BehaviorContext, wallFollowScrape = false): boolean {
    this.changedAt ??= ctx.nowMs;
    if (ctx.duringAnimation) this.changedAt = ctx.nowMs;
    const stalled = wallFollowScrape ? isScraping(ctx)
      : ctx.commandedSpeedMps > MIN_COMMAND_MPS && ctx.measuredSpeedMps < STALL_SPEED_MPS;
    if (ctx.collision || ctx.duringAnimation || !stalled || ctx.nowMs - this.changedAt < COMMAND_GRACE_MS) {
      this.stalledSince = undefined;
      return false;
    }
    this.stalledSince ??= ctx.nowMs;
    const elapsed = ctx.nowMs - this.stalledSince;
    if (wallFollowScrape ? elapsed < SCRAPE_MS : elapsed <= STALL_MS) return false;

    this.stalledSince = undefined;
    return true;
  }
}

export class LiftedDetector {
  private tiltedSince?: number;
  private previousPose?: Waypoint;

  reset(): void {
    this.tiltedSince = undefined;
    this.previousPose = undefined;
  }

  step(ctx: BehaviorContext): boolean {
    const previous = this.previousPose;
    this.previousPose = { x: ctx.pose.x, y: ctx.pose.y };
    const accel = ctx.accel;
    if (!accel || ![accel.ax, accel.ay, accel.az].every(Number.isFinite) ||
        (accel.ax === 0 && accel.ay === 0 && accel.az === 0)) {
      this.tiltedSince = undefined;
      return false;
    }
    const horizontal = Math.hypot(accel.ax, accel.ay);
    const vertical = Math.abs(accel.az);
    if (vertical < UPRIGHT_MIN_G) this.tiltedSince ??= ctx.nowMs;
    else this.tiltedSince = undefined;

    const advancing = previous !== undefined && (previous.x !== ctx.pose.x || previous.y !== ctx.pose.y);
    return Math.hypot(horizontal, vertical) < FREE_FALL_G ||
      (this.tiltedSince !== undefined && ctx.nowMs - this.tiltedSince >= TILT_MS) ||
      (ctx.commandedSpeedMps > MIN_COMMAND_MPS && advancing && horizontal < NEAR_ZERO_HORIZONTAL_G &&
        (vertical < UPRIGHT_MIN_G || vertical > UPRIGHT_MAX_G));
  }
}
