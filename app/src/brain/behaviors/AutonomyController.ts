import { norm360 } from '../../shared/angles';
import type { Waypoint } from '../planning';
import { Explore } from './Explore';
import { GoTo } from './GoTo';
import { Relocalize } from './Relocalize';
import { RlExplore, type ExploreDecider, type RlExploreStats } from './RlExplore';
import { ReturnHome } from './ReturnHome';
import { chooseWallFollowSide, WallFollow } from './WallFollow';
import { BATTERY_CRITICAL, BATTERY_LOW, LiftedDetector, SoftCollisionDetector } from './safety';
import type { ExploreActionName } from './rlObservation';
import type { AutonomyMode, BehaviorCommand, BehaviorContext, BehaviorName, BehaviorResult, BrainEvent, WallFollowSide } from './types';

const MODES = { Explore: 'explore', RlExplore: 'explore', WallFollow: 'wallFollow', GoTo: 'goTo', ReturnHome: 'returnHome', Relocalize: 'relocalize' } as const;

type Navigation = Explore | RlExplore | GoTo | ReturnHome;
type ActiveBehavior = Navigation | Relocalize | WallFollow;
type Transition = Omit<Extract<BrainEvent, { kind: 'BehaviorChanged' }>, 't'>;

export class AutonomyController {
  private active?: ActiveBehavior;
  private suspended?: Navigation;
  private readonly softCollision = new SoftCollisionDetector();
  private readonly liftedDetector = new LiftedDetector();
  private readonly transitions: Transition[] = [];
  private resetSoftCollision = false;
  private stopPending = false;
  private liftedLatch = false;
  private lastWallFollow?: WallFollow;
  private rlExplore?: RlExplore;

  get mode(): AutonomyMode {
    return this.active ? MODES[this.active.name] : 'idle';
  }

  get behaviorName(): BehaviorName {
    return this.active?.name ?? 'Manual';
  }

  get wallFollowSide(): WallFollowSide | undefined {
    return this.activeWallFollow?.side;
  }

  /** RlExplore's current high-level action, if the RL policy is driving exploration. */
  get rlAction(): ExploreActionName | undefined {
    return this.active?.name === 'RlExplore' ? this.active.action : undefined;
  }

  /** Decision counters of the latest RL exploration, kept after it ends (evaluation and session metadata). */
  get rlStats(): Readonly<RlExploreStats> | undefined {
    return this.rlExplore?.stats;
  }

