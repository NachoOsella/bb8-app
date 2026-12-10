import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import { FrontierBlacklist, FrontierTracker, PLANNING_PARAMS, type FrontierCandidate, type Waypoint } from '../planning';
import { GoTo } from './GoTo';
import { distance, roll } from './motion';
import type { Behavior, BehaviorContext, BehaviorResult, BrainEvent } from './types';

const FRONTIER_REFRESH_MS = 2_000;

export class Explore implements Behavior {
  readonly name = 'Explore' as const;
  private readonly tracker = new FrontierTracker();
  private readonly blacklist = new FrontierBlacklist();
  private nextRefresh = -Infinity;
  private retryAt?: number;
  private candidates: readonly FrontierCandidate[] = [];
  private active?: GoTo;
  private stuckTarget?: Waypoint;
  private discovering = true;
  private discoveryHeading?: number;

  get frontiers(): readonly Waypoint[] {
    return this.candidates.map(candidate => candidate.target);
  }

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.active?.plannedRoute;
  }

  resetNavigation(afterContact = false): void {
    this.active = undefined;
    this.nextRefresh = -Infinity;
    this.discoveryHeading = undefined;
    if (afterContact) this.discovering = false;
  }

  recordContact(nowMs: number): readonly BrainEvent[] {
    const events: BrainEvent[] = [];
    if (this.active) {
      this.stuckTarget = this.active.target;
      this.recordFailure(this.stuckTarget, nowMs, events);
      this.candidates = this.candidates.filter(({ target }) => !this.blacklist.isBlocked(target, nowMs));
    }
    return events;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    const events: BrainEvent[] = [];
    if (ctx.newObstacle) this.resetNavigation();
    if (this.discovering && this.discoveryHeading === undefined) {
      ctx.grid.forEachChunk((_cx, _cy, _revision, cells) => {
        if (this.discovering && cells.some(l => l / LOG_ODDS_SCALE < PLANNING_PARAMS.frontierFreeMaxL)) {
          this.discovering = false;
        }
      });
    }
    if (this.discovering) {
      this.discoveryHeading ??= ctx.pose.theta;
      return { command: roll(PLANNING_PARAMS.vMapping, this.discoveryHeading), status: 'running', events };
    }
    if (ctx.nowMs >= this.nextRefresh) this.refresh(ctx, events);

    let navigate = this.active;
    if (!navigate) navigate = this.pickTarget(ctx);
    if (navigate) {
      const result = navigate.step(ctx);
      events.push(...(result.events ?? []));
      if (result.status === 'running' || result.events?.some(event => event.kind === 'SoftCollision')) {
        return { ...result, events, frontiers: this.frontiers };
      }

      const failedTarget = result.status === 'failed' ? navigate.target : undefined;
      if (failedTarget) this.recordFailure(failedTarget, ctx.nowMs, events);
      this.resetNavigation();
      this.refresh(ctx, events, failedTarget);
      if (this.pickTarget(ctx, failedTarget)) {
        return { command: { kind: 'stop' }, status: 'running', events, frontiers: this.frontiers };
      }
    }

    return { command: { kind: 'stop' }, status: this.retryAt === undefined ? 'succeeded' : 'running',
      events, frontiers: this.frontiers };
  }

  private refresh(ctx: BehaviorContext, events: BrainEvent[], failedTarget = this.stuckTarget): void {
    this.nextRefresh = ctx.nowMs + FRONTIER_REFRESH_MS;
    this.tracker.sync(ctx.grid);
    const { ranked, failures, retryAt } = this.tracker.rank(ctx.costMap, ctx.pose, { nowMs: ctx.nowMs, blacklist: this.blacklist });
    this.retryAt = retryAt;
    const reported: Waypoint[] = failedTarget ? [failedTarget] : [];
    for (const { target } of failures) {
      // Nearby medians share a blacklist entry; count this planning pass only once for that area.
      if (reported.some(point => distance(point, target) <= PLANNING_PARAMS.frontierBlacklistRadiusM)) continue;
      this.recordFailure(target, ctx.nowMs, events);
      reported.push(target);
    }
    this.candidates = ranked.filter(({ target }) => {
      const until = this.blacklist.blockedUntil(target, ctx.nowMs);
      if (until === ctx.nowMs) return true;
      this.retryAt = Math.min(this.retryAt ?? Infinity, until);
      return false;
    });
    if (this.retryAt !== undefined) this.nextRefresh = Math.min(this.nextRefresh, this.retryAt);
  }

  private pickTarget(ctx: BehaviorContext, failedTarget = this.stuckTarget): GoTo | undefined {
    this.stuckTarget = undefined;
    const arrivalRadiusM = ctx.costMap.res / 2;
    const reachable = this.candidates.filter(({ target }) => distance(target, ctx.pose) >= arrivalRadiusM);
    const candidate = failedTarget
      ? reachable.find(({ target }) => distance(target, failedTarget) > PLANNING_PARAMS.frontierBlacklistRadiusM) ?? reachable[0]
      : reachable[0];
    if (!candidate) return undefined;
    this.active = new GoTo(candidate.target, {
      initialRoute: candidate.route, arrivalRadiusM, speed: PLANNING_PARAMS.vMapping,
    });
    return this.active;
  }

  private recordFailure(target: Waypoint, nowMs: number, events: BrainEvent[]): void {
    if (this.blacklist.isBlocked(target, nowMs)) return;
    this.blacklist.recordFailure(target, nowMs);
    if (this.blacklist.isBlocked(target, nowMs)) events.push({ kind: 'FrontierBlacklisted', ...target, t: nowMs });
  }
}
