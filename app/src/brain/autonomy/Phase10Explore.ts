import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import {
  FrontierBlacklist,
  FrontierTracker,
  PLANNING_PARAMS,
  type Waypoint,
} from '../planning';
import { GoTo } from '../behaviors/GoTo';
import { ReturnHome } from '../behaviors/ReturnHome';
import { BATTERY_LOW } from '../behaviors/safety';
import { direction, distance, driveToward, roll } from '../behaviors/motion';
import type { Behavior, BehaviorContext, BehaviorResult, BrainEvent, WallFollowSide } from '../behaviors/types';
import { planPhase10Candidates } from './CandidatePlanner';
import { buildPhase10Features, selectPhase10Candidate } from './features';
import { buildHomeRoutePlan, isLineClearStrict, isReturnLegValid, type HomePlan, type HomePlanSuccess } from './HomeRoutePlan';
import { SawtoothTrace } from './SawtoothTrace';
import { SessionMemory } from './SessionMemory';
import { StructureHypotheses } from './StructureHypotheses';
import {
  PHASE10_ACTIONS,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_FEATURE_DIM,
  PHASE10_PARAMS,
  type ArrivalConfidence,
  type DecisionObserver,
  type DecisionSelector,
  type DecisionTrace,
  type Phase10Action,
  type Phase10Candidate,
  type Phase10CueKind,
  type Phase10Decide,
  type Phase10ExploreOptions,
  type Phase10Stage,
  type Phase10Stats,
  type Phase10Status,
  type ReturnRouteMode,
} from './types';

const HOME: Waypoint = { x: 0, y: 0 };
const MAX_HOME_PLAN_REBUILDS = 2;

type ActiveTask = {
  readonly candidate: Phase10Candidate;
  readonly startedAtMs: number;
  readonly timeoutMs: number;
  goTo?: GoTo;
  sawtooth?: SawtoothTrace;
  returnHome?: ReturnHome;
  breadcrumbChain?: Waypoint[];
  homePlan?: HomePlanSuccess;
  homeLegIndex?: number;
  homePlanRebuilds?: number;
  touchTarget?: Waypoint;
  touchStartedAtMs?: number;
  touchOrigin?: Waypoint;
  side?: WallFollowSide;
  contactPending?: boolean;
  crossing?: { from: number; point: Waypoint; nx: number; ny: number; halfWidth: number; crossed: boolean };
};

/**
 * Full Phase 10 autonomy behavior:
 * - Bounded pure deterministic SessionMemory (reset on new map / re-anchor)
 * - Structural hypotheses kept separate from confirmed occupancy (never mutates ChunkedGrid or blocks A*)
 * - Up to 12 concrete reachable candidates covering all 10 PHASE10_ACTIONS
 * - Multi-stage strategy: perimeter-first low-turn SawtoothTrace -> interior -> pending zones -> proactive return
 * - Active localization at reliable references, loop detection & recovery, interrupt/timeout handling
 * - Reverse trusted breadcrumbs vs direct safe route home, honest arrival confidence (`estimated` vs `evidence`)
 * - Exposes exact Float32Array(304) & Uint8Array(12) to optional `phase10Decide` callback with heuristic fallback
 */
export class Phase10Explore implements Behavior {
  readonly name = 'Phase10Explore' as const;
  readonly memory = new SessionMemory();
  readonly hypotheses = new StructureHypotheses();
  readonly stats: Phase10Stats = {
    decisions: 0,
    policyDecisions: 0,
    fallbacks: 0,
    loopRecoveries: 0,
    timeouts: 0,
    actions: PHASE10_ACTIONS.map(() => 0),
  };

  private readonly decide?: Phase10Decide;
  private readonly budgetMs: number;
  private readonly onDecision?: DecisionObserver;
  private readonly useUnifiedHomePlan: boolean;
  private readonly missionId: string;
  private readonly tracker = new FrontierTracker();
  private readonly blacklist = new FrontierBlacklist();
  private readonly featuresBuf = new Float32Array(PHASE10_FEATURE_DIM);
  private readonly maskBuf = new Uint8Array(PHASE10_CANDIDATE_SLOTS);

  private task?: ActiveTask;
  private returnRequested = false;
  private manualReturnRequested = false;
  private batteryLowLatched = false;
  private discovering = true;
  private decisionSequence = 0;
  private frameEpoch = 0;
  private nextPlanIdCounter = 1;
  private lastReanchors = 0;

  /** Preserve the session route when the user asks to return mid-exploration. */
  requestReturn(): void {
    this.manualReturnRequested = true;
    this.returnRequested = true;
    this.discovering = false;
    if (this.task?.candidate.action !== 'ReturnHome') this.task = undefined;
    this.stage = 'return';
  }
  private discoveryHeading?: number;
  private frontierPoints: readonly Waypoint[] = [];
  private stage: Phase10Stage = 'perimeter';
  private currentIntent: Phase10Action = 'TracePerimeter';
  private nextTargetPoint: readonly [number, number] | null = null;
  private arrivalConfidenceValue: ArrivalConfidence = 'none';
  private returnRouteModeValue: ReturnRouteMode | null = null;
  private budgetReserveValue = 1;
  private usedPolicyFlag = false;
  private lastDecisionMs = -Infinity;
  private lastConfidenceLow = false;
  private finished = false;

