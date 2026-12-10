import { wrapRad } from '../../shared/angles';
import type { Pose } from '../map/params';
import { PLANNING_PARAMS, type Waypoint } from '../planning';
import { direction, distance, distanceAlong, roll, rotate } from './motion';
import { isScraping } from './safety';
import type { Behavior, BehaviorContext, BehaviorResult, WallFollowSide } from './types';

const REVERSE_M = 0.09;
const REVERSE_MS = 600;
const TURN_MS = 350;
const AWAY_RAD = 15 * Math.PI / 180;
const ARC_RAD = 8 * Math.PI / 180;
const ARC_INTERVAL_MS = 300;
const MAX_ARC_TURN_RAD = 210 * Math.PI / 180;
const MAX_ARC_M = 0.40;
const MAX_TOTAL_M = 1.5;
const MIN_CIRCUIT_M = 0.50;
const CONTACT_RADIUS_M = 0.15;

export function chooseWallFollowSide(pose: Readonly<Pose>, impactDirRad: number,
  frontiers: readonly Waypoint[]): WallFollowSide {
  let nearest: Waypoint | undefined;
  let minDistance = Infinity;
  for (const frontier of frontiers) {
    const d = distance(pose, frontier);
    if (d < minDistance) {
      minDistance = d;
      nearest = frontier;
    }
  }
  if (!nearest || minDistance === 0) return 'left';
  const toward = direction(pose, nearest);
  const impact = Number.isFinite(impactDirRad) ? impactDirRad : pose.theta;
  const leftError = Math.abs(wrapRad(toward - (impact - Math.PI / 2)));
  const rightError = Math.abs(wrapRad(toward - (impact + Math.PI / 2)));
  return rightError < leftError ? 'right' : 'left';
}

export class WallFollow implements Behavior {
  readonly name = 'WallFollow' as const;
  private readonly entry: Waypoint;
  private previousPose: Waypoint;
  private contact: Waypoint;
  private phase: 'reverse' | 'turn' | 'arc' = 'reverse';
  private deadline = 0;
  private reverseHeading = 0;
  private awayHeading = 0;
  private arcTurnRad = 0;
  private arcDistM = 0;
  private totalDistM = 0;

  constructor(readonly side: WallFollowSide, ctx: BehaviorContext) {
    this.entry = this.previousPose = this.contact = { ...ctx.pose };
    this.onContact(ctx, false);
  }

  get arcing(): boolean {
    return this.phase === 'arc';
  }

  step(ctx: BehaviorContext): BehaviorResult {
    const traveled = distance(this.previousPose, ctx.pose);
    this.previousPose = { ...ctx.pose };
    this.totalDistM += traveled;
    if (this.arcing) this.arcDistM += traveled;
    const side = this.side;
    const touching = ctx.collision && !ctx.duringAnimation;
    if (this.totalDistM >= MAX_TOTAL_M ||
        (this.totalDistM >= MIN_CIRCUIT_M && distance(ctx.pose, this.entry) < CONTACT_RADIUS_M) ||
        (this.arcing && !touching && (this.arcDistM > MAX_ARC_M || this.arcTurnRad > MAX_ARC_TURN_RAD))) {
      return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
    }

    if (this.arcing && touching) this.onContact(ctx, distance(ctx.pose, this.contact) < CONTACT_RADIUS_M);

    if (this.phase === 'reverse') {
      if (ctx.nowMs < this.deadline && distanceAlong(this.contact, ctx.pose, this.reverseHeading) < REVERSE_M) {
        return { command: roll(PLANNING_PARAMS.vMapping, this.reverseHeading), status: 'running', wallFollowSide: side };
      }
      this.phase = 'turn';
      this.deadline = ctx.nowMs + TURN_MS;
    }
    if (this.phase === 'turn') {
      if (ctx.nowMs < this.deadline && Math.abs(wrapRad(this.awayHeading - ctx.pose.theta)) >= PLANNING_PARAMS.turnExitRad) {
        return { command: rotate(this.awayHeading), status: 'running', wallFollowSide: side };
      }
      this.phase = 'arc';
      this.deadline = ctx.nowMs + ARC_INTERVAL_MS;
    }
    // Hold the heading during a possible scrape so the detector can observe a steady command.
    if (ctx.nowMs >= this.deadline && !isScraping(ctx)) {
      this.arcTurnRad += ARC_RAD;
      this.deadline = ctx.nowMs + ARC_INTERVAL_MS;
      if (this.arcTurnRad > MAX_ARC_TURN_RAD) {
        return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
      }
    }
    const heading = this.awayHeading + (side === 'left' ? this.arcTurnRad : -this.arcTurnRad);
    return { command: roll(PLANNING_PARAMS.vMapping, heading), status: 'running', wallFollowSide: side };
  }

  private onContact(ctx: BehaviorContext, concave: boolean): void {
    this.contact = { ...ctx.pose };
    const impact = Number.isFinite(ctx.impactDirRad) ? ctx.impactDirRad : ctx.pose.theta;
    const awaySign = this.side === 'left' ? -1 : 1;
    this.reverseHeading = impact + Math.PI;
    this.awayHeading = concave ? ctx.pose.theta + awaySign * Math.PI / 2
      : impact + awaySign * (Math.PI / 2 + AWAY_RAD);
    this.arcTurnRad = 0;
    this.arcDistM = 0;
    this.phase = 'reverse';
    this.deadline = ctx.nowMs + REVERSE_MS;
  }
}
