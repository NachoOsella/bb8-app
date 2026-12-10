import { wrapRad } from '../../shared/angles';
import { PLANNING_PARAMS, planRoute, type Waypoint } from '../planning';
import { GoTo } from './GoTo';
import { direction, distance, driveToward } from './motion';
import type { Behavior, BehaviorContext, BehaviorResult } from './types';

const HOME = { x: 0, y: 0, theta: Math.PI / 2 };
const APPROACH_M = 0.20;
const APPROACH_DIRECTIONS = 16;
const APPROACH_ARRIVAL_M = 0.04;
const DOCK_ZONE_M = 0.25;
const DOCK_ARRIVAL_M = 0.06;
const DOCK_TIMEOUT_MS = 10_000;
const DOCK_STOP_SPEED_MPS = 0.02;

export class ReturnHome implements Behavior {
  readonly name = 'ReturnHome' as const;
  private approach?: GoTo;
  private dockStartedAt?: number;
  private firstImpact?: number;
  private probeHeading?: number;

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.approach?.plannedRoute;
  }

  get target(): Waypoint {
    return this.approach?.target ?? HOME;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    if (this.dockStartedAt === undefined) {
      if (!this.approach && distance(ctx.pose, HOME) >= DOCK_ZONE_M) {
        this.approach = this.planApproach(ctx);
        if (!this.approach) return { command: { kind: 'stop' }, status: 'failed' };
      }
      if (this.approach) {
        const result = this.approach.step(ctx);
        if (result.status !== 'succeeded') return result;
      }
      this.dockStartedAt = ctx.nowMs;
      this.approach = undefined;
    }

    if (ctx.nowMs - this.dockStartedAt >= DOCK_TIMEOUT_MS) return { command: { kind: 'stop' }, status: 'failed' };
    const d = distance(ctx.pose, HOME);
    // The unplanned final approach must stay in the docking area.
    if (d >= DOCK_ZONE_M) return { command: { kind: 'stop' }, status: 'failed' };
    const touching = ctx.collision && !ctx.duringAnimation;
    if (d < DOCK_ARRIVAL_M) {
      return touching || ctx.measuredSpeedMps < DOCK_STOP_SPEED_MPS
        ? this.arrive(ctx.nowMs)
        : { command: { kind: 'stop' }, status: 'running' };
    }

    const towardHome = direction(ctx.pose, HOME);
    if (touching) {
      const impact = Number.isFinite(ctx.impactDirRad) ? ctx.impactDirRad : ctx.pose.theta;
      if (this.firstImpact === undefined) {
        this.firstImpact = impact;
        this.probeHeading = impact + (Math.sin(towardHome - impact) >= 0 ? Math.PI / 2 : -Math.PI / 2);
      } else {
        const separation = Math.abs(wrapRad(impact - this.firstImpact));
        if (separation >= Math.PI / 4 && separation <= 3 * Math.PI / 4) return this.arrive(ctx.nowMs);
      }
    }
    return {
      command: driveToward(PLANNING_PARAMS.vApproach * Math.min(1, Math.max(0.4, d / APPROACH_M)),
        this.probeHeading ?? towardHome, ctx.pose.theta),
      status: 'running',
    };
  }

  private planApproach(ctx: BehaviorContext): GoTo | undefined {
    ctx.costMap.sync(ctx.grid);
    for (let step = 0; step < APPROACH_DIRECTIONS; step++) {
      // Try the home heading first, then its nearest alternatives, alternating sides.
      const turn = Math.ceil(step / 2) * (step % 2 === 0 ? -1 : 1);
      const theta = HOME.theta + turn * 2 * Math.PI / APPROACH_DIRECTIONS;
      const target = { x: HOME.x + APPROACH_M * Math.cos(theta), y: HOME.y + APPROACH_M * Math.sin(theta) };
      const route = planRoute(ctx.costMap, ctx.pose, target);
      if (route.ok) return new GoTo(target, { initialRoute: route, arrivalRadiusM: APPROACH_ARRIVAL_M });
    }
    return undefined;
  }

  private arrive(nowMs: number): BehaviorResult {
    return { command: { kind: 'stop' }, status: 'succeeded', events: [{ kind: 'ReanchorRequested', source: 'returnHome', t: nowMs }] };
  }
}
