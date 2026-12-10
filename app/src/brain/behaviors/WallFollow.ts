import { wrapRad } from '../../shared/angles';
import type { Pose } from '../map/params';
import { PLANNING_PARAMS, type Waypoint } from '../planning';
import { direction, distance, distanceAlong, roll, rotate } from './motion';
import { isScraping } from './safety';
import type { Behavior, BehaviorContext, BehaviorResult, WallFollowSide } from './types';

const REVERSE_M = 0.09;
const REVERSE_MS = 600;
const TURN_MS = 350;
const AWAY_RAD = 5 * Math.PI / 180;
const ARC_RAD = 8 * Math.PI / 180;
const ARC_INTERVAL_MS = 100;
const MAX_ARC_TURN_RAD = 210 * Math.PI / 180;
const MAX_ARC_M = 0.50;
const MAX_TRACE_M = 16;
const MAX_TRACE_MS = 180_000;
const MAX_KNOWN_CONTACTS = 3;
const MIN_CIRCUIT_M = 0.65;
const CORNER_TURN_RAD = Math.PI / 4;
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
  private readonly endAt: number;
  private previousPose: Waypoint;
  private contact: Waypoint;
  private contactHeading?: number;
  private phase: 'orientReverse' | 'reverse' | 'turn' | 'arc' = 'reverse';
  private deadline = 0;
  private reverseHeading = 0;
  private awayHeading = 0;
  private arcTurnRad = 0;
  private arcDistM = 0;
  private traceDistM = 0;
  private finishing = false;
  private knownContacts = 0;

  constructor(readonly side: WallFollowSide, ctx: BehaviorContext) {
    this.entry = this.previousPose = this.contact = { ...ctx.pose };
    this.endAt = ctx.nowMs + MAX_TRACE_MS;
    this.onContact(ctx);
  }

  get arcing(): boolean {
    return this.phase === 'arc';
  }

  step(ctx: BehaviorContext): BehaviorResult {
    const traveled = distance(this.previousPose, ctx.pose);
    this.previousPose = { ...ctx.pose };
    if (this.arcing) this.arcDistM += traveled;
    const side = this.side;
    const touching = ctx.collision && !ctx.duringAnimation;
    if (ctx.nowMs >= this.endAt) return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
    if (this.arcing && touching) {
      this.traceDistM += distance(ctx.pose, this.contact);
      this.knownContacts = ctx.newObstacle === false ? this.knownContacts + 1 : 0;
      this.finishing = this.traceDistM >= MAX_TRACE_M || this.knownContacts >= MAX_KNOWN_CONTACTS ||
        (this.traceDistM >= MIN_CIRCUIT_M && distance(ctx.pose, this.entry) < CONTACT_RADIUS_M);
      this.onContact(ctx);
    } else if (this.arcing && this.arcDistM > MAX_ARC_M) {
      return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
    }

    if (this.phase === 'orientReverse') {
      if (ctx.nowMs < this.deadline && Math.abs(wrapRad(this.awayHeading - ctx.pose.theta)) >= PLANNING_PARAMS.turnExitRad) {
        return { command: rotate(this.awayHeading), status: 'running', wallFollowSide: side };
      }
      this.phase = 'reverse';
      this.deadline = ctx.nowMs + REVERSE_MS;
    }
    if (this.phase === 'reverse') {
      if (ctx.nowMs < this.deadline && distanceAlong(this.contact, ctx.pose, this.reverseHeading) < REVERSE_M) {
        return { command: roll(PLANNING_PARAMS.vMapping, this.reverseHeading), status: 'running', wallFollowSide: side };
      }
      if (this.finishing) return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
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

  private onContact(ctx: BehaviorContext): void {
    const impact = Number.isFinite(ctx.impactDirRad) ? ctx.impactDirRad : ctx.pose.theta;
    const awaySign = this.side === 'left' ? -1 : 1;
    const turn = this.contactHeading === undefined ? 0 : wrapRad(impact - this.contactHeading);
    const concave = turn * awaySign > CORNER_TURN_RAD && distance(ctx.pose, this.contact) < CONTACT_RADIUS_M;
    this.contact = { ...ctx.pose };
    this.contactHeading = impact;
    this.reverseHeading = impact + Math.PI - (concave ? turn / 2 : 0);
    this.awayHeading = impact + awaySign * (Math.PI / 2 + AWAY_RAD);
    this.arcTurnRad = 0;
    this.arcDistM = 0;
    // A near head-on hit can make the shortest reverse turn continue the arc.
    // Turn via the away heading to back out on the same side instead of winding up another full rotation.
    const reverseTurn = wrapRad(this.reverseHeading - ctx.pose.theta);
    const orient = reverseTurn * awaySign < 0 && Math.abs(reverseTurn) > Math.PI / 2;
    this.phase = orient ? 'orientReverse' : 'reverse';
    this.deadline = ctx.nowMs + (orient ? TURN_MS : REVERSE_MS);
  }
}
