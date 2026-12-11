import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import { CHUNK_SIZE } from '../map/ChunkedGrid';
import { MAP_PARAMS } from '../map/params';
import type { ChunkedGrid } from '../map/ChunkedGrid';
import {
  FrontierBlacklist, FrontierTracker, PLANNING_PARAMS, planRoute, probeTargets,
  type CostMap, type FrontierProbe, type FrontierSegment, type GridCell, type PlanSuccess, type Waypoint,
} from '../planning';
import { GoTo } from './GoTo';
import { direction, distance, driveToward, roll } from './motion';
import { buildPolicyObservation, EXPLORE_ACTIONS, OBSERVATION, type ExploreActionName } from './rlObservation';
import { BATTERY_CRITICAL, BATTERY_LOW } from './safety';
import type { Behavior, BehaviorContext, BehaviorResult, BrainEvent, WallFollowSide } from './types';
import { WallFollow } from './WallFollow';

/** Returns an action index in EXPLORE_ACTIONS order for a 685-value observation (borrowed, do not retain). */
export type ExploreDecider = (observation: Float32Array) => number;

export const RL_EXPLORE_PARAMS = {
  /** A frontier route or a wait is put to the decider again after this long; the same answer keeps it running. */
  redecideMs: 10_000,
  /** Frontier segments tried per frontier action before it falls back. */
  maxTargetSegments: 4,
  /** ConfirmPredictedWall: minimum prediction, search half-width, standoff and the cells already tried. */
  confirmMinProbability: 0.5,
  confirmSearchCells: 32,
  confirmStandoffM: 0.3,
  confirmTriedRadiusM: 0.2,
  confirmTriedMs: 60_000,
  /** Low-speed contact approach (ConfirmPredictedWall, RelocalizeAtKnownObstacle, distant WallFollow). */
  touchTimeoutMs: 4_000,
  touchMaxTravelM: 0.45,
  touchApproachTries: 8,
  /** Battery fraction reported when only the battery state is known. */
  batteryLowFraction: 0.15,
} as const;

type TaskKind = 'frontier' | 'confirm' | 'touch' | 'wallFollow' | 'wait';
type Task = {
  readonly action: number;
  readonly kind: TaskKind;
  decidedAt: number;
  goTo?: GoTo;
  touchPoint?: Waypoint;
  touchStartedAt?: number;
  touchFrom?: Waypoint;
  side?: WallFollowSide;
  wallFollow?: WallFollow;
  waitUntil?: number;
  contactPending?: boolean;
};

export type RlExploreStats = {
  decisions: number;
  /** Decisions whose action had no valid target or was invalid, so the classic choice ran instead. */
  fallbacks: number;
  actions: number[];
};

const TRIED_LIMIT = 16;

export class RlExplore implements Behavior {
  readonly name = 'RlExplore' as const;
  readonly stats: RlExploreStats = { decisions: 0, fallbacks: 0, actions: EXPLORE_ACTIONS.map(() => 0) };
  private readonly observation = new Float32Array(OBSERVATION.size);
  private readonly tracker = new FrontierTracker();
  private readonly blacklist = new FrontierBlacklist();
  private readonly tried: { point: Waypoint; until: number }[] = [];
  private task?: Task;
  private discovering = true;
  private discoveryHeading?: number;
  private finished = false;
  private lastDecisionMs = -Infinity;
  private lastCollisionMs?: number;
  private lastCollisionDirRad?: number;
  private frontierPoints: readonly Waypoint[] = [];
  private options: readonly FrontierOption[] = [];

  constructor(private readonly decide: ExploreDecider) {}

