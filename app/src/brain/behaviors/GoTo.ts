import { PathFollower, PLANNING_PARAMS, planRoute, type PlanSuccess, type Waypoint } from '../planning';
import { distanceAlong, roll } from './motion';
import type { Behavior, BehaviorContext, BehaviorResult, BrainEvent } from './types';

const BACKOFF_M = 0.07;
const BACKOFF_MS = 300;
const MAX_REPLANS = 5;
const TARGET_TIMEOUT_MS = 30_000;

type GoToOptions = {
  safeRoute?: boolean;
  arrivalRadiusM?: number;
  speed?: number;
  initialRoute?: PlanSuccess;
};

export class GoTo implements Behavior {
  readonly name = 'GoTo' as const;
  readonly target: Waypoint;
  private readonly follower: PathFollower;
  private route?: PlanSuccess;
  private initialRoute?: PlanSuccess;
  private startedAt?: number;
  private replans = 0;
  private backoff?: { from: Waypoint; heading: number; until: number };

  constructor(target: Waypoint, private readonly options: GoToOptions = {}) {
    this.target = { ...target };
    this.initialRoute = options.initialRoute;
    this.follower = new PathFollower({
      ...PLANNING_PARAMS,
      arrivalStopRadiusM: options.arrivalRadiusM ?? PLANNING_PARAMS.arrivalStopRadiusM,
    });
  }

  get safeRoute(): boolean {
    return this.options.safeRoute ?? false;
  }

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.route?.waypoints;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    this.startedAt ??= ctx.nowMs;
    if (ctx.nowMs - this.startedAt >= TARGET_TIMEOUT_MS) return { command: { kind: 'stop' }, status: 'failed' };

    if (this.backoff) {
      const { from, heading, until } = this.backoff;
      if (ctx.nowMs < until && distanceAlong(from, ctx.pose, heading) < BACKOFF_M) {
        return { command: roll(PLANNING_PARAMS.vMapping, heading), status: 'running' };
      }
      this.backoff = undefined;
    } else if (ctx.collision && !ctx.duringAnimation) {
      return this.beginBackoff(ctx, Number.isFinite(ctx.impactDirRad) ? ctx.impactDirRad : ctx.pose.theta);
    }

    if (!this.route) {
      ctx.costMap.sync(ctx.grid);
      const route = this.initialRoute ?? planRoute(ctx.costMap, ctx.pose, this.target, { safeRoute: this.options.safeRoute });
      this.initialRoute = undefined;
      if (!route.ok) return { command: { kind: 'stop' }, status: 'failed' };
      this.route = route;
      this.follower.setRoute(route.waypoints, ctx.costMap.res);
    }

    const { command, arrived, stuck } = this.follower.step(ctx.pose, ctx.nowMs,
      Math.min(ctx.maxSpeed, this.options.speed ?? PLANNING_PARAMS.vNav));
    if (ctx.duringAnimation) this.follower.pause();
    else if (stuck) return this.beginBackoff(ctx, ctx.pose.theta, [{ kind: 'SoftCollision', t: ctx.nowMs }]);
    return { command, status: arrived ? 'succeeded' : 'running', plannedRoute: this.plannedRoute };
  }

  private beginBackoff(ctx: BehaviorContext, impact: number, events?: readonly BrainEvent[]): BehaviorResult {
    this.route = undefined;
    this.initialRoute = undefined;
    this.follower.pause();
    if (this.replans >= MAX_REPLANS) return { command: { kind: 'stop' }, status: 'failed', events };
    this.replans++;
    const heading = impact + Math.PI;
    this.backoff = { from: { ...ctx.pose }, heading, until: ctx.nowMs + BACKOFF_MS };
    return { command: roll(PLANNING_PARAMS.vMapping, heading), status: 'running', events };
  }
}
