import type { SpatialObservationV2Source } from './spatialObservationV2';
import { wrapRad } from '../../shared/angles';
import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import type { Pose } from '../map/params';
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
import {
  candidateApproachTargetKey,
  planPhase10Candidates,
  type ActiveTargetContext,
  type CandidatePlanOutput,
} from './CandidatePlanner';
import { buildPhase10Features, selectPhase10Candidate } from './features';
import type { EvidencePointMeta, GeometryHints } from './GeometryHints';
import {
  buildHomeRoutePlan,
  isLineClearStrict,
  isReturnLegValid,
  type HomePlan,
  type HomePlanSuccess,
} from './HomeRoutePlan';
import {
  boundedPoseCorrection,
  classifyArrivalHonesty,
  createConfidenceCalibrationState,
  driftWindowFromCalibration,
  LoopClosureEngine,
  updateConfidenceCalibration,
  type ConfidenceCalibrationState,
  type KeyframeTrigger,
  type LandmarkSignature,
} from './LoopClosure';
import {
  RecoveryLadder,
  type RecoveryContactSample,
  type RecoveryDirective,
  type RecoveryTargetSample,
} from './RecoveryLadder';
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
  type Phase10HomeSummary,
  type Phase10HypothesisGeometry,
  type Phase10TopCandidateSummary,
  type ReturnRouteMode,
} from './types';

const HOME: Waypoint = { x: 0, y: 0 };
const MAX_HOME_PLAN_REBUILDS = 2;
const MAX_RECENT_TARGETS = 16;