  get frontiers(): readonly Waypoint[] {
    return this.frontierPoints;
  }

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.task?.goTo?.plannedRoute;
  }

  /** The inner WallFollow while the current action follows a wall (the controller applies its scrape rules). */
  get wallFollow(): WallFollow | undefined {
    return this.task?.wallFollow;
  }

  get action(): ExploreActionName | undefined {
    return this.task ? EXPLORE_ACTIONS[this.task.action] : undefined;
  }

  resetNavigation(): void {
    this.task = undefined;
    this.discoveryHeading = undefined;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    const events: BrainEvent[] = [];
    if (ctx.collision && !ctx.duringAnimation) {
      this.lastCollisionDirRad = Number.isFinite(ctx.impactDirRad) ? ctx.impactDirRad : ctx.pose.theta;
      this.lastCollisionMs = ctx.nowMs;
    }
    if (this.finished) return this.result({ kind: 'stop' }, 'succeeded', events);
    // Like classic Explore: with no free cell at the start, drive straight until the first contact.
    if (this.discovering && this.discoveryHeading === undefined) {
      ctx.grid.forEachChunk((_cx, _cy, _revision, cells) => {
        if (this.discovering && cells.some(l => l / LOG_ODDS_SCALE < PLANNING_PARAMS.frontierFreeMaxL)) {
          this.discovering = false;
        }
      });
    }
    if (this.discovering) {
      if (ctx.collision || ctx.newObstacle) this.discovering = false;
      else {
        this.discoveryHeading ??= ctx.pose.theta;
        return this.result(roll(PLANNING_PARAMS.vMapping, this.discoveryHeading), 'running', events);
      }
    }

    const task = this.task;
    if (!task) return this.choose(ctx, events);
    const contact = !task.wallFollow && ((ctx.collision && !ctx.duringAnimation) || task.contactPending);
    if (contact) {
      task.contactPending = false;
      const contactCtx = ctx.collision ? ctx : { ...ctx, collision: true, impactDirRad: ctx.pose.theta };
      // Touching is the goal of these actions: follow from here, or count the touch and decide again.
      if (task.kind === 'wallFollow') return this.followWall(task, contactCtx, events);
      if (task.kind === 'touch' || (task.kind === 'confirm' && !task.goTo)) return this.endTask(ctx, events);
      return this.choose(ctx, events, contactCtx);
    }
    // The observation has no current-action slot, so only open-ended navigation is put to the decider again;
    // WallFollow and the touch approaches end on their own criteria and timeouts.
    if ((task.kind === 'frontier' || task.kind === 'wait') && ctx.nowMs - task.decidedAt >= RL_EXPLORE_PARAMS.redecideMs) {
      return this.choose(ctx, events);
    }
    return this.advance(task, ctx, events);
  }

  private choose(ctx: BehaviorContext, events: BrainEvent[], contactCtx?: BehaviorContext): BehaviorResult {
    // One decision per tick: an action that ends at once is replaced on the next tick.
    if (this.lastDecisionMs === ctx.nowMs) {
      this.task = undefined;
      return this.result({ kind: 'stop' }, 'running', events);
    }
    this.lastDecisionMs = ctx.nowMs;
    const action = this.ask(ctx);
    this.stats.decisions++;
    if (action >= 0) this.stats.actions[action]!++;
    const current = this.task;
    if (current && action === current.action) {
      current.decidedAt = ctx.nowMs;
      return this.advance(current, ctx, events);
    }
    // A frontier route abandoned at a contact counts as a failed attempt, like classic Explore.
    if (current?.kind === 'frontier' && current.goTo && contactCtx) this.recordFailure(current.goTo.target, ctx.nowMs, events);
    this.task = undefined;
    const startCtx = contactCtx ?? ctx;
    const next = action >= 0 ? this.dispatch(action, startCtx, events) : undefined;
    const task = next ?? this.fallback(startCtx, events, action);
    if (task === 'home') {
      this.finished = true;
      return this.result({ kind: 'stop' }, 'succeeded', events);
    }
    this.task = task;
    return this.advance(task, startCtx, events);
  }

  private ask(ctx: BehaviorContext): number {
    ctx.costMap.sync(ctx.grid);
    this.tracker.sync(ctx.grid);
    const { options, nearest, largest } = frontierOptions(this.tracker.segments, ctx.grid, ctx.costMap, ctx.pose,
      this.blacklist, ctx.nowMs);
    this.options = options;
    this.frontierPoints = options.map(option => option.target);
    buildPolicyObservation(this.observation, {
      pose: ctx.pose, grid: ctx.grid, nowMs: ctx.nowMs, batteryFraction: batteryFraction(ctx),
      predicted: ctx.predicted, spread: ctx.spread, lastCollisionMs: this.lastCollisionMs,
      lastCollisionDirRad: this.lastCollisionDirRad, nearestFrontier: nearest?.target, largestFrontier: largest?.target,
    });
    let action: number;
    try {
      action = this.decide(this.observation);
    } catch {
      return -1;
    }
    return Number.isInteger(action) && action >= 0 && action < EXPLORE_ACTIONS.length ? action : -1;
  }

  private dispatch(action: number, ctx: BehaviorContext, events: BrainEvent[]): Task | 'home' | undefined {
    switch (EXPLORE_ACTIONS[action]) {
      case 'GoToNearestFrontier':
      case 'GoToLargestFrontier':
        return this.frontierTask(action, ctx, events);
      case 'ConfirmPredictedWall':
        return this.confirmTask(action, ctx);
      case 'WallFollowLeft':
      case 'WallFollowRight': {
        const side: WallFollowSide = EXPLORE_ACTIONS[action] === 'WallFollowLeft' ? 'left' : 'right';
        if (ctx.collision && !ctx.duringAnimation) {
          return { action, kind: 'wallFollow', decidedAt: ctx.nowMs, side, wallFollow: new WallFollow(side, ctx) };
        }
        const touch = this.touchTask(action, 'wallFollow', ctx);
        return touch && { ...touch, side };
      }
      case 'RelocalizeAtKnownObstacle':
        return this.touchTask(action, 'touch', ctx);
      case 'ReturnHome':
        return 'home';
      default:
        return undefined;
    }
  }

  /** The classic Explore choice: best-ranked frontier, else wait for a blacklisted one, else exploration is complete. */
  private fallback(ctx: BehaviorContext, events: BrainEvent[], action: number): Task | 'home' {
    this.stats.fallbacks++;
    const { ranked, failures, retryAt } = this.tracker.rank(ctx.costMap, ctx.pose, { nowMs: ctx.nowMs, blacklist: this.blacklist });
    for (const { target } of failures) this.recordFailure(target, ctx.nowMs, events);
    const arrivalRadiusM = ctx.costMap.res / 2;
    let wait = retryAt;
    for (const { target, route } of ranked) {
      const until = this.blacklist.blockedUntil(target, ctx.nowMs);
      if (until > ctx.nowMs) {
        wait = Math.min(wait ?? Infinity, until);
        continue;
      }
      if (distance(target, ctx.pose) < arrivalRadiusM) continue;
      return { action, kind: 'frontier', decidedAt: ctx.nowMs, goTo: this.frontierGoTo(target, route, arrivalRadiusM) };
    }
    return wait === undefined ? 'home' : { action, kind: 'wait', decidedAt: ctx.nowMs, waitUntil: wait };
  }

  private frontierTask(action: number, ctx: BehaviorContext, events: BrainEvent[]): Task | undefined {
    const order = [...this.options];
    if (EXPLORE_ACTIONS[action] === 'GoToLargestFrontier') order.sort((a, b) => b.gain - a.gain || a.distance - b.distance);
    else order.sort((a, b) => Number(b.deep) - Number(a.deep) || a.distance - b.distance);
    const arrivalRadiusM = ctx.costMap.res / 2;
    for (const { target } of order.slice(0, RL_EXPLORE_PARAMS.maxTargetSegments)) {
      if (this.blacklist.isBlocked(target, ctx.nowMs)) continue;
      const route = planRoute(ctx.costMap, ctx.pose, target);
      if (route.ok) return { action, kind: 'frontier', decidedAt: ctx.nowMs, goTo: this.frontierGoTo(target, route, arrivalRadiusM) };
      this.recordFailure(target, ctx.nowMs, events);
    }
    return undefined;
  }

  private frontierGoTo(target: Waypoint, route: PlanSuccess, arrivalRadiusM: number): GoTo {
    return new GoTo(target, { initialRoute: route, arrivalRadiusM, speed: PLANNING_PARAMS.vMapping });
  }

  private confirmTask(action: number, ctx: BehaviorContext): Task | undefined {
    const predicted = ctx.predicted;
    if (!predicted) return undefined;
    const { confirmMinProbability, confirmSearchCells, confirmStandoffM, confirmTriedRadiusM } = RL_EXPLORE_PARAMS;
    const nowMs = ctx.nowMs;
    for (let k = this.tried.length - 1; k >= 0; k--) if (this.tried[k]!.until <= nowMs) this.tried.splice(k, 1);
    const [pi, pj] = ctx.costMap.worldToCell(ctx.pose.x, ctx.pose.y);
    let best: Waypoint | undefined;
    let bestP = 0;
    let bestD = Infinity;
    for (let j = pj - confirmSearchCells; j <= pj + confirmSearchCells; j++) {
      for (let i = pi - confirmSearchCells; i <= pi + confirmSearchCells; i++) {
        const p = predicted.probabilityAt(i, j);
        if (p === undefined || !(p >= confirmMinProbability) || p < bestP) continue;
        if (Math.abs(ctx.grid.get(i, j)) > PLANNING_PARAMS.unknownMaxAbsL) continue;
        const point = ctx.costMap.cellToWorld(i, j);
        const d = distance(point, ctx.pose);
        if (d < PLANNING_PARAMS.arrivalRadiusM || (p === bestP && d >= bestD)) continue;
        if (this.tried.some(entry => distance(entry.point, point) <= confirmTriedRadiusM)) continue;
        best = point;
        bestP = p;
        bestD = d;
      }
    }
    if (!best) return undefined;
    this.tried.push({ point: best, until: nowMs + RL_EXPLORE_PARAMS.confirmTriedMs });
    if (this.tried.length > TRIED_LIMIT) this.tried.shift();
    const back = direction(best, ctx.pose);
    for (let step = 0; step < 16; step++) {
      // Toward the robot first, then alternating around the predicted cell.
      const theta = back + Math.ceil(step / 2) * (step % 2 === 0 ? -1 : 1) * Math.PI / 8;
      const approach = { x: best.x + confirmStandoffM * Math.cos(theta), y: best.y + confirmStandoffM * Math.sin(theta) };
      if (!Number.isFinite(ctx.costMap.traversalCost(...ctx.costMap.worldToCell(approach.x, approach.y)))) continue;
      const route = planRoute(ctx.costMap, ctx.pose, approach);
      if (!route.ok) continue;
      return {
        action, kind: 'confirm', decidedAt: nowMs, touchPoint: best,
        goTo: new GoTo(approach, { initialRoute: route, arrivalRadiusM: ctx.costMap.res / 2, speed: PLANNING_PARAMS.vMapping }),
      };
    }
    return undefined;
  }

  /** Route to a free cell next to the nearest mapped obstacle, then touch it at low speed (Relocalize-style). */
  private touchTask(action: number, kind: 'touch' | 'wallFollow', ctx: BehaviorContext): Task | undefined {
    let nearest: GridCell | undefined;
    let minDistance = Infinity;
    ctx.grid.forEachChunk((cx, cy, _revision, data) => {
      for (let k = 0; k < data.length; k++) {
        if (data[k]! / LOG_ODDS_SCALE <= MAP_PARAMS.tauOcc) continue;
        const i = cx * CHUNK_SIZE + k % CHUNK_SIZE;
        const j = cy * CHUNK_SIZE + Math.floor(k / CHUNK_SIZE);
        const d = distance(ctx.pose, ctx.costMap.cellToWorld(i, j));
        if (d < minDistance) {
          minDistance = d;
          nearest = [i, j];
        }
      }
    });
    if (!nearest) return undefined;
    const [i, j] = nearest;
    const obstacle = ctx.costMap.cellToWorld(i, j);
    const radius = ctx.costMap.params.hardInflationCells + 1;
    const neighbors: Waypoint[] = [];
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if ((dx !== 0 || dy !== 0) && Number.isFinite(ctx.costMap.traversalCost(i + dx, j + dy))) {
          neighbors.push(ctx.costMap.cellToWorld(i + dx, j + dy));
        }
      }
    }
    neighbors.sort((a, b) => distance(a, obstacle) - distance(b, obstacle) || distance(a, ctx.pose) - distance(b, ctx.pose));
    for (const target of neighbors.slice(0, RL_EXPLORE_PARAMS.touchApproachTries)) {
      const route = planRoute(ctx.costMap, ctx.pose, target);
      if (!route.ok) continue;
      return {
        action, kind, decidedAt: ctx.nowMs, touchPoint: obstacle,
        goTo: new GoTo(target, { initialRoute: route, arrivalRadiusM: ctx.costMap.res / 2, speed: PLANNING_PARAMS.vMapping }),
      };
    }
    return undefined;
  }

  private followWall(task: Task, ctx: BehaviorContext, events: BrainEvent[]): BehaviorResult {
    task.goTo = undefined;
    task.touchPoint = undefined;
    task.wallFollow = new WallFollow(task.side ?? 'left', ctx);
    return this.advance(task, ctx, events);
  }

  private advance(task: Task, ctx: BehaviorContext, events: BrainEvent[]): BehaviorResult {
    if (task.wallFollow) {
      const result = task.wallFollow.step(ctx);
      events.push(...(result.events ?? []));
      if (result.status === 'running') return this.result(result.command, 'running', events);
      return this.endTask(ctx, events);
    }
    if (task.waitUntil !== undefined) {
      return ctx.nowMs < task.waitUntil ? this.result({ kind: 'stop' }, 'running', events) : this.endTask(ctx, events);
    }
    if (task.goTo) {
      const result = task.goTo.step(ctx);
      events.push(...(result.events ?? []));
      if (result.events?.some(event => event.kind === 'SoftCollision')) {
        // GoTo is backing off from a stall: that is a contact and a decision point on the next tick.
        task.contactPending = true;
        this.lastCollisionDirRad = ctx.pose.theta;
        this.lastCollisionMs = ctx.nowMs;
      }
      if (result.status === 'running') return this.result(result.command, 'running', events);
      const failed = result.status === 'failed';
      if (failed && task.kind === 'frontier') this.recordFailure(task.goTo.target, ctx.nowMs, events);
      task.goTo = undefined;
      if (failed || !task.touchPoint) return this.endTask(ctx, events);
    }
    if (task.touchPoint) {
      task.touchStartedAt ??= ctx.nowMs;
      task.touchFrom ??= { x: ctx.pose.x, y: ctx.pose.y };
      if (ctx.nowMs - task.touchStartedAt >= RL_EXPLORE_PARAMS.touchTimeoutMs ||
          distance(task.touchFrom, ctx.pose) > RL_EXPLORE_PARAMS.touchMaxTravelM) return this.endTask(ctx, events);
      const command = driveToward(PLANNING_PARAMS.vApproach, direction(ctx.pose, task.touchPoint), ctx.pose.theta);
      return this.result(command, 'running', events);
    }
    return this.endTask(ctx, events);
  }

  private endTask(ctx: BehaviorContext, events: BrainEvent[]): BehaviorResult {
    this.task = undefined;
    return this.choose(ctx, events);
  }

  private result(command: BehaviorResult['command'], status: BehaviorResult['status'], events: BrainEvent[]): BehaviorResult {
    return { command, status, events, frontiers: this.frontierPoints, plannedRoute: this.plannedRoute };
  }

  private recordFailure(target: Waypoint, nowMs: number, events: BrainEvent[]): void {
    if (this.blacklist.isBlocked(target, nowMs)) return;
    this.blacklist.recordFailure(target, nowMs);
    if (this.blacklist.isBlocked(target, nowMs)) events.push({ kind: 'FrontierBlacklisted', ...target, t: nowMs });
  }
}

