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
// Driving alone tilts the carriage below 0.5 g for up to 500 ms and dips a lone sample below 0.45 g
// (BB-533B, 2026-12-10), so every lift signal must outlast that. Doc 08 §6.
const FREE_FALL_G = 0.45;
const FREE_FALL_MS = 250;
const TIPPED_MAX_G = 0.5;
const TIPPED_MS = 800;
const UPRIGHT_MIN_G = 0.85;
const UPRIGHT_MAX_G = 1.15;
const SPIN_MS = 300;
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
  private fallingSince?: number;
  private tippedSince?: number;
  private spinningSince?: number;
  private previousPose?: Waypoint;

  reset(): void {
    this.fallingSince = this.tippedSince = this.spinningSince = undefined;
    this.previousPose = undefined;
  }

  step({ accel, pose, nowMs, commandedSpeedMps }: BehaviorContext): boolean {
    const previous = this.previousPose;
    this.previousPose = { x: pose.x, y: pose.y };
    if (!accel || ![accel.ax, accel.ay, accel.az].every(Number.isFinite) ||
        (accel.ax === 0 && accel.ay === 0 && accel.az === 0)) {
      this.fallingSince = this.tippedSince = this.spinningSince = undefined;
      return false;
    }
    const horizontal = Math.hypot(accel.ax, accel.ay);
    const vertical = Math.abs(accel.az);
    const advancing = previous !== undefined && (previous.x !== pose.x || previous.y !== pose.y);
    const falling = Math.hypot(horizontal, vertical) < FREE_FALL_G;
    // Signed: upright reads +1 g, upside down −1 g.
    const tipped = accel.az < TIPPED_MAX_G;
    const spinning = commandedSpeedMps > MIN_COMMAND_MPS && advancing && horizontal < NEAR_ZERO_HORIZONTAL_G &&
      (vertical < UPRIGHT_MIN_G || vertical > UPRIGHT_MAX_G);

    this.fallingSince = falling ? this.fallingSince ?? nowMs : undefined;
    this.tippedSince = tipped ? this.tippedSince ?? nowMs : undefined;
    this.spinningSince = spinning ? this.spinningSince ?? nowMs : undefined;
    return lasted(this.fallingSince, nowMs, FREE_FALL_MS) || lasted(this.tippedSince, nowMs, TIPPED_MS) ||
      lasted(this.spinningSince, nowMs, SPIN_MS);
  }
}

function lasted(since: number | undefined, nowMs: number, ms: number): boolean {
  return since !== undefined && nowMs - since >= ms;
}