type ActiveTask = {
  readonly candidate: Phase10Candidate;
  readonly startedAtMs: number;
  readonly timeoutMs: number;
  readonly targetKey: string;
  readonly startPose: Waypoint;
  bestTargetDistM: number;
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

const RETURN_REASON_TEXT: Readonly<Record<string, string>> = {
  manual: 'asked to',
  'battery-low': 'battery low',
  budget: 'saving time to return',
  'budget-per-action': 'saving time to return',
  'no-alternative': 'no reachable goals',
  'no-candidate': 'no reachable goals',
  complete: 'nothing left to explore',
};

/** Zone ids as the HUD names them: 0 is home (A), then B, C, … */
export function zoneLetter(zoneId: number): string {
  return zoneId >= 0 && zoneId < 26 ? String.fromCharCode(65 + zoneId) : String(zoneId);
}

/**
 * One short line for the HUD (13B, doc 09): what BB-8 is doing and why, from brain state only.
 * Never claims precision it does not have: the ETA is the conservative upper bound, rounded.
 */
export function formatIntentSummary(
  action: Phase10Action,
  zoneId: number,
  returnReason: string | null,
  recoveryLevel: number,
  extra: Readonly<{ crossing?: boolean; homeEtaS?: number | null; lowConfidence?: boolean }> = {},
): string {
  const suffix = recoveryLevel > 0 ? ` · recovering (L${recoveryLevel})` : '';
  if (action === 'ReturnHome') {
    const eta = extra.homeEtaS != null && Number.isFinite(extra.homeEtaS) ? ` — ETA ${Math.max(0, Math.round(extra.homeEtaS))} s` : '';
    const why = returnReason ? RETURN_REASON_TEXT[returnReason] : undefined;
    return `Returning home${eta}${why ? ` (${why})` : ''}${suffix}`;
  }
  if (extra.crossing) return `Crossing doorway${suffix}`;
  if (extra.lowConfidence || action === 'RecoverLocalization') return `Looking for a reference${suffix}`;
  const zone = zoneLetter(zoneId);
  const labels: Readonly<Record<Phase10Action, string>> = {
    TracePerimeter: `Tracing the walls of zone ${zone}`,
    InvestigateOpening: 'Investigating a possible doorway',
    ConfirmCorner: 'Confirming a corner',
    BridgeWallGap: 'Checking a gap in the wall',
    ExploreInterior: `Exploring zone ${zone}`,
    InspectObstacle: 'Probing an unknown object',
    CloseLoop: 'Closing the loop on a known place',
    RecoverLocalization: 'Looking for a reference',
    ReturnToZone: `Going back to zone ${zone}`,
    ReturnHome: 'Returning home',
  };
  return `${labels[action]}${suffix}`;
}

/** Inputs of the latest candidate decision, exposed read-only for the v2 observation builder. */
export type Phase10DecisionContext = Readonly<{
  plan: CandidatePlanOutput;
  costMapRes: number;
  pose: Readonly<Pose>;
  nowMs: number;
  grid: BehaviorContext['grid'];
}>;

/**
 * Full Phase 10 / 11 autonomy behavior:
 * - Bounded pure deterministic SessionMemory backed by ZoneGraph & PassageTracker
 * - Structural hypotheses kept separate from confirmed occupancy (never mutates ChunkedGrid or blocks A*)
 * - Phase 11B bounded raw pool (~32) -> safety/budget filter -> swept-disk IG + normalized scoring + Lookahead-2 -> 12 diverse slots
 * - RecoveryLadder with command-conditioned stall classification, (target, approachSide) cooldowns, and return-order preservation
 * - LoopClosureEngine in diagnostic (read-only default) or boundedCorrection mode with anisotropic calibration
 * - GeometryHints.applyWithEvidence wired with per-slot evidencePoints & frameEpoch (the one hint path for phone and simulator)
 * - Honest arrival classification via classifyArrivalHonesty (never promotes 'none')
 * - Exposes exact Float32Array(304) & Uint8Array(12) to optional `phase10Decide` callback with heuristic fallback
 */
export class Phase10Explore implements Behavior {
  readonly name = 'Phase10Explore' as const;
  readonly memory = new SessionMemory();
  readonly hypotheses = new StructureHypotheses();
  readonly recovery = new RecoveryLadder();
  readonly loopClosure: LoopClosureEngine;
  readonly stats: Phase10Stats = {
    decisions: 0,
    policyDecisions: 0,
    fallbacks: 0,
    loopRecoveries: 0,
    timeouts: 0,
    actions: PHASE10_ACTIONS.map(() => 0),
  };

  private readonly decide?: Phase10Decide;
  private readonly geometryHints?: GeometryHints;
  private readonly budgetMs: number;
  private readonly onDecision?: DecisionObserver;
  private readonly useUnifiedHomePlan: boolean;
  private readonly useLookahead: boolean;
  private readonly useZoneGraphRouting: boolean;
  private readonly useRecoveryLadder: boolean;
  private readonly useEvidencePoints: boolean;
  private readonly missionId: string;
  private readonly tracker = new FrontierTracker();
  private readonly blacklist = new FrontierBlacklist();
  private readonly featuresBuf = new Float32Array(PHASE10_FEATURE_DIM);
  private readonly maskBuf = new Uint8Array(PHASE10_CANDIDATE_SLOTS);
  private readonly recentTargets: RecoveryTargetSample[] = [];

  private task?: ActiveTask;
  private returnRequested = false;
  private manualReturnRequested = false;
  private batteryLowLatched = false;
  private discovering = true;
  private decisionSequence = 0;
  private nextPlanIdCounter = 1;
  private lastReanchors = 0;
  private lastPose?: Pose;
  private lastCommandKind: 'none' | 'stop' | 'rotate' | 'roll' = 'none';
  private lastCommandSpeedMps = 0;
  private lastReserveS: number;
  private calibration: ConfidenceCalibrationState = createConfidenceCalibrationState();
  private lastRecoveryDirective?: RecoveryDirective;
  private lastEvidencePointsValue: readonly (EvidencePointMeta | null)[] = [];
  private topCandidatesValue: readonly Phase10TopCandidateSummary[] = [];
  private returnReasonValue: string | null = null;

  /** Preserve the session route when the user asks to return mid-exploration. */
  requestReturn(): void {
    this.manualReturnRequested = true;
    this.returnRequested = true;
    this.returnReasonValue = 'manual';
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
  private lastPlanValue?: Phase10DecisionContext;
  private lastDecisionMs = -Infinity;
  private lastConfidenceLow = false;
  private finished = false;
  private geometryHintsFailedValue = false;
  private appliedPoseCorrections = 0;
  private pendingCorrection?: { t: number; index: number; dx: number; dy: number };
  private appliedShift = { dx: 0, dy: 0, distanceM: 0 };
  private routePoseEpoch = 0;
  // 13B visibility state (read-only views; never feeds back into decisions)
  private lastNowMs = 0;
  private homeSummaryValue: Phase10HomeSummary | null = null;
  private homeSummaryAtMs = 0;
  private geometryCache?: Phase10HypothesisGeometry;
  private lastRecoveryLevel = 0;
  private lastAnnouncedOpeningId: number | null = null;
  private goalsExhaustedAnnounced = false;

  constructor(options: Phase10ExploreOptions = {}) {
    this.decide = options.decide;
    this.geometryHints = options.geometryHints;
    this.budgetMs = options.budgetMs ?? PHASE10_PARAMS.defaultBudgetMs;
    this.onDecision = options.onDecision;
    this.useUnifiedHomePlan = options.useUnifiedHomePlan ?? true;
    this.useLookahead = options.useLookahead ?? true;
    this.useZoneGraphRouting = options.useZoneGraphRouting ?? true;
    this.useRecoveryLadder = options.useRecoveryLadder ?? true;
    this.useEvidencePoints = options.useEvidencePoints ?? true;
    this.missionId = options.missionId ?? 'session';
    this.loopClosure = new LoopClosureEngine({ mode: options.loopClosureMode ?? 'diagnostic' });
    this.lastReserveS = this.budgetMs / 1000;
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

  /** Plan and inputs behind the latest decision (set before `decide` runs); read by the v2 observation builder. */
  get lastDecisionContext(): Phase10DecisionContext | undefined {
    return this.lastPlanValue;
  }

  /** Exactly the same spatial feature inputs for the offline evaluator and the app. */
  spatialObservationSource(v1Features: Float32Array, mask: Uint8Array): SpatialObservationV2Source | undefined {
    const ctx = this.lastPlanValue;
    if (!ctx) return undefined;
    return {
      pose: ctx.pose, grid: ctx.grid, nowMs: ctx.nowMs,
      memory: this.memory, hypotheses: this.hypotheses, v1Features, mask,
      candidates: ctx.plan.candidates, remainingS: ctx.plan.remainingS, costMapRes: ctx.costMapRes,
    };
  }

  get lastMask(): Readonly<Uint8Array> {
    return this.maskBuf;
  }

  /** Loop-closure pose corrections acknowledged this session (always 0 in the default diagnostic mode). */
  get poseCorrections(): number {
    return this.appliedPoseCorrections;
  }

  /** True once geometry inference failed; the policy is then skipped for the rest of the session. */
  get geometryHintsFailed(): boolean {
    return this.geometryHintsFailedValue;
  }

  get lastEvidencePoints(): readonly (EvidencePointMeta | null)[] {
    return this.lastEvidencePointsValue;
  }

  get status(): Phase10Status {
    const recoveryLevel = this.recovery.currentLevel;
    const activeZoneId = this.memory.activeZoneId;
    const etaUpper = this.homeSummaryValue?.etaUpperS ?? null;
    const homeEtaS = etaUpper === null ? null
      : Math.max(0, etaUpper - Math.max(0, this.lastNowMs - this.homeSummaryAtMs) / 1000);
    const crossing = this.task?.crossing !== undefined && !this.task.crossing.crossed;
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
      topCandidates: this.topCandidatesValue,
      returnReason: this.returnReasonValue,
      intentSummary: formatIntentSummary(
        this.currentIntent,
        activeZoneId,
        this.returnReasonValue,
        recoveryLevel,
        { crossing, homeEtaS, lowConfidence: this.lastConfidenceLow },
      ),
      frameEpoch: this.memory.frameEpoch,
      activeZoneId,
      recoveryLevel,
      homeEtaS,
      home: this.homeSummaryValue,
      hypothesisGeometry: this.hypothesisGeometry,
      recovering: recoveryLevel > 0,
    };
  }

  /** Cached flat hypothesis geometry; rebuilt only when the hypotheses changed (13B). */
  get hypothesisGeometry(): Phase10HypothesisGeometry {
    if (this.geometryCache?.revision !== this.hypotheses.revision) this.geometryCache = this.hypotheses.buildGeometry();
    return this.geometryCache;
  }

  /** Resets session memory, hypotheses, recovery ladder, and loop closure cleanly (new map or re-anchor). */
  resetSession(nowMs = 0): void {
    this.memory.reset(nowMs);
    this.hypotheses.reset();
    this.recovery.reset();
    this.loopClosure.reset();
    this.geometryHints?.invalidateCache();
    this.calibration = createConfidenceCalibrationState();
    this.blacklist.clear();
    this.recentTargets.length = 0;
    this.task = undefined;
    this.returnRequested = false;
    this.manualReturnRequested = false;
    this.batteryLowLatched = false;
    this.discovering = true;
    this.decisionSequence = 0;
    this.nextPlanIdCounter = 1;
    this.lastReanchors = 0;
    this.lastPose = undefined;
    this.lastCommandKind = 'none';
    this.lastCommandSpeedMps = 0;
    this.lastReserveS = this.budgetMs / 1000;
    this.lastRecoveryDirective = undefined;
    this.lastEvidencePointsValue = [];
    this.topCandidatesValue = [];
    this.returnReasonValue = null;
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
    this.geometryHintsFailedValue = false;
    this.appliedPoseCorrections = 0;
    this.pendingCorrection = undefined;
    this.appliedShift = { dx: 0, dy: 0, distanceM: 0 };
    this.lastNowMs = nowMs;
    this.homeSummaryValue = null;
    this.homeSummaryAtMs = nowMs;
    this.lastRecoveryLevel = 0;
    this.lastAnnouncedOpeningId = null;
    this.goalsExhaustedAnnounced = false;
  }

  resetNavigation(): void {
    this.task = undefined;
    this.discoveryHeading = undefined;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    const events: BrainEvent[] = [];
    this.lastNowMs = ctx.nowMs;
    if (this.finished) {
      return this.wrap({ command: { kind: 'stop' }, status: 'succeeded' }, events);
    }

    // Reset memory, hypotheses, recovery ladder, and loop closure if grid instance changed (new map)
    if (this.memory.syncGrid(ctx.grid, ctx.nowMs)) {
      this.hypotheses.reset();
      this.recovery.reset();
      this.loopClosure.reset();
      this.pendingCorrection = undefined;
      this.appliedShift = { dx: 0, dy: 0, distanceM: 0 };
      this.geometryHints?.invalidateCache();
      this.calibration = createConfidenceCalibrationState();
      this.blacklist.clear();
      this.recentTargets.length = 0;
      this.task = undefined;
      this.arrivalConfidenceValue = 'none';
      this.lastReanchors = 0;
      this.lastPose = undefined;
      this.lastRecoveryDirective = undefined;
    }

    const pending = this.pendingCorrection;
    this.pendingCorrection = undefined;
    if (pending && pending.t === ctx.poseCorrectionAck &&
        this.loopClosure.applyCorrection(pending.index, pending.dx, pending.dy)) {
      this.appliedPoseCorrections++;
      this.appliedShift.dx += pending.dx;
      this.appliedShift.dy += pending.dy;
      this.appliedShift.distanceM += Math.hypot(pending.dx, pending.dy);
      this.memory.acknowledgePoseCorrection();
      this.lastPose = undefined;
    }
    if (this.routePoseEpoch !== this.memory.poseEpoch) {
      this.task = undefined;
      this.lastPlanValue = undefined;
      this.homeSummaryValue = null;
      this.routePoseEpoch = this.memory.poseEpoch;
    }

    // Track coordinate-frame re-anchoring so ZoneGraph, HomePlan, and GeometryHints invalidate cleanly
    if (ctx.localization && ctx.localization.reanchors > this.lastReanchors) {
      this.lastReanchors = ctx.localization.reanchors;
      this.memory.incrementFrameEpoch(ctx.nowMs);
      this.appliedShift = { dx: 0, dy: 0, distanceM: 0 };
    }

    // Battery-low and manual return orders latch permanently and never revert to exploration
    if (ctx.batteryState === BATTERY_LOW) {
      this.batteryLowLatched = true;
      this.returnRequested = true;
      this.returnReasonValue = 'battery-low';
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

    // Update anisotropic calibration from incremental pose motion (not across a loop-closure jump)
    if (this.lastPose) {
      const stepDist = distance(this.lastPose, ctx.pose);
      const turnRad = Math.abs(wrapRad(ctx.pose.theta - this.lastPose.theta));
      if (stepDist < 0.6) {
        this.calibration = updateConfidenceCalibration(this.calibration, {
          distanceM: stepDist,
          turnRad,
          motionHeadingRad: ctx.pose.theta,
          correctorActive: ctx.localization?.active,
          rawConfidenceIndex: this.memory.localizationConfidence,
        });
      }
    }
    this.lastPose = { x: ctx.pose.x, y: ctx.pose.y, theta: ctx.pose.theta };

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

    // Record contact in memory and update calibration when consistent
    if (touching) {
      const known = ctx.newObstacle === false;
      const contactRec = this.memory.recordContact({
        pose: ctx.pose,
        impactDirRad: ctx.impactDirRad,
        nowMs: ctx.nowMs,
        grid: ctx.grid,
        known,
        soft: ctx.softContact === true,
        activeRouteInterrupted: this.task?.goTo !== undefined,
      });
      if (contactRec.consistent && contactRec.known) {
        this.calibration = updateConfidenceCalibration(this.calibration, {
          verifiedWallNormalRad: contactRec.impactDirRad,
          verificationQuality: 0.65,
          rawConfidenceIndex: this.memory.localizationConfidence,
        });
      }
    }

    // Observe pose through ZoneGraph / PassageTracker to detect doorway crossings independent of action name (Section 5.3)
    const zoneObs = this.memory.observeZonePose(ctx.pose, ctx.nowMs, ctx.costMap);
    for (const crossing of zoneObs.crossings) {
      this.hypotheses.markOpeningTraversed(crossing.crossingPoint);
      const destZone = crossing.toZone !== null ? this.memory.zoneGraph.getZone(crossing.toZone) : undefined;
      if (destZone && destZone.workDone.visitSamples <= 2) {
        this.emitCue(events, 'openingDiscovered', ctx.nowMs);
      }
      this.recordLoopClosureKeyframe(ctx, 'portal');
    }

    // Record periodic diagnostic keyframes in LoopClosureEngine (read-only in default 'diagnostic' mode)
    this.stepLoopClosure(ctx, events);

    // Track meaningful localization confidence drop / recovery transitions
    const conf = this.memory.localizationConfidence;
    if (!this.lastConfidenceLow && conf < PHASE10_PARAMS.lowConfidenceThreshold) {
      this.lastConfidenceLow = true;
      this.emitCue(events, 'localizationDegraded', ctx.nowMs);
    } else if (this.lastConfidenceLow && conf >= PHASE10_PARAMS.recoveredConfidenceThreshold) {
      this.lastConfidenceLow = false;
      this.emitCue(events, 'localizationRecovered', ctx.nowMs);
    }

    // Step RecoveryLadder (command-conditioned stall classification + return-order preservation)
    const recoveryDirective = this.stepRecoveryLadder(ctx);
    this.lastRecoveryDirective = recoveryDirective;
    const recoveryLevelNow = this.recovery.currentLevel;
    if (this.lastRecoveryLevel > 0 && recoveryLevelNow === 0) this.emitCue(events, 'recoveryResolved', ctx.nowMs);
    this.lastRecoveryLevel = recoveryLevelNow;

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

    // Act on RecoveryLadder directives while strictly preserving any active return order (Section 8.2)
    if (recoveryDirective.issue === 'staleTelemetry' && recoveryDirective.action === 'haltSafe') {
      return this.wrap({ command: { kind: 'stop' }, status: 'running' }, events);
    }

    const task = this.task;
    if (task) {
      const distToTarget = distance(ctx.pose, task.candidate.target);
      if (distToTarget < task.bestTargetDistM) task.bestTargetDistM = distToTarget;
    }

    if (!task) {
      return this.chooseAndRun(ctx, events, touching);
    }

    const returnActive =
      recoveryDirective.preserveReturnOrder ||
      this.returnRequested ||
      this.manualReturnRequested ||
      this.batteryLowLatched ||
      task.candidate.action === 'ReturnHome';

    // A persistent issue can span many ticks. Give the replacement task time to move.
    // Level 4 and the independent stale-telemetry stop remain continuous.
    const reactToRecovery = recoveryDirective.level === 4 || recoveryDirective.enteredNewLevel;
    if (!returnActive && reactToRecovery) {
      if (recoveryDirective.level === 2 && recoveryDirective.action === 'retreatAndShiftApproach') {
        // Flip side / shift approach on next decision without blacklisting opposite approach
        this.task = undefined;
        return this.chooseAndRun(ctx, events, touching);
      }
      if (recoveryDirective.level === 3 && recoveryDirective.action === 'cooldownAndSwitch') {
        this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
        this.memory.markLoopRecovery();
        this.stats.loopRecoveries++;
        this.emitCue(events, 'loopRecovery', ctx.nowMs);
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
      if (recoveryDirective.level === 4) {
        if (recoveryDirective.action === 'returnHome') {
          this.returnRequested = true;
          this.returnReasonValue = 'recovery-budget';
          this.task = undefined;
          return this.chooseAndRun(ctx, events, false);
        }
        if (recoveryDirective.action === 'seekReference') {
          this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
          this.task = undefined;
          return this.chooseAndRun(ctx, events, false);
        }
        if (recoveryDirective.action === 'haltSafe') {
          return this.wrap({ command: { kind: 'stop' }, status: 'running' }, events);
        }
      }
    } else if (
      returnActive &&
      task.candidate.action === 'ReturnHome' &&
      task.homePlan &&
      task.goTo &&
      reactToRecovery
    ) {
      // Preserve return order: trigger bounded return-leg rebuild without leaving ReturnHome
      task.goTo = undefined;
      this.prepareNextHomeLeg(task, ctx, true);
    }

    // A frontier probe just discovered a surface. Decide at the contact while the tangent is
    // available, before GoTo backs into the inflated footprint and loses all reachable frontiers.
    if (touching && task.goTo && (task.candidate.action === 'ExploreInterior' ||
        task.candidate.action === 'InvestigateOpening' || task.candidate.action === 'ReturnToZone')) {
      this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
      this.recovery.recordApproachFailure(task.targetKey, task.side ?? 'default', ctx.nowMs, false);
      this.task = undefined;
      return this.chooseAndRun(ctx, events, true);
    }

    // Loop detection & recovery (except while already returning home)
    if (task.candidate.action !== 'ReturnHome' && this.memory.isLooping) {
      this.memory.markLoopRecovery();
      this.stats.loopRecoveries++;
      this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
      this.recovery.recordApproachFailure(task.targetKey, task.side ?? 'default', ctx.nowMs, true);
      this.emitCue(events, 'loopRecovery', ctx.nowMs);
      this.task = undefined;
      return this.chooseAndRun(ctx, events, false);
    }

    // Task timeout interrupt (ReturnHome manages its own persistent/classic bounds)
    if (task.candidate.action !== 'ReturnHome' && ctx.nowMs - task.startedAtMs >= task.timeoutMs) {
      this.stats.timeouts++;
      this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
      this.recovery.recordApproachFailure(task.targetKey, task.side ?? 'default', ctx.nowMs, true);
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

  private stepRecoveryLadder(ctx: BehaviorContext): RecoveryDirective {
    if (!this.useRecoveryLadder) {
      // Ablation: no ladder escalation or cooldowns. The stale-telemetry halt is safety, so it stays.
      const telemetryAgeMs = Math.max(0, ctx.telemetryAgeMs ?? 0);
      return telemetryAgeMs >= this.recovery.params.staleTelemetryMs
        ? { level: 0, issue: 'staleTelemetry', action: 'haltSafe', preserveReturnOrder: true, reason: 'stale telemetry' }
        : { level: 0, issue: 'none', action: 'continue', preserveReturnOrder: false, reason: 'ladder disabled' };
    }
    const recentContacts: RecoveryContactSample[] = this.memory.recentContacts.slice(-12).map(c => ({
      x: c.x,
      y: c.y,
      impactDirRad: c.impactDirRad,
      tMs: c.tMs,
      inPreviouslyFreeSpace: !c.consistent,
      onVerifiedFreeLeg: !c.consistent && this.task?.goTo !== undefined,
      consistent: c.consistent,
    }));

    const isIntentionalTurn = this.lastCommandKind === 'rotate';
    const isBraking = this.lastCommandKind === 'stop' || this.lastCommandKind === 'none';
    const commandedForwardMps =
      this.lastCommandKind === 'roll'
        ? (ctx.commandedSpeedMps > 0 ? ctx.commandedSpeedMps : this.lastCommandSpeedMps)
        : 0;

    return this.recovery.step({
      time: ctx.nowMs,
      pose: ctx.pose,
      commandedSpeedMps: commandedForwardMps,
      isIntentionalTurn,
      isPaused: Boolean(ctx.duringAnimation),
      isInspecting: Boolean(this.task?.touchTarget && !this.task?.goTo),
      isManualReturn: this.manualReturnRequested,
      isReturnMode: this.returnRequested || this.batteryLowLatched || this.stage === 'return',
      isBraking,
      recentContacts,
      recentTargets: this.recentTargets,
      localizationConfidence: this.memory.localizationConfidence,
      telemetryAgeMs: Math.max(0, ctx.telemetryAgeMs ?? 0),
      remainingBudgetReserveS: this.lastReserveS,
      currentTargetKey: this.task?.targetKey,
      approachSide: this.task?.side ?? 'default',
      exploredAreaM2: this.memory.exploredAreaM2,
      poseReliable: !ctx.lost,
    });
  }

  private stepLoopClosure(ctx: BehaviorContext, events: BrainEvent[]): void {
    const isOrigin = this.loopClosure.keyframes.length === 0;
    const kf = this.recordLoopClosureKeyframe(ctx, isOrigin ? 'origin' : 'travel');
    if (
      kf &&
      !isOrigin &&
      kf.landmarks.length >= 2 &&
      this.memory.distanceSinceReferenceM >= PHASE10_PARAMS.closeLoopMinTravelM
    ) {
      const proposal = this.loopClosure.proposeClosure({
        fromPoseIndex: kf.index,
        driftWindow: driftWindowFromCalibration(this.calibration),
      });
      // boundedCorrection (ADR-037): a capped translation, applied by the localization path that owns
      // the pose (CorrectedOdometry -> mapper.setPose). Diagnostic mode never reaches this.
      const correction = boundedPoseCorrection(proposal, this.loopClosure.proposals.slice(0, -1), undefined, this.appliedShift);
      if (correction.apply) {
        this.pendingCorrection = { t: ctx.nowMs, index: proposal.fromPoseIndex, dx: correction.dx, dy: correction.dy };
        events.push({ kind: 'PoseCorrection', source: 'loopClosure', dx: correction.dx, dy: correction.dy, t: ctx.nowMs });
      }
    }
  }

  private recordLoopClosureKeyframe(ctx: BehaviorContext, trigger: KeyframeTrigger) {
    const landmarks = this.buildLocalLandmarks(ctx);
    return this.loopClosure.addKeyframe({
      pose: ctx.pose,
      tMs: ctx.nowMs,
      cumulativeTravelM: this.memory.traveledDistanceM,
      trigger,
      zoneId: this.memory.activeZoneId,
      landmarks,
    });
  }

  private buildLocalLandmarks(ctx: BehaviorContext): LandmarkSignature[] {
    const epoch = this.memory.frameEpoch;
    const zoneId = this.memory.activeZoneId;
    const travel = this.memory.traveledDistanceM;
    const out: LandmarkSignature[] = [];

    for (const corner of this.hypotheses.cornerHypotheses) {
      if (!corner.confirmed || distance(ctx.pose, corner) > 1.8) continue;
      const segA = this.hypotheses.wallSegments.find(w => w.id === corner.segmentA);
      const segB = this.hypotheses.wallSegments.find(w => w.id === corner.segmentB);
      if (!segA || !segB) continue;
      out.push({
        id: corner.id,
        kind: 'corner',
        center: { x: corner.x, y: corner.y },
        primaryNormalRad: segA.normalRad,
        primaryTangentRad: wrapRad(segA.normalRad + Math.PI / 2),
        primaryLengthM: segA.lengthM,
        secondaryNormalRad: segB.normalRad,
        secondaryTangentRad: wrapRad(segB.normalRad + Math.PI / 2),
        secondaryLengthM: segB.lengthM,
        freeSideNormalRad: corner.bisectorRad,
        epoch,
        observedAtMs: ctx.nowMs,
        independentCount: Math.max(1, corner.touches),
        zoneId,
        observerPose: { x: ctx.pose.x, y: ctx.pose.y, theta: ctx.pose.theta },
        cumulativeTravelM: travel,
      });
      if (out.length >= 6) break;
    }

    for (const wall of this.hypotheses.wallSegments) {
      if (out.length >= 10) break;
      const mx = (wall.x0 + wall.x1) * 0.5;
      const my = (wall.y0 + wall.y1) * 0.5;
      if (distance(ctx.pose, { x: mx, y: my }) > 1.8) continue;
      out.push({
        id: wall.id,
        kind: 'wall',
        center: { x: mx, y: my },
        primaryNormalRad: wall.normalRad,
        primaryTangentRad: wrapRad(wall.normalRad + Math.PI / 2),
        primaryLengthM: wall.lengthM,
        freeSideNormalRad: wrapRad(wall.normalRad + Math.PI),
        epoch,
        observedAtMs: ctx.nowMs,
        independentCount: Math.max(1, wall.supportCount),
        zoneId,
        observerPose: { x: ctx.pose.x, y: ctx.pose.y, theta: ctx.pose.theta },
        cumulativeTravelM: travel,
      });
    }

    return out;
  }

  private buildActiveTargetContext(ctx: BehaviorContext): ActiveTargetContext | undefined {
    const task = this.task;
    if (!task || task.candidate.action === 'ReturnHome') return undefined;
    const initialDist = distance(task.startPose, task.candidate.target);
    const currentDist = distance(ctx.pose, task.candidate.target);
    const makingProgress =
      this.recovery.currentLevel === 0 &&
      (initialDist - currentDist >= 0.10 || currentDist <= task.bestTargetDistM + 0.08);
    return {
      action: task.candidate.action,
      target: task.candidate.target,
      makingProgress,
    };
  }

  private chooseAndRun(ctx: BehaviorContext, events: BrainEvent[], atContact: boolean): BehaviorResult {
    // At most one full candidate decision per tick
    if (this.lastDecisionMs === ctx.nowMs) {
      return this.wrap({ command: { kind: 'stop' }, status: 'running' }, events);
    }
    this.lastDecisionMs = ctx.nowMs;

    const frameEpoch = this.memory.frameEpoch;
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
      frameEpoch,
      nextPlanId: () => this.nextPlanIdCounter++,
      useLookahead: this.useLookahead,
      useZoneGraphRouting: this.useZoneGraphRouting,
      activeTarget: this.buildActiveTargetContext(ctx),
      localizationCalibration: this.calibration,
      isApproachOnCooldown: this.useRecoveryLadder
        ? (targetKey, side) => this.recovery.isApproachOnCooldown(targetKey, side, ctx.nowMs)
        : undefined,
    });

    this.stage = plan.stage;
    this.frontierPoints = plan.frontiers;
    this.budgetReserveValue = plan.reserveRatio;
    this.lastReserveS = plan.reserveS;
    this.lastEvidencePointsValue = plan.evidencePoints;
    this.lastPlanValue = { plan, costMapRes: ctx.costMap.res, pose: { ...ctx.pose }, nowMs: ctx.nowMs, grid: ctx.grid };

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

    // Apply optional GeometryHints using per-slot evidencePoints + frameEpoch (legacy fallback when useEvidencePoints === false).
    // This is the only place hints are applied, on the phone and in the simulator (ADR-038). Hints only
    // rescore a copy of the candidate features: never occupancy, reachability, or A*.
    let policyFeatures: Float32Array = this.featuresBuf;
    if (this.geometryHints && !this.geometryHintsFailedValue) {
      const hinted = this.useEvidencePoints
        ? this.geometryHints.applyWithEvidence(
            this.featuresBuf,
            this.maskBuf,
            ctx.grid,
            ctx.pose,
            ctx.nowMs,
            plan.evidencePoints,
            { frameEpoch },
          )
        : this.geometryHints.apply(
            this.featuresBuf,
            this.maskBuf,
            ctx.grid,
            ctx.pose,
            ctx.nowMs,
            { frameEpoch },
          );
      if (hinted) {
        policyFeatures = hinted;
        this.featuresBuf.set(hinted);
      } else {
        // A policy trained with hints must not see unhinted features: deterministic ranking from here on.
        this.geometryHintsFailedValue = true;
      }
    }

    const decide = this.geometryHints && this.geometryHintsFailedValue ? undefined : this.decide;
    const selection = selectPhase10Candidate(plan.candidates, policyFeatures, this.maskBuf, decide);
    if (!decide && this.decide) this.stats.fallbacks++;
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
    this.returnReasonValue = returnReason;

    // Build compact top-candidates summary for HUD / diagnostics
    const topKept: Phase10TopCandidateSummary[] = plan.candidates.slice(0, 3).map(c => ({
      action: c.action,
      score: c.heuristicScore,
      dropReason: 'kept',
      infoGain: c.infoGain,
      travelTimeS: c.travelTimeS,
      homeCostS: c.homeCostS,
      returnMarginS: plan.remainingS - c.travelTimeS - c.homeCostS,
      risk: c.uncertainty,
    }));
    const firstDropped = plan.candidateTraces.find(t => t.dropReason !== 'kept');
    if (firstDropped && topKept.length < 5) {
      topKept.push({
        action: firstDropped.action,
        score: firstDropped.heuristicScore,
        dropReason: firstDropped.dropReason,
        infoGain: firstDropped.infoGain,
        travelTimeS: firstDropped.travelTimeS,
        homeCostS: firstDropped.homeCostS,
        returnMarginS: plan.remainingS - firstDropped.travelTimeS - firstDropped.homeCostS,
        risk: firstDropped.uncertainty,
      });
    }
    this.topCandidatesValue = topKept;
    this.homeSummaryValue = {
      routeMode: plan.routeMode,
      routeId: plan.routeId,
      etaRawS: plan.homeEtaRawS,
      etaUpperS: plan.homeEtaUpperS,
      reserveS: plan.reserveS,
      remainingS: plan.remainingS,
    };
    this.homeSummaryAtMs = ctx.nowMs;
    // 13B cues from the decision itself: a doorway first chosen, and goals exhausted (once per mission).
    if (chosen?.action === 'InvestigateOpening' && chosen.hypothesisId !== undefined &&
        chosen.hypothesisId !== this.lastAnnouncedOpeningId) {
      this.lastAnnouncedOpeningId = chosen.hypothesisId;
      this.emitCue(events, 'openingSelected', ctx.nowMs);
    }
    if (returnReason === 'complete' && !this.goalsExhaustedAnnounced) {
      this.goalsExhaustedAnnounced = true;
      this.emitCue(events, 'goalsExhausted', ctx.nowMs);
    }

    if (this.onDecision) {
      let mapRevision = 0;
      ctx.grid.forEachChunk((_cx, _cy, rev) => {
        mapRevision += rev;
      });
      const trace: DecisionTrace = {
        missionId: this.missionId,
        sequence: ++this.decisionSequence,
        tMs: ctx.nowMs,
        frameEpoch,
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

    // Record selected target in bounded history for RecoveryLadder oscillation detection
    this.recentTargets.push({
      targetKey: candidateApproachTargetKey(chosen.action, chosen.target, chosen),
      approachSide: chosen.side ?? 'default',
      x: chosen.target.x,
      y: chosen.target.y,
      tMs: ctx.nowMs,
    });
    if (this.recentTargets.length > MAX_RECENT_TARGETS) {
      this.recentTargets.shift();
    }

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
      targetKey: candidateApproachTargetKey(candidate.action, candidate.target, candidate),
      startPose: { x: ctx.pose.x, y: ctx.pose.y },
      bestTargetDistM: distance(ctx.pose, candidate.target),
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
            base.crossing = {
              from: this.memory.activeZoneId,
              point: opening,
              nx,
              ny,
              halfWidth: opening.widthM / 2,
              crossed: false,
            };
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
        base.returnHome = new ReturnHome({ preciseDock: true });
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
      targetKey: 'ReturnHome:origin',
      startPose: { x: ctx.pose.x, y: ctx.pose.y },
      bestTargetDistM: distance(ctx.pose, HOME),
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
    task.returnHome = new ReturnHome({ preciseDock: true });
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
      task.returnHome = new ReturnHome({ preciseDock: true });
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
    const frameEpoch = this.memory.frameEpoch;
    const epochValid = plan.epoch === frameEpoch;
    const legValid = !forceRebuild && epochValid && isReturnLegValid(ctx.costMap, ctx.pose, leg);

    if (!legValid) {
      const rebuilds = task.homePlanRebuilds ?? 0;
      if (rebuilds < MAX_HOME_PLAN_REBUILDS) {
        task.homePlanRebuilds = rebuilds + 1;
        const zoneRoutes = this.useZoneGraphRouting && this.memory.activeZoneId !== 0
          ? this.memory.planZoneRoutesTo(0, ctx.nowMs, ctx.costMap, ctx.pose, 2)
          : [];
        const graphPassageRoutes = zoneRoutes
          .map(r => r.steps.map(s => ({ x: s.center.x, y: s.center.y })))
          .filter(chain => chain.length > 0);
        const portalWaypoints = this.memory.passageTracker
          .getPassages(frameEpoch)
          .filter(p => p.state !== 'rejected')
          .map(p => ({ x: p.center.x, y: p.center.y }));
        const rebuilt = buildHomeRoutePlan({
          pose: ctx.pose,
          costMap: ctx.costMap,
          grid: ctx.grid,
          anchor: HOME,
          breadcrumbs: this.memory.trustedBreadcrumbs,
          portalWaypoints: portalWaypoints.length > 0 ? portalWaypoints : undefined,
          graphPassageRoutes: graphPassageRoutes.length > 0 ? graphPassageRoutes : undefined,
          confidence: this.memory.localizationConfidence,
          frameEpoch,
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
        this.emitCue(events, 'obstacleProbed', ctx.nowMs);
      }
      if (res.status === 'succeeded') {
        this.recovery.markTaskCompleted(ctx.nowMs);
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
        this.recovery.recordApproachFailure(task.targetKey, task.side ?? 'default', ctx.nowMs, false);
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
          if (this.memory.crossOpening(crossing.from, crossing.point, ctx.pose, ctx.nowMs, ctx.costMap)) {
            this.emitCue(events, 'openingDiscovered', ctx.nowMs);
          }
          this.recovery.markTaskCompleted(ctx.nowMs);
        } else {
          this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
          this.recovery.recordApproachFailure(task.targetKey, task.side ?? 'default', ctx.nowMs, false);
        }
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
      if (task.candidate.action === 'ExploreInterior' || task.candidate.action === 'ReturnToZone') {
        this.recovery.markTaskCompleted(ctx.nowMs);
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
          this.recovery.recordApproachFailure(task.targetKey, task.side ?? 'default', ctx.nowMs, false);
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
          if (distance(task.touchOrigin, ctx.pose) >= .3) {
            this.memory.registerZone(ctx.pose, ctx.nowMs, false, ctx.costMap);
          }
          this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
        } else {
          this.memory.recordFailedAttempt(task.candidate.target, task.candidate.action, ctx.nowMs);
        }
        this.recovery.recordApproachFailure(task.targetKey, task.side ?? 'default', ctx.nowMs, false);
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
        this.calibration = updateConfidenceCalibration(this.calibration, {
          verifiedCorner: true,
          verificationQuality: 0.85,
          rawConfidenceIndex: this.memory.localizationConfidence,
        });
        this.recordLoopClosureKeyframe(ctx, 'corner');
        this.recovery.markTaskCompleted(ctx.nowMs);
        this.emitCue(events, 'cornerConfirmed', ctx.nowMs);
        this.task = undefined;
        return this.chooseAndRun(ctx, events, false);
      }
      case 'CloseLoop':
      case 'RecoverLocalization': {
        const refId = task.candidate.referenceId;
        const ref = refId !== undefined
          ? this.memory.reliableReferences.find(r => r.id === refId)
          : undefined;
        const boost = task.candidate.action === 'CloseLoop' ? 0.25 : 0.30;

        // Separate independent corroborating evidence from a single raw physical contact (Section 6.1)
        const loc = ctx.localization;
        const corroboratedReanchor = Boolean(
          loc?.active &&
          loc.lastReanchorAtMs !== null &&
          ctx.nowMs - loc.lastReanchorAtMs <= PHASE10_PARAMS.evidenceReanchorFreshMs &&
          (loc.inlierFraction ?? 0) >= 0.55,
        );
        const normalConsistent =
          ref?.normalRad === undefined ||
          Math.abs(wrapRad(ctx.impactDirRad - ref.normalRad)) <= PHASE10_PARAMS.wallNormalTolRad * 1.5;
        const independentPhysical = Boolean(
          ref &&
          normalConsistent &&
          this.memory.distanceSinceReferenceM >= 0.35 &&
          ctx.nowMs - ref.lastVerifiedAtMs >= 1_500 &&
          (ref.kind === 'corner' || corroboratedReanchor),
        );

        const source = corroboratedReanchor || independentPhysical ? 'evidence' : 'contact';
        const verified = this.memory.markReferenceVerified(refId, ctx.nowMs, boost, source);
        if (verified && ref) {
          this.calibration = updateConfidenceCalibration(this.calibration, {
            verifiedCorner: ref.kind === 'corner',
            verifiedWallNormalRad: ref.kind === 'wall' ? (ref.normalRad ?? ctx.impactDirRad) : undefined,
            verificationQuality: source === 'evidence' ? 0.85 : 0.45,
            rawConfidenceIndex: this.memory.localizationConfidence,
          });
          this.recovery.markTaskCompleted(ctx.nowMs);
          if (source === 'evidence') {
            this.emitCue(
              events,
              task.candidate.action === 'CloseLoop' ? 'loopClosed' : 'localizationRecovered',
              ctx.nowMs,
            );
          }
        }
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
        task.returnHome = new ReturnHome({ preciseDock: true });
        this.nextTargetPoint = [0, 0];
      } else if (task.homePlan.epoch !== this.memory.frameEpoch) {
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
        task.returnHome = new ReturnHome({ preciseDock: true });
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
        task.returnHome = new ReturnHome({ preciseDock: true });
        this.nextTargetPoint = [0, 0];
      }
    }

    // Phase B: guarded ReturnHome (respects ctx.persistentReturnHome if Better Localization is on)
    task.returnHome ??= new ReturnHome({ preciseDock: true });
    const res = task.returnHome.step(ctx);
    const outEvents: BrainEvent[] = [...events];

    if (res.status === 'running') {
      outEvents.push(...(res.events ?? []));
      return this.wrap(res, outEvents);
    }

    if (res.status === 'succeeded') {
      // Honest arrival classification via classifyArrivalHonesty (Section 6.6):
      // NEVER promotes 'none' to 'estimated' or 'evidence' automatically!
      const arrivalConf = this.evaluateArrivalConfidence(ctx, task.returnHome);
      this.arrivalConfidenceValue = arrivalConf;
      this.finished = true;
      this.recovery.finalizeMission(ctx.nowMs);
      for (const ev of res.events ?? []) {
        if (ev.kind === 'ReanchorRequested') {
          outEvents.push({ ...ev, arrivalConfidence: arrivalConf });
        } else {
          outEvents.push(ev);
        }
      }
      if (arrivalConf === 'evidence') {
        this.emitCue(outEvents, 'arrivedHomeEvidence', ctx.nowMs);
      } else if (arrivalConf === 'estimated') {
        this.emitCue(outEvents, 'arrivedHomeEstimated', ctx.nowMs);
      }
      return this.wrap({ command: { kind: 'stop' }, status: 'succeeded' }, outEvents);
    }

    // ReturnHome failed: never claim arrival
    this.arrivalConfidenceValue = 'none';
    this.recovery.finalizeMission(ctx.nowMs);
    outEvents.push(...(res.events ?? []));
    return this.wrap({ command: { kind: 'stop' }, status: 'failed' }, outEvents);
  }

  /**
   * Classifies arrival honesty strictly via `classifyArrivalHonesty` (Section 6.6).
   * Never promotes `none` to `estimated` or `evidence` automatically.
   */
  private evaluateArrivalConfidence(ctx: BehaviorContext, returnHome: ReturnHome): ArrivalConfidence {
    const loc = ctx.localization;
    const recentWallReanchor = Boolean(
      loc?.active &&
      loc.lastReanchorAtMs !== null &&
      ctx.nowMs - loc.lastReanchorAtMs <= PHASE10_PARAMS.evidenceReanchorFreshMs &&
      (loc.inlierFraction ?? 0) >= 0.55 &&
      this.memory.contactConsistency >= 0.7,
    );

    const strongSlam = Boolean(
      ctx.spread !== undefined &&
      !ctx.lost &&
      ctx.confidence >= PHASE10_PARAMS.evidenceConfidenceThreshold &&
      ctx.spread <= 0.12,
    );

    const odometryValid =
      !ctx.lost &&
      Number.isFinite(ctx.pose.x) &&
      Number.isFinite(ctx.pose.y) &&
      this.memory.localizationConfidence >= 0.20;

    const honesty = classifyArrivalHonesty({
      behaviorSucceeded: true,
      estimatedDistanceM: distance(ctx.pose, HOME),
      homeZoneRadiusM: PHASE10_PARAMS.homeZoneRadiusM,
      dockedByWalls: returnHome.dockedByWalls,
      independentPhysicalEvidence: recentWallReanchor,
      strongSlamEvidence: strongSlam,
      lost: ctx.lost,
      odometryValid,
      priorConfidence: this.arrivalConfidenceValue,
    });
    return honesty.arrivalConfidence;
  }

  private emitCue(events: BrainEvent[], cue: Phase10CueKind, t: number): void {
    events.push({ kind: 'Phase10Cue', cue, t });
  }

  private wrap(result: BehaviorResult, events: BrainEvent[]): BehaviorResult {
    const cmd = result.command;
    this.lastCommandKind = cmd.kind;
    this.lastCommandSpeedMps = cmd.kind === 'roll' ? (cmd.speed / 255) * 0.6 : 0;
    return {
      ...result,
      events,
      plannedRoute: this.plannedRoute,
      frontiers: this.frontierPoints,
      wallFollowSide: this.wallFollowSide,
    };
  }
}