/** A frontier segment's deepest unblocked probe (doc 08 §2) with its classic gain and straight-line distance. */
export type FrontierOption = { target: Waypoint; size: number; steps: number; gain: number; distance: number; deep: boolean };

/**
 * One target per frontier segment: its deepest probe into unknown space that is not blacklisted and not
 * under the robot. `nearest` is the closest option whose probe reaches at least half of frontierProbeM into
 * unknown space (else the closest of all), so it is not a sliver beside the path just driven; `largest` has
 * the highest classic information gain size^alpha * steps^2 (Explore's score without the route cost).
 */
export function frontierOptions(segments: readonly FrontierSegment[], grid: ChunkedGrid, costMap: CostMap, pose: Waypoint,
  blacklist: FrontierBlacklist | undefined, nowMs: number):
  { options: FrontierOption[]; nearest?: FrontierOption; largest?: FrontierOption } {
  const minDistance = PLANNING_PARAMS.arrivalRadiusM;
  const deepSteps = Math.ceil(PLANNING_PARAMS.frontierProbeM / grid.res / 2);
  const options: FrontierOption[] = [];
  let nearest: FrontierOption | undefined;
  let nearestDeep: FrontierOption | undefined;
  let largest: FrontierOption | undefined;
  for (const segment of segments) {
    let best: FrontierProbe | undefined;
    for (const probe of probeTargets(segment, grid, costMap, PLANNING_PARAMS, pose, blacklist, nowMs)) {
      if (probe.blockedUntil > nowMs || distance(probe.target, pose) < minDistance) continue;
      if (!best || probe.steps > best.steps || (probe.steps === best.steps && probe.offset < best.offset)) best = probe;
    }
    if (!best) continue;
    const option: FrontierOption = {
      target: best.target, size: segment.size, steps: best.steps,
      gain: Math.pow(segment.size, PLANNING_PARAMS.frontierScoreAlpha) * best.steps ** 2,
      distance: distance(best.target, pose), deep: best.steps >= deepSteps,
    };
    options.push(option);
    if (!nearest || option.distance < nearest.distance) nearest = option;
    if (option.deep && (!nearestDeep || option.distance < nearestDeep.distance)) nearestDeep = option;
    if (!largest || option.gain > largest.gain || (option.gain === largest.gain && option.distance < largest.distance)) largest = option;
  }
  return { options, nearest: nearestDeep ?? nearest, largest };
}

/**
 * The policy's battery input, from the battery state only. BB-8 reports states (OK / Low / Critical),
 * not a fraction, so training (tools/ml/rl/env.ts) uses this same function: a continuous simulated
 * fraction would give the policy a clock the phone never provides.
 */
export function batteryObservation(batteryState: number | null | undefined): number {
  return batteryState === BATTERY_CRITICAL ? 0 : batteryState === BATTERY_LOW ? RL_EXPLORE_PARAMS.batteryLowFraction : 1;
}

export function batteryFraction(ctx: BehaviorContext): number {
  return batteryObservation(ctx.batteryState);
}
