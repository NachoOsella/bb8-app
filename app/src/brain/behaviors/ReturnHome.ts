import { wrapRad } from '../../shared/angles';
import { CostMap, PLANNING_PARAMS, planRoute, type Waypoint } from '../planning';
import { GoTo } from './GoTo';
import { direction, distance, driveToward, roll } from './motion';
import type { Behavior, BehaviorContext, BehaviorResult } from './types';

const HOME = { x: 0, y: 0, theta: Math.PI / 2 };
const APPROACH_M = 0.20;
const APPROACH_DIRECTIONS = 16;
const APPROACH_ARRIVAL_M = 0.04;
const DOCK_ZONE_M = 0.25;
const DOCK_ARRIVAL_M = 0.06;
const DOCK_TIMEOUT_MS = 10_000;
const DOCK_STOP_SPEED_MPS = 0.02;

// Persistent mode (doc 21, "Better localization & return home"): on a failure, reset and drive straight
// toward home for a while, backing off and sidestepping on each touch (drifted "phantom" walls on the map
// are pushed through by touch), then plan again; from the second failure on, plan with less inflation.
// The controller's lift, STOP and critical-battery stops still end it at once; PERSIST_MAX_MS is a backstop
// for a battery that never reports.
const PERSIST_MAX_MS = 5 * 60_000;
const DIRECT_MS = 6_000;
const DIRECT_END_M = 0.22;
const DIRECT_BACKOFF_MS = 400;
const DIRECT_SIDESTEP_MS = 1_500;
const RELAXED_AFTER_FAILURES = 2;
const RELAXED_PARAMS = { ...PLANNING_PARAMS, hardInflationCells: 0 };

type DirectApproach = { until: number; phase: 'go' | 'back' | 'side'; phaseUntil: number; side: 1 | -1; impact: number };

export class ReturnHome implements Behavior {
  readonly name = 'ReturnHome' as const;
  private approach?: GoTo;
  private dockStartedAt?: number;
  private firstImpact?: number;
  private probeHeading?: number;
  private direct?: DirectApproach;
  private persistentSince?: number;
  private relaxedCostMap?: CostMap;
  private dockedByWallsFlag = false;
  /** Failures retried in persistent mode (evaluation and recordings). */
  retries = 0;

  private readonly arrivalRadiusM: number;

  constructor(options: { preciseDock?: boolean } = {}) {
    this.arrivalRadiusM = options.preciseDock ? APPROACH_ARRIVAL_M : DOCK_ARRIVAL_M;
  }

  /** True only when docking completed via two orthogonal home-wall contacts (physical evidence). */
  get dockedByWalls(): boolean {
    return this.dockedByWallsFlag;
  }

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.approach?.plannedRoute;
  }

  get target(): Waypoint {
    return this.approach?.target ?? HOME;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    if (!ctx.persistentReturnHome) return this.classicStep(ctx);
    this.persistentSince ??= ctx.nowMs;
    const direct = this.direct && this.directStep(this.direct, ctx);
    if (direct) return direct;
    const result = this.classicStep(ctx);
    if (result.status !== 'failed' || ctx.nowMs - this.persistentSince >= PERSIST_MAX_MS) return result;
    this.retries++;
    this.approach = undefined;
    this.dockStartedAt = undefined;
    this.firstImpact = undefined;
    this.probeHeading = undefined;
    this.dockedByWallsFlag = false;
    this.direct = { until: ctx.nowMs + DIRECT_MS, phase: 'go', phaseUntil: 0, side: this.retries % 2 ? 1 : -1, impact: 0 };
    return { command: { kind: 'stop' }, status: 'running' };
  }

  /** The straight "bug" drive toward home after a failure; undefined once it ends. */
  private directStep(d: DirectApproach, ctx: BehaviorContext): BehaviorResult | undefined {
    if (ctx.nowMs >= d.until || distance(ctx.pose, HOME) < DIRECT_END_M) {
      this.direct = undefined;
      return undefined;
    }
    const touching = ctx.collision && !ctx.duringAnimation;
    if (touching && d.phase === 'go') {
      d.phase = 'back';
      d.phaseUntil = ctx.nowMs + DIRECT_BACKOFF_MS;
      d.impact = Number.isFinite(ctx.impactDirRad) ? ctx.impactDirRad : ctx.pose.theta;
    }
    if (d.phase === 'back') {
      if (ctx.nowMs < d.phaseUntil) return { command: roll(PLANNING_PARAMS.vMapping, d.impact + Math.PI), status: 'running' };
      d.phase = 'side';
      d.phaseUntil = ctx.nowMs + DIRECT_SIDESTEP_MS;
    }
    if (d.phase === 'side') {
      if (ctx.nowMs < d.phaseUntil && !touching) {
        return {
          command: driveToward(PLANNING_PARAMS.vMapping, wrapRad(d.impact + d.side * Math.PI / 2), ctx.pose.theta),
          status: 'running',
        };
      }
      d.phase = 'go';
    }
    return { command: driveToward(PLANNING_PARAMS.vMapping, direction(ctx.pose, HOME), ctx.pose.theta), status: 'running' };
  }

  private classicStep(ctx: BehaviorContext): BehaviorResult {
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
    if (d < this.arrivalRadiusM) {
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
        if (separation >= Math.PI / 4 && separation <= 3 * Math.PI / 4) {
          this.dockedByWallsFlag = true;
          return this.arrive(ctx.nowMs);
        }
      }
    }
    return {
      command: driveToward(PLANNING_PARAMS.vApproach * Math.min(1, Math.max(0.4, d / APPROACH_M)),
        this.probeHeading ?? towardHome, ctx.pose.theta),
      status: 'running',
    };
  }

  private planApproach(ctx: BehaviorContext): GoTo | undefined {
    // Unknown cells are always allowed (safeRoute off); after repeated failures drifted walls inflate less.
    const costMap = ctx.persistentReturnHome && this.retries >= RELAXED_AFTER_FAILURES
      ? (this.relaxedCostMap ??= new CostMap(undefined, RELAXED_PARAMS)) : ctx.costMap;
    costMap.sync(ctx.grid);
    for (let step = 0; step < APPROACH_DIRECTIONS; step++) {
      // Try the home heading first, then its nearest alternatives, alternating sides.
      const turn = Math.ceil(step / 2) * (step % 2 === 0 ? -1 : 1);
      const theta = HOME.theta + turn * 2 * Math.PI / APPROACH_DIRECTIONS;
      const target = { x: HOME.x + APPROACH_M * Math.cos(theta), y: HOME.y + APPROACH_M * Math.sin(theta) };
      const route = planRoute(costMap, ctx.pose, target);
      if (route.ok) return new GoTo(target, { initialRoute: route, arrivalRadiusM: APPROACH_ARRIVAL_M });
    }
    return undefined;
  }

  private arrive(nowMs: number): BehaviorResult {
    return { command: { kind: 'stop' }, status: 'succeeded', events: [{ kind: 'ReanchorRequested', source: 'returnHome', t: nowMs }] };
  }
}
