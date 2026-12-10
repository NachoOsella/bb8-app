import { norm360, thetaRadToHeading, wrapRad } from '../../shared/angles';
import { MAP_PARAMS, type Pose } from '../map/params';
import { PLANNING_PARAMS, type PlanningParams, type Waypoint } from './params';

export type FollowerCommand =
  | { kind: 'rotate'; headingDeg: number }
  | { kind: 'roll'; speed: number; headingDeg: number }
  | { kind: 'stop' };
export type FollowerResult = { command: FollowerCommand; arrived: boolean; stuck: boolean };

type MotionSample = Waypoint & { nowMs: number };

export class PathFollower {
  private waypoints: readonly Waypoint[] = [];
  private cursor = 0;
  private waypointToleranceM = MAP_PARAMS.res * 0.4;
  private turning = false;
  private readonly history: MotionSample[] = [];

  constructor(private readonly params: PlanningParams = PLANNING_PARAMS) {}

  setRoute(waypoints: readonly Waypoint[], cellSizeM = MAP_PARAMS.res): void {
    this.waypoints = waypoints;
    this.waypointToleranceM = Math.min(this.params.lookaheadM, cellSizeM * 0.4);
    this.cursor = 0;
    this.turning = false;
    this.pause();
  }

  pause(): void {
    this.history.length = 0;
  }

  step(pose: Readonly<Pose>, nowMs: number, maxSpeed = this.params.vNav): FollowerResult {
    const final = this.waypoints[this.waypoints.length - 1];
    // Smoothed intermediate points are corners or inflation escapes. Visit their cells before advancing.
    const last = this.waypoints.length - 1;
    while (this.cursor < last && distance(pose, this.waypoints[this.cursor]!) <= this.waypointToleranceM) {
      this.cursor++;
      this.turning = true;
    }
    const arrived = final !== undefined && this.cursor === last && distance(pose, final) < this.params.arrivalStopRadiusM;
    if (!final || arrived || !Number.isFinite(maxSpeed) || maxSpeed < 1) {
      this.pause();
      return { command: { kind: 'stop' }, arrived, stuck: false };
    }

    const target = this.waypoints[this.cursor] ?? final;
    const thetaTarget = Math.atan2(target.y - pose.y, target.x - pose.x);
    const error = wrapRad(thetaTarget - pose.theta);
    const absError = Math.abs(error);
    if (this.turning && absError < this.params.turnExitRad) this.turning = false;
    else if (!this.turning && absError > this.params.turnEnterRad) this.turning = true;

    const headingDeg = norm360(Math.round(thetaRadToHeading(thetaTarget)));
    if (this.turning) {
      this.pause();
      return { command: { kind: 'rotate', headingDeg }, arrived: false, stuck: false };
    }

    const d = distance(pose, target);
    const approachSpeed = this.cursor === last
      ? Math.min(maxSpeed, Math.max(0.4 * this.params.vApproach, maxSpeed * d / this.params.arrivalSlowdownM))
      : maxSpeed * Math.max(0.4, Math.min(1, d / this.params.lookaheadM));
    const speed = Math.min(Math.floor(maxSpeed), Math.max(1, Math.round(approachSpeed * Math.cos(error))));
    return { command: { kind: 'roll', speed, headingDeg }, arrived: false, stuck: this.isStuck(pose, nowMs) };
  }

  private isStuck(pose: Readonly<Pose>, nowMs: number): boolean {
    const samples = this.history;
    const last = samples[samples.length - 1];
    if (last && nowMs < last.nowMs) this.pause();
    else if (last?.nowMs === nowMs) samples.pop();
    samples.push({ x: pose.x, y: pose.y, nowMs });

    const cutoff = nowMs - this.params.stuckWindowMs;
    let first = 0;
    while (samples[first + 1] && samples[first + 1]!.nowMs <= cutoff) first++;
    if (first > 0) samples.splice(0, first);
    const previous = samples[0]!;
    if (previous.nowMs > cutoff) return false;
    const next = samples[1];
    const fraction = next ? (cutoff - previous.nowMs) / (next.nowMs - previous.nowMs) : 0;
    const x = previous.x + fraction * ((next?.x ?? previous.x) - previous.x);
    const y = previous.y + fraction * ((next?.y ?? previous.y) - previous.y);
    return Math.hypot(pose.x - x, pose.y - y) < this.params.stuckMinTravelM;
  }
}

function distance(a: Waypoint, b: Waypoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}