  constructor(options: Phase10ExploreOptions = {}) {
    this.decide = options.decide;
    this.budgetMs = options.budgetMs ?? PHASE10_PARAMS.defaultBudgetMs;
    this.onDecision = options.onDecision;
    this.useUnifiedHomePlan = options.useUnifiedHomePlan ?? true;
    this.missionId = options.missionId ?? 'session';
  }

  get frontiers(): readonly Waypoint[] {
    return this.frontierPoints;
  }

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.task?.goTo?.plannedRoute ?? this.task?.returnHome?.plannedRoute;
  }

  /** Active sawtooth trace (exposed for AutonomyController scrape detection and wallFollowSide). */
  get activeTrace(): SawtoothTrace | undefined {
    return this.task?.sawtooth;
  }

  get wallFollowSide(): WallFollowSide | undefined {
    return this.task?.sawtooth?.side;
  }

  get arrivalConfidence(): ArrivalConfidence {
    return this.arrivalConfidenceValue;
  }

  get lastFeatures(): Readonly<Float32Array> {
    return this.featuresBuf;
  }

  get lastMask(): Readonly<Uint8Array> {
    return this.maskBuf;
  }

  get status(): Phase10Status {
    return {
      stage: this.stage,
      intent: this.currentIntent,
      nextTarget: this.nextTargetPoint,
      pendingZones: this.memory.pendingZones.length,
      confidence: this.memory.localizationConfidence,
      arrivalConfidence: this.arrivalConfidenceValue,
      returnRouteMode: this.returnRouteModeValue,
      budgetReserve: this.budgetReserveValue,
      loopRecoveries: this.memory.loopRecoveries,
      usedPolicy: this.usedPolicyFlag,
      hypotheses: this.hypotheses.counts,
    };
  }

  /** Resets session memory and hypotheses cleanly (called on new map or re-anchor). */
  resetSession(nowMs = 0): void {
    this.memory.reset(nowMs);
    this.hypotheses.reset();
    this.blacklist.clear();
    this.task = undefined;
    this.returnRequested = false;
    this.manualReturnRequested = false;
    this.batteryLowLatched = false;
    this.discovering = true;
    this.decisionSequence = 0;
    this.frameEpoch++;
    this.nextPlanIdCounter = 1;
    this.lastReanchors = 0;
    this.discoveryHeading = undefined;
    this.frontierPoints = [];
    this.stage = 'perimeter';
    this.currentIntent = 'TracePerimeter';
    this.nextTargetPoint = null;
    this.arrivalConfidenceValue = 'none';
    this.returnRouteModeValue = null;
    this.budgetReserveValue = 1;
    this.usedPolicyFlag = false;
    this.lastDecisionMs = -Infinity;
    this.lastConfidenceLow = false;
    this.finished = false;
  }

  resetNavigation(): void {
    this.task = undefined;
    this.discoveryHeading = undefined;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    const events: BrainEvent[] = [];
    if (this.finished) {
      return this.wrap({ command: { kind: 'stop' }, status: 'succeeded' }, events);
    }

    // Reset memory & hypotheses if grid instance changed (new map)
    if (this.memory.syncGrid(ctx.grid, ctx.nowMs)) {
      this.hypotheses.reset();
      this.blacklist.clear();
      this.task = undefined;
      this.arrivalConfidenceValue = 'none';
      this.frameEpoch++;
      this.lastReanchors = 0;
    }

    // Track coordinate-frame re-anchoring so active HomePlans detect frame epoch changes
    if (ctx.localization && ctx.localization.reanchors > this.lastReanchors) {
      this.lastReanchors = ctx.localization.reanchors;
      this.frameEpoch++;
    }

    // Battery-low and manual return orders latch permanently and never revert to exploration
    if (ctx.batteryState === BATTERY_LOW) {
      this.batteryLowLatched = true;
      this.returnRequested = true;
      this.discovering = false;
      if (this.task && this.task.candidate.action !== 'ReturnHome') {
        this.task = undefined;
      }
      this.stage = 'return';
    } else if (this.manualReturnRequested) {
      this.discovering = false;
      if (this.task && this.task.candidate.action !== 'ReturnHome') {
        this.task = undefined;
      }
    }

    const touching = ctx.collision && !ctx.duringAnimation;

    // Update bounded session memory on every tick
    this.memory.step({
      pose: ctx.pose,
      nowMs: ctx.nowMs,
      grid: ctx.grid,
      slamConfidence: ctx.confidence,
      slamSpread: ctx.spread,
      lost: ctx.lost,
      collision: touching,
      duringAnimation: ctx.duringAnimation,
      localization: ctx.localization,
    });

    // Record contact in memory
    if (touching) {
      const known = ctx.newObstacle === false;
      this.memory.recordContact({
        pose: ctx.pose,
        impactDirRad: ctx.impactDirRad,
        nowMs: ctx.nowMs,
        grid: ctx.grid,
        known,
        soft: ctx.softContact === true,
        activeRouteInterrupted: this.task?.goTo !== undefined,
      });
    }

    // Track meaningful localization confidence drop / recovery transitions
    const conf = this.memory.localizationConfidence;
    if (!this.lastConfidenceLow && conf < PHASE10_PARAMS.lowConfidenceThreshold) {
      this.lastConfidenceLow = true;
      this.emitCue(events, 'localizationDegraded', ctx.nowMs);
    } else if (this.lastConfidenceLow && conf >= PHASE10_PARAMS.recoveredConfidenceThreshold) {
      this.lastConfidenceLow = false;
      this.emitCue(events, 'localizationRecovered', ctx.nowMs);
    }

    // Initial discovery: on an empty map with no free cells yet, drive straight until first contact or free space
    if (this.discovering && this.discoveryHeading === undefined) {
      ctx.grid.forEachChunk((_cx, _cy, _rev, cells) => {
        if (this.discovering && cells.some(l => l / LOG_ODDS_SCALE < PLANNING_PARAMS.frontierFreeMaxL)) {
          this.discovering = false;
        }
      });
    }
    if (this.discovering) {
      if (touching || ctx.newObstacle) {
        this.discovering = false;
      } else {
        this.discoveryHeading ??= ctx.pose.theta;
        this.currentIntent = 'TracePerimeter';
        this.stage = 'perimeter';
        return this.wrap({ command: roll(PLANNING_PARAMS.vMapping, this.discoveryHeading), status: 'running' }, events);
      }
    }

    const task = this.task;
    if (!task) {
      return this.chooseAndRun(ctx, events, touching);
    }

    // A frontier probe just discovered a surface. Decide at the contact while the tangent is
    // available, before GoTo backs into the inflated footprint and loses all reachable frontiers.
    if (touching && task.goTo && (task.candidate.action === 'ExploreInterior' ||
        task.candidate.action === 'InvestigateOpening' || task.candidate.action === 'ReturnToZone')) {
      this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
      this.task = undefined;
      return this.chooseAndRun(ctx, events, true);
    }

    // Loop detection & recovery (except while already returning home)
    if (task.candidate.action !== 'ReturnHome' && this.memory.isLooping) {
      this.memory.markLoopRecovery();
      this.stats.loopRecoveries++;
      this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
      this.emitCue(events, 'loopRecovery', ctx.nowMs);
      this.task = undefined;
      return this.chooseAndRun(ctx, events, false);
    }

    // Task timeout interrupt (ReturnHome manages its own persistent/classic bounds)
    if (task.candidate.action !== 'ReturnHome' && ctx.nowMs - task.startedAtMs >= task.timeoutMs) {
      this.stats.timeouts++;
      this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
      this.task = undefined;
      return this.chooseAndRun(ctx, events, false);
    }

    // Periodic re-evaluation for open-ended navigation tasks so budget/localization/hypotheses stay responsive
    if (task.candidate.action !== 'ReturnHome' && !task.sawtooth && !task.touchTarget &&
        ctx.nowMs - task.startedAtMs >= PHASE10_PARAMS.redecideIntervalMs) {
      return this.chooseAndRun(ctx, events, touching);
    }

    return this.advanceTask(task, ctx, events, touching);
  }

  private chooseAndRun(ctx: BehaviorContext, events: BrainEvent[], atContact: boolean): BehaviorResult {
    // At most one full candidate decision per tick
    if (this.lastDecisionMs === ctx.nowMs) {
      return this.wrap({ command: { kind: 'stop' }, status: 'running' }, events);
    }
    this.lastDecisionMs = ctx.nowMs;

    const plan = planPhase10Candidates({
      pose: ctx.pose,
      grid: ctx.grid,
      costMap: ctx.costMap,
      nowMs: ctx.nowMs,
      budgetMs: this.budgetMs,
      batteryLow: this.batteryLowLatched || ctx.batteryState === BATTERY_LOW || (this.returnRequested && !this.manualReturnRequested),
      returnRequested: this.manualReturnRequested,
      atContact,
      impactDirRad: ctx.impactDirRad,
      memory: this.memory,
      hypotheses: this.hypotheses,
      tracker: this.tracker,
      blacklist: this.blacklist,
      useUnifiedHomePlan: this.useUnifiedHomePlan,
      frameEpoch: this.frameEpoch,
      nextPlanId: () => this.nextPlanIdCounter++,
    });

    this.stage = plan.stage;
    this.frontierPoints = plan.frontiers;
    this.budgetReserveValue = plan.reserveRatio;

    // Build exact 16 + 12*24 feature vector and 12-slot mask, even when no trained weights are attached
    buildPhase10Features(this.featuresBuf, this.maskBuf, {
      pose: ctx.pose,
      elapsedMs: this.memory.elapsedMs,
      traveledDistanceM: this.memory.traveledDistanceM,
      returnEtaS: plan.returnEtaS,
      reserveRatio: plan.reserveRatio,
      confidence: this.memory.localizationConfidence,
      referenceAgeS: this.memory.referenceAgeS,
      contactConsistency: this.memory.contactConsistency,
      loopRate: this.memory.loopRate,
      coverageProgress: this.hypotheses.coverageProgress,
      pendingZones: this.memory.pendingZones.length,
      collisionAgeS: this.memory.collisionAgeS,
      turnDriftDeg: this.memory.estimatedTurnDriftDeg,
      batteryState: ctx.batteryState,
    }, plan.candidates);

    const selection = selectPhase10Candidate(plan.candidates, this.featuresBuf, this.maskBuf, this.decide);
    this.stats.decisions++;
    if (selection.usedPolicy) this.stats.policyDecisions++;
    if (selection.fallback) this.stats.fallbacks++;
    this.usedPolicyFlag = selection.usedPolicy;

    const chosen = selection.index >= 0 ? plan.candidates[selection.index] : undefined;
    const forcedByGuard = this.manualReturnRequested || this.batteryLowLatched || ctx.batteryState === BATTERY_LOW;
    const selectedBy: DecisionSelector = !chosen
      ? 'fallback'
      : forcedByGuard
        ? 'controller'
        : selection.fallback
          ? 'fallback'
          : selection.usedPolicy
            ? 'policy'
            : 'heuristic';
    const returnReason =
      plan.returnReason ??
      (chosen?.action === 'ReturnHome'
        ? this.memory.perimeterClosed &&
          plan.frontiers.length === 0 &&
          this.hypotheses.counts.openings === 0 &&
          this.memory.pendingZones.length === 0
          ? 'complete'
          : 'selected'
        : !chosen
          ? 'no-candidate'
          : null);

    if (this.onDecision) {
      let mapRevision = 0;
      ctx.grid.forEachChunk((_cx, _cy, rev) => {
        mapRevision += rev;
      });
      const trace: DecisionTrace = {
        missionId: this.missionId,
        sequence: ++this.decisionSequence,
        tMs: ctx.nowMs,
        frameEpoch: this.frameEpoch,
        mapRevision,
        pose: [ctx.pose.x, ctx.pose.y, ctx.pose.theta],
        confidence: this.memory.localizationConfidence,
        activeZone: this.memory.activeZoneId,
        remainingS: plan.remainingS,
        homeEtaRawS: plan.homeEtaRawS,
        homeEtaUpperS: plan.homeEtaUpperS,
        reserveS: plan.reserveS,
        routeId: plan.routeId,
        routeMode: plan.routeMode,
        legalCount: Math.min(plan.candidates.length, PHASE10_CANDIDATE_SLOTS),
        selectedSlot: chosen ? selection.index : null,
        selectedAction: chosen ? chosen.action : 'ReturnHome',
        selectedBy,
        returnReason,
        candidates: plan.candidateTraces,
      };
      this.onDecision(trace);
    }

    if (!chosen) {
      // Nothing reachable at all -> fallback to ReturnHome
      this.currentIntent = 'ReturnHome';
      this.stage = 'return';
      this.nextTargetPoint = [0, 0];
      return this.startReturnHomeTask({
        action: 'ReturnHome',
        actionIndex: PHASE10_ACTIONS.indexOf('ReturnHome'),
        target: HOME,
        returnMode: 'direct',
        distanceM: distance(ctx.pose, HOME),
        bearingRad: direction(ctx.pose, HOME),
        expectedAreaM2: 0,
        infoGain: 0,
        uncertainty: 1 - this.memory.localizationConfidence,
        travelTimeS: distance(ctx.pose, HOME) / PHASE10_PARAMS.returnConservativeSpeedMps,
        expectedContacts: 2,
        homeCostS: distance(ctx.pose, HOME) / PHASE10_PARAMS.returnConservativeSpeedMps,
        attempts: 0,
        visits: 0,
        confidence: this.memory.localizationConfidence,
        novelty: 0,
        heuristicScore: 1,
      }, ctx, events, plan.homePlan);
    }

    this.stats.actions[chosen.actionIndex]!++;
    const previousAction = this.currentIntent;
    this.currentIntent = chosen.action;
    this.nextTargetPoint = [chosen.target.x, chosen.target.y];

    // Keep an already-running ReturnHome task intact instead of restarting its docking state
    if (chosen.action === 'ReturnHome' && this.task?.candidate.action === 'ReturnHome') {
      return this.advanceTask(this.task, ctx, events, atContact);
    }

    if (chosen.action === 'ReturnHome') {
      if (previousAction !== 'ReturnHome') this.emitCue(events, 'returnHomeStarted', ctx.nowMs);
      return this.startReturnHomeTask(chosen, ctx, events, plan.homePlan);
    }

    this.returnRouteModeValue = null;
    const task = this.createTask(chosen, ctx, atContact);
    this.task = task;
    return this.advanceTask(task, ctx, events, atContact);
  }

  private createTask(candidate: Phase10Candidate, ctx: BehaviorContext, atContact: boolean): ActiveTask {
    const arrivalRadiusM = ctx.costMap.res / 2;
    const base: ActiveTask = {
      candidate,
      startedAtMs: ctx.nowMs,
      timeoutMs: candidate.action === 'TracePerimeter' ? 45_000 : PHASE10_PARAMS.navTaskTimeoutMs,
      side: candidate.side ?? 'left',
    };

    switch (candidate.action) {
      case 'TracePerimeter': {
        if (candidate.immediateContact || atContact) {
          base.sawtooth = new SawtoothTrace(candidate.side ?? 'left', ctx);
          return base;
        }
        const dest = candidate.approach ?? candidate.target;
        base.goTo = new GoTo(dest, { initialRoute: candidate.route, arrivalRadiusM, speed: PLANNING_PARAMS.vMapping });
        base.touchTarget = candidate.target;
        return base;
      }

      case 'InvestigateOpening': {
        const opening = this.hypotheses.openingHypotheses.find(o => o.id === candidate.hypothesisId);
        if (opening) {
          const length = distance(opening, opening.throughPoint);
          const nx = (opening.throughPoint.x - opening.x) / length;
          const ny = (opening.throughPoint.y - opening.y) / length;
          if ((ctx.pose.x - opening.x) * nx + (ctx.pose.y - opening.y) * ny <= 0) {
            base.crossing = { from: this.memory.activeZoneId, point: opening, nx, ny,
              halfWidth: opening.widthM / 2, crossed: false };
          }
        }
        base.goTo = new GoTo(candidate.target, { initialRoute: candidate.route, arrivalRadiusM, speed: PLANNING_PARAMS.vMapping });
        return base;
      }
      case 'ExploreInterior':
      case 'ReturnToZone': {
        base.goTo = new GoTo(candidate.target, {
          initialRoute: candidate.route,
          arrivalRadiusM,
          speed: PLANNING_PARAMS.vMapping,
        });
        return base;
      }

      case 'ConfirmCorner':
      case 'BridgeWallGap':
      case 'CloseLoop':
      case 'RecoverLocalization': {
        const dest = candidate.approach ?? candidate.target;
        if (distance(ctx.pose, dest) > PLANNING_PARAMS.arrivalRadiusM) {
          base.goTo = new GoTo(dest, {
            initialRoute: candidate.route,
            arrivalRadiusM,
            speed: PLANNING_PARAMS.vMapping,
          });
        }
        base.touchTarget = candidate.target;
        return base;
      }

      case 'InspectObstacle': {
        const dest = candidate.approach ?? candidate.target;
        if (distance(ctx.pose, dest) > PLANNING_PARAMS.arrivalRadiusM) {
          base.goTo = new GoTo(dest, {
            initialRoute: candidate.route,
            arrivalRadiusM,
            speed: PLANNING_PARAMS.vMapping,
          });
        }
        base.touchTarget = candidate.target;
        return base;
      }

      case 'ReturnHome': {
        base.returnHome = new ReturnHome();
        return base;
      }
    }
  }

  private startReturnHomeTask(
    candidate: Phase10Candidate,
    ctx: BehaviorContext,
    events: BrainEvent[],
    homePlan?: HomePlan,
  ): BehaviorResult {
    this.returnRequested = true;
    const mode: ReturnRouteMode = candidate.returnMode ?? 'direct';
    this.returnRouteModeValue = mode;
    this.stage = 'return';

    const task: ActiveTask = {
      candidate,
      startedAtMs: ctx.nowMs,
      timeoutMs: 5 * 60_000,
    };

    if (this.useUnifiedHomePlan && homePlan?.ok && homePlan.legs.length > 0) {
      task.homePlan = homePlan;
      task.homeLegIndex = 0;
      task.homePlanRebuilds = 0;
      this.returnRouteModeValue = homePlan.mode === 'trail' ? 'breadcrumbs' : 'direct';
      this.prepareNextHomeLeg(task, ctx);
      this.task = task;
      return this.advanceTask(task, ctx, events, false);
    }

    if (!this.useUnifiedHomePlan && mode === 'breadcrumbs' && this.memory.trustedBreadcrumbs.length >= 2) {
      // Legacy reverse breadcrumb chain (preserved for A/B comparison when useUnifiedHomePlan: false)
      const crumbs = this.memory.trustedBreadcrumbs;
      let nearestIdx = crumbs.length - 1;
      let nearestD = Infinity;
      for (let i = 0; i < crumbs.length; i++) {
        const d = distance(ctx.pose, crumbs[i]!);
        if (d < nearestD) {
          nearestD = d;
          nearestIdx = i;
        }
      }
      const chain: Waypoint[] = [];
      for (let i = nearestIdx; i >= 1; i--) {
        const pt = crumbs[i]!;
        if (distance(pt, HOME) >= 0.25 && distance(pt, ctx.pose) >= 0.15) {
          chain.push({ x: pt.x, y: pt.y });
        }
      }
      if (chain.length > 0) {
        task.breadcrumbChain = chain;
        const first = chain.shift()!;
        task.goTo = new GoTo(first, { safeRoute: false, arrivalRadiusM: 0.14, speed: PLANNING_PARAMS.vMapping });
        this.nextTargetPoint = [first.x, first.y];
        this.task = task;
        return this.advanceTask(task, ctx, events, false);
      }
    }

    this.returnRouteModeValue = 'direct';
    task.returnHome = new ReturnHome();
    this.nextTargetPoint = [0, 0];
    this.task = task;
    return this.advanceTask(task, ctx, events, false);
  }

  /**
   * Validates and activates the next leg of a unified HomePlan without mutating the reference plan.
   * On staleness (epoch mismatch) or leg obstruction, rebuilds at most MAX_HOME_PLAN_REBUILDS times
   * before falling back cleanly to guarded ReturnHome.
   */
  private prepareNextHomeLeg(task: ActiveTask, ctx: BehaviorContext, forceRebuild = false): void {
    const fallbackToGuarded = () => {
      task.goTo = undefined;
      task.homePlan = undefined;
      task.homeLegIndex = undefined;
      task.returnHome = new ReturnHome();
      this.nextTargetPoint = [0, 0];
    };

    const plan = task.homePlan;
    const legIdx = task.homeLegIndex ?? 0;
    const clearInDockZone = distance(ctx.pose, HOME) <= 0.24 && isLineClearStrict(ctx.costMap, ctx.pose, HOME, false);
    if (!plan || legIdx >= plan.legs.length || clearInDockZone) {
      fallbackToGuarded();
      return;
    }

    const leg = plan.legs[legIdx]!;
    if (leg.source === 'approach') {
      fallbackToGuarded();
      return;
    }

    ctx.costMap.sync(ctx.grid);
    const epochValid = plan.epoch === this.frameEpoch;
    const legValid = !forceRebuild && epochValid && isReturnLegValid(ctx.costMap, ctx.pose, leg);

    if (!legValid) {
      const rebuilds = task.homePlanRebuilds ?? 0;
      if (rebuilds < MAX_HOME_PLAN_REBUILDS) {
        task.homePlanRebuilds = rebuilds + 1;
        const passages = this.memory.activeZoneId !== 0 ? this.memory.passagesTo(0) : [];
        const rebuilt = buildHomeRoutePlan({
          pose: ctx.pose,
          costMap: ctx.costMap,
          grid: ctx.grid,
          anchor: HOME,
          breadcrumbs: this.memory.trustedBreadcrumbs,
          portalWaypoints: passages,
          graphPassageRoutes: passages.length > 0 ? [passages] : undefined,
          confidence: this.memory.localizationConfidence,
          frameEpoch: this.frameEpoch,
          builtAtMs: ctx.nowMs,
          planId: this.nextPlanIdCounter++,
        });
        if (rebuilt.ok && rebuilt.legs.length > 0 && rebuilt.legs[0]!.source !== 'approach') {
          task.homePlan = rebuilt;
          task.homeLegIndex = 0;
          this.returnRouteModeValue = rebuilt.mode === 'trail' ? 'breadcrumbs' : 'direct';
          const firstLeg = rebuilt.legs[0]!;
          if (isReturnLegValid(ctx.costMap, ctx.pose, firstLeg)) {
            const isFinal = rebuilt.legs.length === 1;
            task.goTo = new GoTo(firstLeg.target, {
              safeRoute: firstLeg.source !== 'relaxed',
              arrivalRadiusM: isFinal ? 0.06 : 0.14,
              speed: PLANNING_PARAMS.vMapping,
              initialRoute: firstLeg.route,
            });
            this.nextTargetPoint = [firstLeg.target.x, firstLeg.target.y];
            return;
          }
        }
      }
      fallbackToGuarded();
      return;
    }

    const isFinalLeg = legIdx === plan.legs.length - 1;
    const canReuseRoute =
      leg.route !== undefined &&
      (legIdx === 0 || distance(ctx.pose, leg.waypoints[0] ?? leg.target) <= 0.35);
    task.goTo = new GoTo(leg.target, {
      safeRoute: leg.source !== 'relaxed',
      arrivalRadiusM: isFinalLeg ? 0.06 : 0.14,
      speed: PLANNING_PARAMS.vMapping,
      initialRoute: canReuseRoute ? leg.route : undefined,
    });
    this.nextTargetPoint = [leg.target.x, leg.target.y];
  }

  private advanceTask(task: ActiveTask, ctx: BehaviorContext, events: BrainEvent[], touching: boolean): BehaviorResult {
    // 1. ReturnHome execution (with optional reverse-breadcrumb prelude)
    if (task.candidate.action === 'ReturnHome') {
      return this.advanceReturnHome(task, ctx, events);
    }

    // 2. Sawtooth perimeter trace (or short obstacle inspection trace)
    if (task.sawtooth) {
      const res = task.sawtooth.step(ctx);
      events.push(...(res.events ?? []));
      if (res.status === 'running') {
        return this.wrap(res, events);
      }
      if (task.sawtooth.closedLoop && task.candidate.action === 'TracePerimeter') {
        this.memory.markPerimeterClosed();
        this.emitCue(events, 'loopClosed', ctx.nowMs);
      }
      if (task.candidate.action === 'InspectObstacle') {
        this.hypotheses.markObstacleInspected(task.candidate.target);
      }
      this.task = undefined;
      return this.chooseAndRun(ctx, events, false);
    }

    // 3. Active GoTo approach leg
    if (task.goTo) {
      if (touching && task.candidate.action === 'TracePerimeter') {
        // Hit wall while approaching perimeter -> engage SawtoothTrace immediately!
        task.goTo = undefined;
        task.touchTarget = undefined;
        task.sawtooth = new SawtoothTrace(task.side ?? 'left', ctx);
        return this.advanceTask(task, ctx, events, false);
      }
      if (touching && task.candidate.action === 'InspectObstacle') {
        task.goTo = undefined;
        task.touchTarget = undefined;
        task.sawtooth = new SawtoothTrace(task.side ?? 'left', ctx, { maxTraceM: 2.2, maxTraceMs: 18_000, maxContacts: 14 });
        return this.advanceTask(task, ctx, events, false);
      }
      if (task.crossing) {
        const { point, nx, ny, halfWidth } = task.crossing;
        const dx = ctx.pose.x - point.x;
        const dy = ctx.pose.y - point.y;
        const depth = dx * nx + dy * ny;
        if (depth > 0 && depth <= .15 && Math.abs(dx * ny - dy * nx) <= halfWidth) task.crossing.crossed = true;
      }
      const res = task.goTo.step(ctx);
      events.push(...(res.events ?? []));
      if (res.events?.some(e => e.kind === 'SoftCollision')) {
        task.contactPending = true;
      }
      if (res.status === 'running') {
        return this.wrap(res, events);
      }
      const succeeded = res.status === 'succeeded';
      task.goTo = undefined;
      if (!succeeded) {
        this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
        this.blacklist.recordFailure(task.candidate.target, ctx.nowMs);
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }

      // GoTo succeeded: handle action-specific completion or transition to controlled touch
      if (task.candidate.action === 'InvestigateOpening') {
        const crossing = task.crossing;
        if (crossing?.crossed && (ctx.pose.x - crossing.point.x) * crossing.nx +
            (ctx.pose.y - crossing.point.y) * crossing.ny > .12) {
          this.hypotheses.markOpeningTraversed(crossing.point);
          if (this.memory.crossOpening(crossing.from, crossing.point, ctx.pose, ctx.nowMs)) {
            this.emitCue(events, 'openingDiscovered', ctx.nowMs);
          }
        } else this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
      if (task.candidate.action === 'ExploreInterior' || task.candidate.action === 'ReturnToZone') {
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
      // Otherwise fall through to controlled low-speed touchTarget
    }

    // 4. Controlled low-speed probe/touch (ConfirmCorner, BridgeWallGap, CloseLoop, RecoverLocalization, TracePerimeter/InspectObstacle start)
    if (task.touchTarget) {
      task.touchStartedAtMs ??= ctx.nowMs;
      task.touchOrigin ??= { x: ctx.pose.x, y: ctx.pose.y };

      if (touching || task.contactPending) {
        task.contactPending = false;
        if (distance(ctx.pose, task.touchTarget) > .18 || ctx.softContact) {
          this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
          this.task = undefined;
          return this.chooseAndRun(ctx, events, touching);
        }
        return this.onControlledTouchContact(task, ctx, events);
      }

      if (ctx.nowMs - task.touchStartedAtMs >= PHASE10_PARAMS.touchTimeoutMs ||
          distance(task.touchOrigin, ctx.pose) >= PHASE10_PARAMS.touchMaxTravelM) {
        // Reached target without hitting a wall -> e.g., wall gap turned out to be open space!
        if (task.candidate.action === 'BridgeWallGap') {
          // A timed-out probe is not proof of crossing. Leave a pending zone for verification.
          if (distance(task.touchOrigin, ctx.pose) >= .3) this.memory.registerZone(ctx.pose, ctx.nowMs, false);
          this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
        } else {
          this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
        }
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }

      const cmd = driveToward(PLANNING_PARAMS.vApproach, direction(ctx.pose, task.touchTarget), ctx.pose.theta);
      return this.wrap({ command: cmd, status: 'running' }, events);
    }

    this.task = undefined;
    return this.chooseAndRun(ctx, events, false);
  }

  private onControlledTouchContact(task: ActiveTask, ctx: BehaviorContext, events: BrainEvent[]): BehaviorResult {
    switch (task.candidate.action) {
      case 'TracePerimeter': {
        task.touchTarget = undefined;
        task.sawtooth = new SawtoothTrace(task.side ?? 'left', ctx);
        return this.advanceTask(task, ctx, events, false);
      }
      case 'InspectObstacle': {
        task.touchTarget = undefined;
        task.sawtooth = new SawtoothTrace(task.side ?? 'left', ctx, { maxTraceM: 2.2, maxTraceMs: 18_000, maxContacts: 14 });
        return this.advanceTask(task, ctx, events, false);
      }
      case 'ConfirmCorner': {
        this.hypotheses.markCornerConfirmed(task.candidate.target);
        this.memory.upsertReference({
          kind: 'corner',
          x: task.candidate.target.x,
          y: task.candidate.target.y,
          nowMs: ctx.nowMs,
          confidence: 0.9,
          verifiedNow: true,
        });
        this.emitCue(events, 'cornerConfirmed', ctx.nowMs);
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
      case 'CloseLoop': {
        this.memory.markReferenceVerified(task.candidate.referenceId, ctx.nowMs, 0.25);
        this.emitCue(events, 'loopClosed', ctx.nowMs);
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
      case 'RecoverLocalization': {
        this.memory.markReferenceVerified(task.candidate.referenceId, ctx.nowMs, 0.30);
        this.emitCue(events, 'localizationRecovered', ctx.nowMs);
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
      case 'BridgeWallGap': {
        // Contact confirms a wall spans the gap; briefly trace along it to link segments
        task.touchTarget = undefined;
        task.sawtooth = new SawtoothTrace(task.side ?? 'left', ctx, { maxTraceM: 1.5, maxTraceMs: 14_000, maxContacts: 10 });
        return this.advanceTask(task, ctx, events, false);
      }
      default: {
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
    }
  }

  private advanceReturnHome(task: ActiveTask, ctx: BehaviorContext, events: BrainEvent[]): BehaviorResult {
    // Phase A1: unified HomePlan leg-by-leg execution (validating each leg before starting)
    if (task.homePlan && task.goTo) {
      const clearInDockZone = distance(ctx.pose, HOME) <= 0.24 && isLineClearStrict(ctx.costMap, ctx.pose, HOME, false);
      if (clearInDockZone || ctx.nowMs - task.startedAtMs >= task.timeoutMs) {
        task.goTo = undefined;
        task.homePlan = undefined;
        task.homeLegIndex = undefined;
        task.returnHome = new ReturnHome();
        this.nextTargetPoint = [0, 0];
      } else if (task.homePlan.epoch !== this.frameEpoch) {
        // Coordinate frame re-anchored mid-return: revalidate/rebuild before continuing
        task.goTo = undefined;
        this.prepareNextHomeLeg(task, ctx);
        if (task.goTo) {
          return this.wrap({ command: { kind: 'stop' }, status: 'running' }, events);
        }
      } else {
        const res = task.goTo.step(ctx);
        events.push(...(res.events ?? []));
        if (res.status === 'running') {
          return this.wrap(res, events);
        }
        task.goTo = undefined;
        if (res.status === 'succeeded') {
          task.homeLegIndex = (task.homeLegIndex ?? 0) + 1;
          this.prepareNextHomeLeg(task, ctx);
          if (task.goTo) {
            return this.wrap({ command: { kind: 'stop' }, status: 'running' }, events);
          }
        } else {
          // Leg failed / obstructed -> force bounded rebuild or fall back cleanly to guarded ReturnHome
          this.prepareNextHomeLeg(task, ctx, true);
          if (task.goTo) {
            return this.wrap({ command: { kind: 'stop' }, status: 'running' }, events);
          }
        }
      }
    }

    // Phase A2: legacy reverse trusted breadcrumbs (when useUnifiedHomePlan === false)
    if (task.goTo && task.breadcrumbChain) {
      if (distance(ctx.pose, HOME) <= 0.28 || ctx.nowMs - task.startedAtMs >= task.timeoutMs) {
        task.goTo = undefined;
        task.breadcrumbChain = undefined;
        task.returnHome = new ReturnHome();
        this.nextTargetPoint = [0, 0];
      } else {
        const res = task.goTo.step(ctx);
        events.push(...(res.events ?? []));
        if (res.status === 'running') {
          return this.wrap(res, events);
        }
        const nextCrumb = res.status === 'succeeded' ? task.breadcrumbChain.shift() : undefined;
        if (nextCrumb) {
          task.goTo = new GoTo(nextCrumb, { safeRoute: false, arrivalRadiusM: 0.14, speed: PLANNING_PARAMS.vMapping });
          this.nextTargetPoint = [nextCrumb.x, nextCrumb.y];
          return this.wrap({ command: { kind: 'stop' }, status: 'running' }, events);
        }
        // Finished breadcrumbs (or a breadcrumb segment failed) -> hand off to guarded ReturnHome
        task.goTo = undefined;
        task.breadcrumbChain = undefined;
        task.returnHome = new ReturnHome();
        this.nextTargetPoint = [0, 0];
      }
    }

    // Phase B: guarded ReturnHome (respects ctx.persistentReturnHome if Better Localization is on)
    task.returnHome ??= new ReturnHome();
    const res = task.returnHome.step(ctx);
    const outEvents: BrainEvent[] = [...events];

    if (res.status === 'running') {
      outEvents.push(...(res.events ?? []));
      return this.wrap(res, outEvents);
    }

    if (res.status === 'succeeded') {
      // Honest arrival confidence: NEVER fake docking!
      const arrivalConf = this.evaluateArrivalConfidence(ctx, task.returnHome);
      this.arrivalConfidenceValue = arrivalConf;
      this.finished = true;
      for (const ev of res.events ?? []) {
        if (ev.kind === 'ReanchorRequested') {
          outEvents.push({ ...ev, arrivalConfidence: arrivalConf });
        } else {
          outEvents.push(ev);
        }
      }
      this.emitCue(outEvents, arrivalConf === 'evidence' ? 'arrivedHomeEvidence' : 'arrivedHomeEstimated', ctx.nowMs);
      return this.wrap({ command: { kind: 'stop' }, status: 'succeeded' }, outEvents);
    }

    // ReturnHome failed: never claim arrival
    this.arrivalConfidenceValue = 'none';
    outEvents.push(...(res.events ?? []));
    return this.wrap({ command: { kind: 'stop' }, status: 'failed' }, outEvents);
  }

  /**
   * Distinguishes evidence-supported arrival from odometry-only estimation.
   * NEVER fakes docking: `evidence` requires either orthogonal home-wall docking contact OR
   * corroborating localization evidence (active wall-line corrector with fresh re-anchor / high
   * confidence + consistent contacts, or high-confidence SLAM).
   */
  private evaluateArrivalConfidence(ctx: BehaviorContext, returnHome: ReturnHome): ArrivalConfidence {
    if (distance(ctx.pose, HOME) > PHASE10_PARAMS.homeZoneRadiusM) return 'none';
    if (returnHome.dockedByWalls) return 'evidence';

    const loc = ctx.localization;
    const recentWallReanchor = loc?.active &&
      loc.lastReanchorAtMs !== null &&
      ctx.nowMs - loc.lastReanchorAtMs <= PHASE10_PARAMS.evidenceReanchorFreshMs &&
      (loc.inlierFraction ?? 0) >= 0.55;
    if (recentWallReanchor && this.memory.contactConsistency >= 0.7) {
      return 'evidence';
    }

    const strongSlam = ctx.spread !== undefined && !ctx.lost &&
      ctx.confidence >= PHASE10_PARAMS.evidenceConfidenceThreshold &&
      ctx.spread <= 0.12;
    if (strongSlam) return 'evidence';

    return 'estimated';
  }

  private emitCue(events: BrainEvent[], cue: Phase10CueKind, t: number): void {
    events.push({ kind: 'Phase10Cue', cue, t });
  }

  private wrap(result: BehaviorResult, events: BrainEvent[]): BehaviorResult {
    return {
      ...result,
      events,
      plannedRoute: this.plannedRoute,
      frontiers: this.frontierPoints,
      wallFollowSide: this.wallFollowSide,
    };
  }
}
