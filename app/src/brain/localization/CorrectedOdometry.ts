import { wrapRad } from '../../shared/angles';
import type { OdometryDelta } from '../map/BaselineMapper';
import type { Pose } from '../map/params';
import { WALL_LINE_PARAMS, WallLineCorrector, type WallLineParams } from './WallLineCorrector';

const HOME: Readonly<Pose> = { x: 0, y: 0, theta: Math.PI / 2 };

/** What the baseline mapper gets for one locator sample. */
export type MapperOdometry =
  | { kind: 'delta'; odometry: OdometryDelta; reanchorM: number | null }
  /** The corrector re-integrated its history: set the pose directly, with no free-space painting. */
  | { kind: 'set'; pose: Pose; reanchorM: number | null };

/**
 * Turns absolute raw odometry (locator x, y in m and yaw-based theta) into the baseline mapper's input,
 * through a WallLineCorrector (doc 21). Shared by the app's LiveMap and the simulator tools, so the gate
 * measures the code the phone runs.
 */
export class CorrectedOdometry {
  readonly corrector: WallLineCorrector;
  private lastRaw?: Readonly<Pose>;
  private lastPose: Readonly<Pose> = HOME;
  /** Bounded loop-closure translation (m) added on top of the corrector's frame (ADR-037). */
  private ox = 0;
  private oy = 0;

  constructor(params: WallLineParams = WALL_LINE_PARAMS) {
    this.corrector = new WallLineCorrector(params);
  }

  get pose(): Readonly<Pose> {
    return this.lastPose;
  }

  /** A firmware collision, relative impact direction in rad (see relativeImpactRad). */
  contact(relImpactRad: number): void {
    this.corrector.addContact(relImpactRad);
  }

  next(tMs: number, raw: Readonly<Pose>): MapperOdometry {
    const previous = this.lastRaw ?? raw;
    this.lastRaw = raw;
    const corrected = this.corrector.update({
      tMs, dx: raw.x - previous.x, dy: raw.y - previous.y, dPsi: wrapRad(raw.theta - previous.theta),
    });
    const before = this.lastPose;
    const pose = { x: corrected.x + this.ox, y: corrected.y + this.oy, theta: corrected.theta };
    this.lastPose = pose;
    if (corrected.jumped) return { kind: 'set', pose, reanchorM: corrected.reanchorM };
    return {
      kind: 'delta', reanchorM: corrected.reanchorM,
      odometry: { dx: pose.x - before.x, dy: pose.y - before.y, dTheta: wrapRad(pose.theta - before.theta) },
    };
  }

  /**
   * Applies a bounded loop-closure translation (Phase 11D, ADR-037) and returns the corrected pose for
   * the mapper's setPose. Later samples continue from it, so no free space is painted across the jump.
   * Heading is left to the corrector.
   */
  shift(dx: number, dy: number): Readonly<Pose> {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return this.lastPose;
    this.ox += dx;
    this.oy += dy;
    this.lastPose = { ...this.lastPose, x: this.lastPose.x + dx, y: this.lastPose.y + dy };
    return this.lastPose;
  }

  /** The mapper re-anchored at home: the corrector starts over; odometry continues from the last sample. */
  reanchor(): void {
    this.corrector.reset();
    this.lastPose = HOME;
    this.ox = 0;
    this.oy = 0;
  }

  /** The robot's locator and heading restarted (reconnect): the next sample is a new baseline. */
  restartOdometry(): void {
    this.lastRaw = undefined;
  }
}

/**
 * Direction toward the obstacle relative to BB-8's heading (rad, counterclockwise) from a collision
 * packet's ax, ay. This is the simulator's convention (+X to the robot's right, +Y forward, the packet
 * reports the outward normal; tools/ml/rl/env.ts). UNVERIFIED on the real BB-8 (doc 03, doc 21 §8):
 * if it is wrong, the inlier score keeps the corrector on raw odometry.
 */
export function relativeImpactRad(ax: number, ay: number): number {
  return Math.atan2(ax, -ay);
}