  /** The active wall follower, including one run by RlExplore for a WallFollow action. */
  private get activeWallFollow(): WallFollow | undefined {
    return this.active?.name === 'WallFollow' ? this.active
      : this.active?.name === 'RlExplore' ? this.active.wallFollow : undefined;
  }

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.active && this.active.name !== 'WallFollow' ? this.active.plannedRoute : undefined;
  }

  get frontiers(): readonly Waypoint[] {
    const explore = this.active?.name === 'Explore' || this.active?.name === 'RlExplore' ? this.active
      : this.suspended?.name === 'Explore' || this.suspended?.name === 'RlExplore' ? this.suspended : undefined;
    return explore?.frontiers ?? [];
  }

  get goToTarget(): Waypoint | undefined {
    return this.active?.name === 'GoTo' ? this.active.target : undefined;
  }

  get lifted(): boolean {
    return this.liftedLatch;
  }

  get pauseMapping(): boolean {
    return this.liftedLatch;
  }

  /** Classic Explore by default; with a decider, RlExplore picks high-level actions (doc 18 §4). */
  startExplore(options?: { decide?: ExploreDecider }): void {
    if (!options?.decide) {
      this.start(new Explore());
      return;
    }
    this.rlExplore = new RlExplore(options.decide);
    this.start(this.rlExplore);
  }

  startGoTo(target: Waypoint, safeRoute = false): void {
    this.start(new GoTo(target, { safeRoute }));
  }

  startReturnHome(): void {
    this.start(new ReturnHome());
  }

  stop(): void {
    this.stopPending = true;
    this.suspended = undefined;
    this.changeBehavior(undefined, 'stop');
  }

  clearLifted(): void {
    this.liftedLatch = false;
    this.liftedDetector.reset();
  }

  step(ctx: BehaviorContext): BehaviorResult {
    const events: BrainEvent[] = [];
    if (this.liftedDetector.step(ctx) && !this.liftedLatch) {
      this.liftedLatch = true;
      events.push({ kind: 'Lifted', t: ctx.nowMs });
    }
    if (this.liftedLatch || ctx.batteryState === BATTERY_CRITICAL) {
      this.suspended = undefined;
      this.changeBehavior(undefined, this.liftedLatch ? 'lifted' : 'criticalBattery');
      this.stopPending = false;
      return this.finish(ctx, { command: { kind: 'stop' }, status: 'failed' }, events);
    }
    if (!this.active) {
      const command: BehaviorCommand = this.stopPending ? { kind: 'stop' } : { kind: 'none' };
      this.stopPending = false;
      return this.finish(ctx, { command, status: 'running' }, events);
    }

    if (ctx.batteryState === BATTERY_LOW && this.active.name !== 'ReturnHome' &&
        !(this.active.name === 'Relocalize' && this.suspended?.name === 'ReturnHome')) {
      this.suspended = undefined;
      this.changeBehavior(new ReturnHome(), 'lowBattery');
      return this.finish(ctx, { command: { kind: 'stop' }, status: 'running' }, events);
    }

    const behavior = this.active;
    const wallFollow = this.activeWallFollow;
    const softContact = !this.resetSoftCollision && (!wallFollow || wallFollow.arcing) &&
      this.softCollision.step(ctx, wallFollow !== undefined);
    if (softContact) events.push({ kind: 'SoftCollision', t: ctx.nowMs });
    const touching = !ctx.duringAnimation && (ctx.collision || softContact);
    const motionContext: BehaviorContext = {
      ...ctx,
      collision: touching,
      impactDirRad: ctx.collision && Number.isFinite(ctx.impactDirRad) ? ctx.impactDirRad : ctx.pose.theta,
    };

    if (behavior.name === 'Explore' && touching) {
      return this.beginWallFollow(behavior, motionContext, events);
    }
    if (ctx.lost && behavior.name !== 'Relocalize' && behavior.name !== 'WallFollow' && !wallFollow) {
      this.suspended = behavior;
      this.changeBehavior(new Relocalize(), 'lost');
      return this.finish(ctx, { command: { kind: 'stop' }, status: 'running' }, events);
    }

    const result = behavior.step(motionContext);
    events.push(...(result.events ?? []));
    if (behavior.name === 'Explore' && result.events?.some(event => event.kind === 'SoftCollision')) {
      return this.beginWallFollow(behavior, { ...motionContext, collision: true }, events);
    }
    if (result.status !== 'running') {
      if ((behavior.name === 'Explore' || behavior.name === 'RlExplore') && result.status === 'succeeded') {
        this.changeBehavior(new ReturnHome(), 'explorationComplete');
      } else if ((behavior.name === 'Relocalize' || behavior.name === 'WallFollow') && result.status === 'succeeded') {
        this.resumeNavigation(behavior.name === 'WallFollow');
      } else {
        this.suspended = undefined;
        this.changeBehavior(undefined, result.status);
      }
    }
    return this.finish(ctx, result, events);
  }

  private start(behavior: Navigation): void {
    if (this.liftedLatch) return;
    this.suspended = undefined;
    this.stopPending = false;
    this.changeBehavior(behavior, 'intent');
  }

  private beginWallFollow(explore: Explore, ctx: BehaviorContext, events: BrainEvent[]): BehaviorResult {
    events.push(...explore.recordContact(ctx.nowMs));
    const side = chooseWallFollowSide(ctx.pose, ctx.impactDirRad, explore.frontiers);
    this.suspended = explore;
    const wallFollow = new WallFollow(side, ctx);
    this.changeBehavior(wallFollow, 'collision');
    return this.finish(ctx, wallFollow.step(ctx), events);
  }

  private resumeNavigation(afterWallFollow: boolean): void {
    const suspended = this.suspended;
    this.suspended = undefined;
    if (suspended?.name === 'Explore') suspended.resetNavigation(afterWallFollow);
    if (suspended?.name === 'RlExplore') suspended.resetNavigation();
    // A corrected pose invalidates the old route and any partially completed docking maneuver.
    const resumed = suspended?.name === 'GoTo' ? new GoTo(suspended.target, { safeRoute: suspended.safeRoute })
      : suspended?.name === 'ReturnHome' ? new ReturnHome() : suspended;
    this.changeBehavior(resumed, afterWallFollow ? 'wallFollowComplete' : 'relocalized');
  }

  private changeBehavior(to: ActiveBehavior | undefined, reason: string): void {
    const from = this.behaviorName;
    this.resetSoftCollision ||= this.active !== to;
    this.active = to;
    const name = this.behaviorName;
    if (from !== name) this.transitions.push({ kind: 'BehaviorChanged', from, to: name, reason });
  }

  private finish(ctx: BehaviorContext, result: BehaviorResult, events: BrainEvent[]): BehaviorResult {
    const { nowMs } = ctx;
    // RlExplore starts and ends its own wall follower without a behavior change.
    if (this.activeWallFollow !== this.lastWallFollow) {
      this.lastWallFollow = this.activeWallFollow;
      this.resetSoftCollision = true;
    }
    if (this.resetSoftCollision) {
      this.softCollision.reset(nowMs);
      this.resetSoftCollision = false;
    }
    events.unshift(...this.transitions.splice(0).map(event => ({ ...event, t: nowMs })));
    let { command } = result;
    if (command.kind === 'roll' || command.kind === 'rotate') {
      const headingDeg = norm360(command.headingDeg);
      if (!Number.isFinite(headingDeg)) command = { kind: 'stop' };
      else if (command.kind === 'rotate') command = { kind: 'rotate', headingDeg };
      else {
        const speed = Math.floor(Math.min(ctx.maxSpeed, command.speed));
        command = speed > 0 && Number.isFinite(speed) ? { kind: 'roll', speed, headingDeg } : { kind: 'stop' };
      }
    }
    this.softCollision.observeCommand(command, nowMs);
    return {
      command, status: this.active ? 'running' : result.status, events,
      plannedRoute: this.plannedRoute,
      frontiers: this.frontiers,
      wallFollowSide: this.wallFollowSide,
    };
  }
}
