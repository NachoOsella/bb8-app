import { wrapRad } from '../../shared/angles';
import type { Pose } from '../map/params';
import { distance } from '../behaviors/motion';
import { clamp01, PHASE10_PARAMS } from './types';

/** Classified motion/autonomy issue detected prior to recovery action (Phase 11F §8.1). */
export type MotionIssueKind =
  | 'none'
  | 'slip'
  | 'oscillation'
  | 'orbiting'
  | 'boxedIn'
  | 'uncertainLocalization'
  | 'transientObstacle'
  | 'staleTelemetry';

/** Escalating recovery level: 0 = nominal / deferred, 1..4 = escalating recovery ladder (§8.2). */
export type RecoveryLevel = 0 | 1 | 2 | 3 | 4;

/** High-level recovery directive action (never issues raw motor commands). */
export type RecoveryAction =
  | 'continue'
  | 'replanLocal'
  | 'retreatAndShiftApproach'
  | 'cooldownAndSwitch'
  | 'seekReference'
  | 'returnHome'
  | 'haltSafe';

/** Directive returned by RecoveryLadder on each telemetry tick. */
export type RecoveryDirective = Readonly<{
  /** Levels 2 and 3 only. Apply the approach change once per escalation. */
  enteredNewLevel?: boolean;
  level: RecoveryLevel;
  issue: MotionIssueKind;
  action: RecoveryAction;
  preserveReturnOrder: boolean;
  cooldownKey?: string;
  reason: string;
}>;

/** Contact evidence fed into RecoveryLadder's issue classifier. */
export type RecoveryContactSample = Readonly<{
  x: number;
  y: number;
  /** Impact direction in world coordinates (radians). */
  impactDirRad: number;
  /** Monotonic contact timestamp (ms). */
  tMs: number;
  /** True when the contact contradicted previously confirmed free space. */
  inPreviouslyFreeSpace?: boolean;
  /** True when an obstruction appeared on a previously verified free travel leg. */
  onVerifiedFreeLeg?: boolean;
  /** True when consistent with a known mapped obstacle. */
  consistent?: boolean;
}>;

/** Target selection entry used for oscillation detection and approach-side keying. */
export type RecoveryTargetSample = Readonly<{
  targetKey: string;
  approachSide?: string;
  x?: number;
  y?: number;
  /** Monotonic timestamp when this target was selected or active (ms). */
  tMs: number;
}>;

/** Per-tick pure telemetry snapshot consumed by RecoveryLadder. */
export type MotionTelemetrySample = Readonly<{
  /** Monotonic timestamp in milliseconds. */
  time: number;
  /** Current estimated robot pose in world coordinates. */
  pose: Readonly<Pose>;
  /** Commanded forward translational speed in m/s (<= 0 when stopped, braking, or rotating). */
  commandedSpeedMps: number;
  /** True during intentional in-place rotation or heading alignment. */
  isIntentionalTurn: boolean;
  /** True during user pause, legitimate wait, or expressive pause. */
  isPaused: boolean;
  /** True during deliberate stopped inspection. */
  isInspecting: boolean;
  /** True when a manual or active return-home order is in effect. */
  isManualReturn: boolean;
  /** Recent physical or soft contacts observed near the robot. */
  recentContacts: readonly RecoveryContactSample[];
  /** Recent navigation targets for A->B->A oscillation detection and approach tracking. */
  recentTargets: readonly RecoveryTargetSample[];
  /** Current localization confidence in [0, 1]. */
  localizationConfidence: number;
  /** Age of the latest sensor/telemetry sample in milliseconds. */
  telemetryAgeMs: number;
  /** Remaining exploration budget reserve in seconds (<= 0 when exhausted). */
  remainingBudgetReserveS: number;
  /** Optional explicit braking indicator (never classified as slip). */
  isBraking?: boolean;
  /** Optional return-mode active flag (companion to isManualReturn; preserves return order). */
  isReturnMode?: boolean;
  /** Optional active target identifier (defaults to latest entry in recentTargets). */
  currentTargetKey?: string;
  /** Optional active approach side (e.g. 'left' | 'right'; defaults to latest entry in recentTargets). */
  approachSide?: string;
  /** Optional cumulative explored free area in m^2 (used for orbiting detection). */
  exploredAreaM2?: number;
  /** Optional precomputed revisit density / loop rate in [0, 1]. */
  revisitDensity?: number;
  /** Optional flag indicating a meaningful task just completed (for outcome verification). */
  taskCompleted?: boolean;
  /** Optional flag indicating whether a defensible route still exists (default true). */
  hasDefensibleRoute?: boolean;
  /** Optional flag indicating pose reliability (default true; false accelerates slip detection). */
  poseReliable?: boolean;
}>;

/** Bounded failure/cooldown record keyed by (targetKey, approachSide). */
export type ApproachFailureRecord = Readonly<{
  cooldownKey: string;
  targetKey: string;
  approachSide: string;
  count: number;
  lastFailedAtMs: number;
  cooldownUntilMs: number;
}>;

/** Outcome verification status for a recovery episode (§8.2: >= 30 cm or task in 15 s, then 10 s without relapse). */
export type RecoveryOutcomeStatus =
  | 'pending'
  | 'observing'
  | 'succeeded'
  | 'relapsed'
  | 'failed'
  | 'truncated';

/** Verified outcome record for a recovery episode. */
export type RecoveryOutcomeRecord = Readonly<{
  id: number;
  issue: MotionIssueKind;
  maxLevel: RecoveryLevel;
  startedAtMs: number;
  milestoneAtMs?: number;
  finishedAtMs?: number;
  status: RecoveryOutcomeStatus;
  progressM: number;
  targetKey: string;
  approachSide: string;
}>;

/** Read-only summary statistics including both historical and command-conditioned stall series. */
export type RecoveryStats = Readonly<{
  totalEpisodes: number;
  succeeded: number;
  relapsed: number;
  failed: number;
  truncated: number;
  activeStatus: RecoveryOutcomeStatus | 'idle';
  currentLevel: RecoveryLevel;
  currentIssue: MotionIssueKind;
  historicalStallMs: number;
  commandConditionedStallMs: number;
  activeCooldownCount: number;
}>;

export const RECOVERY_LADDER_PARAMS = {
  /** Telemetry age above which we defer to the safety watchdog without blind maneuvers (ms). */
  staleTelemetryMs: 1_500,

  /** Minimum commanded forward speed (m/s) required before lack of translation counts as slip. */
  minCommandSpeedMps: 0.08,
  /** Command-conditioned (and historical) stall window duration (ms, §8.1: 5 s). */
  slipWindowMs: 5_000,
  /** Faster slip window (ms) when pose is flagged unreliable during commanded forward motion. */
  slipUnreliableWindowMs: 2_500,
  /** Minimum net translation (m) to clear the slip/stall window (§8.1: 12 cm). */
  slipMinTranslationM: 0.12,

  /** Oscillation detection window (ms) for A->B->A target switching. */
  oscillationWindowMs: 20_000,
  /** Maximum age of the latest target switch in an oscillation pattern (ms). */
  oscillationRecencyMs: 10_000,
  /** Maximum net displacement (m) over the A->B->A span to classify as oscillation without progress. */
  oscillationMaxNetProgressM: 0.25,

  /** Orbiting detection window (ms) and geometric criteria (§8.1). */
  orbitingWindowMs: 15_000,
  orbitingPoseSpacingM: 0.12,
  orbitingRevisitRadiusM: 0.30,
  orbitingVisitCellSizeM: PHASE10_PARAMS.visitCellSizeM,
  orbitingMinMovingSamples: 8,
  orbitingMinPathLengthM: 0.90,
  orbitingMinTurnRad: 1.75 * Math.PI,
  orbitingMinRevisitDensity: 0.55,
  orbitingMaxAreaGainM2: 0.12,

  /** Boxed-in detection window (ms), proximity radius (m), and angular diversity criteria. */
  boxedInWindowMs: 12_000,
  boxedInRadiusM: 0.55,
  boxedInSectorSeparationRad: (55 * Math.PI) / 180,
  boxedInMinDistinctDirections: 3,

  /** Localization confidence & unexpected contact criteria. */
  lowLocalizationConfidence: PHASE10_PARAMS.lowConfidenceThreshold,
  moderateLocalizationConfidence: PHASE10_PARAMS.recoveredConfidenceThreshold,
  uncertainContactWindowMs: 12_000,
  uncertainMultiContactCount: 2,

  /** Transient obstacle contact window (ms). */
  transientObstacleWindowMs: 6_000,

  /** Escalation timing and limits (§8.2). */
  levelEscalationIntervalMs: 3_000,
  levelProgressResetM: 0.15,
  approachCooldownMs: 30_000,
  maxCooldownMultiplier: 3,
  budgetExhaustedThresholdS: 0,
  maxTotalRecoveries: 6,

  /** Recovery outcome verification criteria (§8.2: >= 30 cm or task in 15 s, then 10 s no relapse). */
  recoveryProgressM: 0.30,
  recoveryMilestoneWindowMs: 15_000,
  relapseObservationWindowMs: 10_000,

  /** Strict memory bounds. */
  maxPoseWindow: 160,
  maxTargetHistory: 32,
  maxApproachFailures: 64,
  maxOutcomeHistory: 64,
} as const;

export type RecoveryLadderParams = Readonly<{
  [K in keyof typeof RECOVERY_LADDER_PARAMS]: number;
}>;

const DEFAULT_TARGET_KEY = 'none';
const DEFAULT_APPROACH_SIDE = 'default';

/** Deterministic composite key separating failures by both target and approach side. */
export function makeApproachCooldownKey(
  targetKey: string,
  approachSide: string = DEFAULT_APPROACH_SIDE,
): string {
  const cleanTarget = targetKey.length > 0 ? targetKey : DEFAULT_TARGET_KEY;
  const cleanSide = approachSide.length > 0 ? approachSide : DEFAULT_APPROACH_SIDE;
  return `${cleanTarget}::${cleanSide}`;
}

type PoseHistoryEntry = Readonly<{
  x: number;
  y: number;
  theta: number;
  tMs: number;
  isIntentionalTurn: boolean;
  exploredAreaM2?: number;
}>;

type TargetHistoryEntry = Readonly<{
  targetKey: string;
  approachSide: string;
  tMs: number;
}>;

type MutableApproachFailure = {
  cooldownKey: string;
  targetKey: string;
  approachSide: string;
  count: number;
  lastFailedAtMs: number;
  cooldownUntilMs: number;
};

type MutableRecoveryEpisode = {
  id: number;
  issue: MotionIssueKind;
  level: RecoveryLevel;
  maxLevel: RecoveryLevel;
  startedAtMs: number;
  levelStartedAtMs: number;
  milestoneAtMs?: number;
  finishedAtMs?: number;
  status: RecoveryOutcomeStatus;
  startPose: { x: number; y: number };
  levelStartPose: { x: number; y: number };
  progressM: number;
  targetKey: string;
  approachSide: string;
};

/**
 * Pure, deterministic Phase 11F RecoveryLadder (§8.1–8.2):
 * - Command-conditioned issue classifier that never misclassifies legitimate pauses,
 *   inspections, braking, or intentional in-place turns as stalls/slips.
 * - 4-level escalating recovery ladder with (targetKey, approachSide)-scoped failure memory
 *   and local cooldowns (so failing one side of a doorway never blacklists the opposite side).
 * - Strictly preserves active return-home orders across every recovery level.
 * - Tracks outcome verification (>= 30 cm progress or completed task within 15 s, followed by
 *   10 s relapse observation) and exposes both historical and command-conditioned stall series.
 */
export class RecoveryLadder {
  readonly params: RecoveryLadderParams;

  private readonly poseWindow: PoseHistoryEntry[] = [];
  private readonly targetHistory: TargetHistoryEntry[] = [];
  private readonly approachFailures = new Map<string, MutableApproachFailure>();
  private readonly outcomeHistory: RecoveryOutcomeRecord[] = [];

  private lastTimeMs?: number;
  private historicalAnchor?: { x: number; y: number; tMs: number };
  private slipAnchor?: { x: number; y: number; tMs: number };
  private historicalStallTotalMs = 0;
  private commandConditionedStallTotalMs = 0;

  private activeEpisode?: MutableRecoveryEpisode;
  private nextEpisodeId = 1;
  private totalRecoveryCount = 0;
  private currentLevelValue: RecoveryLevel = 0;
  private currentIssueValue: MotionIssueKind = 'none';

  constructor(overrides: Partial<RecoveryLadderParams> = {}) {
    this.params = { ...RECOVERY_LADDER_PARAMS, ...overrides };
  }

  /** Resets all history, failure memory, cooldowns, active episodes, and stall counters. */
  reset(): void {
    this.poseWindow.length = 0;
    this.targetHistory.length = 0;
    this.approachFailures.clear();
    this.outcomeHistory.length = 0;
    this.lastTimeMs = undefined;
    this.historicalAnchor = undefined;
    this.slipAnchor = undefined;
    this.historicalStallTotalMs = 0;
    this.commandConditionedStallTotalMs = 0;
    this.activeEpisode = undefined;
    this.nextEpisodeId = 1;
    this.totalRecoveryCount = 0;
    this.currentLevelValue = 0;
    this.currentIssueValue = 'none';
  }

  /** Evaluates one telemetry sample, updates bounded trackers, and returns a recovery directive. */
  step(sample: MotionTelemetrySample): RecoveryDirective {
    const nowMs = Number.isFinite(sample.time) ? sample.time : (this.lastTimeMs ?? 0);
    const dtMs = this.lastTimeMs !== undefined ? Math.max(0, nowMs - this.lastTimeMs) : 0;
    this.lastTimeMs = nowMs;

    const returnActive = sample.isManualReturn || sample.isReturnMode === true;

    // 1. Stale telemetry ALWAYS takes top priority: defer to safety watchdog without blind maneuvers.
    if (!Number.isFinite(sample.telemetryAgeMs) || sample.telemetryAgeMs >= this.params.staleTelemetryMs) {
      this.slipAnchor = undefined;
      this.currentLevelValue = 0;
      this.currentIssueValue = 'staleTelemetry';
      return {
        level: 0,
        issue: 'staleTelemetry',
        action: 'haltSafe',
        preserveReturnOrder: returnActive,
        reason: 'Telemetry sample is stale; deferring to safety watchdog without blind maneuvers',
      };
    }

    const pose = sanitizePose(sample.pose);
    const { targetKey, approachSide } = resolveTargetAndSide(sample);

    // 2. Update bounded history windows and both historical & command-conditioned stall trackers.
    this.recordPose(pose, nowMs, sample.isIntentionalTurn, sample.exploredAreaM2);
    this.ingestTargets(sample, nowMs, targetKey, approachSide);
    this.updateHistoricalStall(pose, nowMs, dtMs);
    const slipDetected = this.updateCommandConditionedSlip(sample, pose, nowMs, dtMs);

    // 3. Classify issue before deciding action (§8.1).
    const issue = this.classifyIssue(sample, pose, nowMs, slipDetected);

    // 4. Advance recovery outcome verification (§8.2) for any active episode.
    this.advanceOutcomeVerification(sample, pose, nowMs, issue);

    // 5. No active issue -> nominal continuation (preserving return order if active).
    if (issue === 'none') {
      this.currentLevelValue = 0;
      this.currentIssueValue = 'none';
      return {
        level: 0,
        issue: 'none',
        action: 'continue',
        preserveReturnOrder: returnActive,
        reason: sample.isPaused
          ? 'Paused; legitimate wait, no recovery needed'
          : sample.isInspecting
            ? 'Stopped inspection; legitimate hold, no recovery needed'
            : sample.isIntentionalTurn
              ? 'Intentional turn in place; no recovery needed'
              : 'Nominal motion',
      };
    }

    // 6. Escalate or start recovery episode along the 4-level ladder (§8.2).
    const directive = this.advanceLadder(sample, pose, nowMs, issue, targetKey, approachSide, returnActive);
    this.currentLevelValue = directive.level;
    this.currentIssueValue = directive.issue;
    return directive;
  }

  /**
   * Explicitly records a failure for `(targetKey, approachSide)`.
   * Never affects the opposite approach side of the same target.
   */
  recordApproachFailure(
    targetKey: string,
    approachSide: string,
    nowMs: number,
    applyCooldown = false,
  ): ApproachFailureRecord {
    const cleanTarget = targetKey.length > 0 ? targetKey : DEFAULT_TARGET_KEY;
    const cleanSide = approachSide.length > 0 ? approachSide : DEFAULT_APPROACH_SIDE;
    const cooldownKey = makeApproachCooldownKey(cleanTarget, cleanSide);
    const existing = this.approachFailures.get(cooldownKey);

    if (existing) {
      existing.count++;
      existing.lastFailedAtMs = nowMs;
      if (applyCooldown) {
        const mult = Math.min(this.params.maxCooldownMultiplier, existing.count);
        existing.cooldownUntilMs = Math.max(
          existing.cooldownUntilMs,
          nowMs + this.params.approachCooldownMs * mult,
        );
      }
      return { ...existing };
    }

    if (this.approachFailures.size >= this.params.maxApproachFailures) {
      let oldestKey: string | undefined;
      let oldestMs = Infinity;
      for (const [k, v] of this.approachFailures) {
        if (v.lastFailedAtMs < oldestMs) {
          oldestMs = v.lastFailedAtMs;
          oldestKey = k;
        }
      }
      if (oldestKey !== undefined) {
        this.approachFailures.delete(oldestKey);
      }
    }

    const created: MutableApproachFailure = {
      cooldownKey,
      targetKey: cleanTarget,
      approachSide: cleanSide,
      count: 1,
      lastFailedAtMs: nowMs,
      cooldownUntilMs: applyCooldown ? nowMs + this.params.approachCooldownMs : 0,
    };
    this.approachFailures.set(cooldownKey, created);
    return { ...created };
  }

  /** Returns true iff `(targetKey, approachSide)` currently has an active cooldown at `nowMs`. */
  isApproachOnCooldown(targetKey: string, approachSide: string, nowMs: number): boolean {
    const key = makeApproachCooldownKey(targetKey, approachSide);
    const rec = this.approachFailures.get(key);
    return rec !== undefined && rec.cooldownUntilMs > nowMs;
  }

  /** Returns prior recorded failure count for `(targetKey, approachSide)`. */
  getApproachFailureCount(targetKey: string, approachSide: string): number {
    const key = makeApproachCooldownKey(targetKey, approachSide);
    return this.approachFailures.get(key)?.count ?? 0;
  }

  /** Returns all currently active `(targetKey, approachSide)` cooldown records at `nowMs`. */
  getActiveCooldowns(nowMs: number): readonly ApproachFailureRecord[] {
    const active: ApproachFailureRecord[] = [];
    for (const rec of this.approachFailures.values()) {
      if (rec.cooldownUntilMs > nowMs) {
        active.push({ ...rec });
      }
    }
    return active;
  }

  /** Returns all bounded `(targetKey, approachSide)` failure records. */
  getFailedApproaches(): readonly ApproachFailureRecord[] {
    return Array.from(this.approachFailures.values(), r => ({ ...r }));
  }

  /** Notifies the outcome verifier that a task completed cleanly at `nowMs`. */
  markTaskCompleted(nowMs: number): void {
    const ep = this.activeEpisode;
    if (!ep || ep.status !== 'pending') return;
    if (nowMs - ep.startedAtMs <= this.params.recoveryMilestoneWindowMs) {
      ep.status = 'observing';
      ep.milestoneAtMs = nowMs;
      ep.level = 0;
      this.currentLevelValue = 0;
      this.currentIssueValue = 'none';
      this.syncOutcomeRecord(ep);
    }
  }

  /**
   * Marks any in-flight recovery episode as `truncated` when a mission ends before
   * the full milestone + 10 s relapse observation window could be observed (§8.2).
   */
  finalizeMission(nowMs: number): void {
    const ep = this.activeEpisode;
    if (!ep) return;
    if (ep.status === 'pending' || ep.status === 'observing') {
      ep.status = 'truncated';
      ep.finishedAtMs = nowMs;
      this.syncOutcomeRecord(ep);
      this.activeEpisode = undefined;
    }
  }

  // --- Read-only accessors ---

  get currentLevel(): RecoveryLevel {
    return this.currentLevelValue;
  }

  get currentIssue(): MotionIssueKind {
    return this.currentIssueValue;
  }

  get outcomes(): readonly RecoveryOutcomeRecord[] {
    return this.outcomeHistory;
  }

  get activeOutcome(): RecoveryOutcomeRecord | undefined {
    return this.activeEpisode ? toOutcomeRecord(this.activeEpisode) : undefined;
  }

  get stats(): RecoveryStats {
    let succeeded = 0;
    let relapsed = 0;
    let failed = 0;
    let truncated = 0;
    for (const o of this.outcomeHistory) {
      if (o.status === 'succeeded') succeeded++;
      else if (o.status === 'relapsed') relapsed++;
      else if (o.status === 'failed') failed++;
      else if (o.status === 'truncated') truncated++;
    }
    const nowMs = this.lastTimeMs ?? 0;
    let activeCooldownCount = 0;
    for (const rec of this.approachFailures.values()) {
      if (rec.cooldownUntilMs > nowMs) activeCooldownCount++;
    }
    return {
      totalEpisodes: this.totalRecoveryCount,
      succeeded,
      relapsed,
      failed,
      truncated,
      activeStatus: this.activeEpisode ? this.activeEpisode.status : 'idle',
      currentLevel: this.currentLevelValue,
      currentIssue: this.currentIssueValue,
      historicalStallMs: this.historicalStallTotalMs,
      commandConditionedStallMs: this.commandConditionedStallTotalMs,
      activeCooldownCount,
    };
  }

  // --- Internal classification & ladder logic ---

  private recordPose(
    pose: Readonly<Pose>,
    nowMs: number,
    isIntentionalTurn: boolean,
    exploredAreaM2?: number,
  ): void {
    this.poseWindow.push({
      x: pose.x,
      y: pose.y,
      theta: pose.theta,
      tMs: nowMs,
      isIntentionalTurn,
      exploredAreaM2: exploredAreaM2 !== undefined && Number.isFinite(exploredAreaM2)
        ? exploredAreaM2
        : undefined,
    });
    const retentionMs = Math.max(this.params.orbitingWindowMs, this.params.oscillationWindowMs);
    const cutoff = nowMs - retentionMs;
    while (
      this.poseWindow.length > 2 &&
      (this.poseWindow.length > this.params.maxPoseWindow || this.poseWindow[0]!.tMs < cutoff)
    ) {
      this.poseWindow.shift();
    }
  }

  private ingestTargets(
    sample: MotionTelemetrySample,
    nowMs: number,
    resolvedTargetKey: string,
    resolvedSide: string,
  ): void {
    const cutoff = nowMs - this.params.oscillationWindowMs;

    // Prune stale entries first.
    while (this.targetHistory.length > 0 && this.targetHistory[0]!.tMs < cutoff) {
      this.targetHistory.shift();
    }

    if (sample.recentTargets.length > 0) {
      const incoming = sample.recentTargets
        .filter(t => Number.isFinite(t.tMs) && t.tMs >= cutoff && t.targetKey.length > 0)
        .map(t => ({
          targetKey: t.targetKey,
          approachSide: t.approachSide && t.approachSide.length > 0 ? t.approachSide : DEFAULT_APPROACH_SIDE,
          tMs: t.tMs,
        }))
        .sort((a, b) => a.tMs - b.tMs);

      for (const entry of incoming) {
        const duplicate = this.targetHistory.some(
          h =>
            h.tMs === entry.tMs &&
            h.targetKey === entry.targetKey &&
            h.approachSide === entry.approachSide,
        );
        if (!duplicate) {
          this.targetHistory.push(entry);
        }
      }
      this.targetHistory.sort((a, b) => a.tMs - b.tMs);
    }

    if (
      sample.currentTargetKey &&
      sample.currentTargetKey.length > 0 &&
      (this.targetHistory.length === 0 ||
        this.targetHistory[this.targetHistory.length - 1]!.targetKey !== resolvedTargetKey)
    ) {
      this.targetHistory.push({
        targetKey: resolvedTargetKey,
        approachSide: resolvedSide,
        tMs: nowMs,
      });
    }

    while (this.targetHistory.length > this.params.maxTargetHistory) {
      this.targetHistory.shift();
    }
  }

  private updateHistoricalStall(pose: Readonly<Pose>, nowMs: number, dtMs: number): void {
    if (!this.historicalAnchor) {
      this.historicalAnchor = { x: pose.x, y: pose.y, tMs: nowMs };
      return;
    }
    if (distance(this.historicalAnchor, pose) >= this.params.slipMinTranslationM) {
      this.historicalAnchor = { x: pose.x, y: pose.y, tMs: nowMs };
      return;
    }
    if (nowMs - this.historicalAnchor.tMs >= this.params.slipWindowMs) {
      this.historicalStallTotalMs += dtMs;
    }
  }

  private updateCommandConditionedSlip(
    sample: MotionTelemetrySample,
    pose: Readonly<Pose>,
    nowMs: number,
    dtMs: number,
  ): boolean {
    const commandedForward =
      !sample.isPaused &&
      !sample.isInspecting &&
      !sample.isIntentionalTurn &&
      !sample.isBraking &&
      Number.isFinite(sample.commandedSpeedMps) &&
      sample.commandedSpeedMps >= this.params.minCommandSpeedMps;

    if (!commandedForward) {
      this.slipAnchor = undefined;
      return false;
    }

    if (!this.slipAnchor) {
      this.slipAnchor = { x: pose.x, y: pose.y, tMs: nowMs };
      return false;
    }

    if (distance(this.slipAnchor, pose) >= this.params.slipMinTranslationM) {
      this.slipAnchor = { x: pose.x, y: pose.y, tMs: nowMs };
      return false;
    }

    const windowMs =
      sample.poseReliable === false
        ? this.params.slipUnreliableWindowMs
        : this.params.slipWindowMs;
    if (nowMs - this.slipAnchor.tMs >= windowMs) {
      this.commandConditionedStallTotalMs += dtMs;
      return true;
    }
    return false;
  }

  private classifyIssue(
    sample: MotionTelemetrySample,
    pose: Readonly<Pose>,
    nowMs: number,
    slipDetected: boolean,
  ): Exclude<MotionIssueKind, 'staleTelemetry'> {
    // Legitimate pause or stopped inspection never triggers recovery escalation (§8.1).
    if (sample.isPaused || sample.isInspecting) {
      return 'none';
    }

    const conf = clamp01(sample.localizationConfidence);

    if (this.isUncertainLocalization(sample.recentContacts, conf, nowMs)) {
      return 'uncertainLocalization';
    }
    if (this.isBoxedIn(sample.recentContacts, pose, nowMs)) {
      return 'boxedIn';
    }
    if (this.isOscillating(pose, nowMs)) {
      return 'oscillation';
    }
    if (!sample.isIntentionalTurn && this.isOrbiting(sample, nowMs)) {
      return 'orbiting';
    }
    if (this.isTransientObstacle(sample.recentContacts, conf, nowMs)) {
      return 'transientObstacle';
    }
    if (!sample.isIntentionalTurn && !sample.isBraking && slipDetected) {
      return 'slip';
    }
    return 'none';
  }

  private isUncertainLocalization(
    contacts: readonly RecoveryContactSample[],
    confidence: number,
    nowMs: number,
  ): boolean {
    const cutoff = nowMs - this.params.uncertainContactWindowMs;
    let unexpectedCount = 0;
    for (const c of contacts) {
      if (!Number.isFinite(c.tMs) || c.tMs < cutoff) continue;
      if (c.inPreviouslyFreeSpace === true || c.consistent === false) {
        unexpectedCount++;
      }
    }
    if (unexpectedCount >= 1 && confidence < this.params.lowLocalizationConfidence) {
      return true;
    }
    if (
      unexpectedCount >= this.params.uncertainMultiContactCount &&
      confidence < this.params.moderateLocalizationConfidence
    ) {
      return true;
    }
    return false;
  }

  private isBoxedIn(
    contacts: readonly RecoveryContactSample[],
    pose: Readonly<Pose>,
    nowMs: number,
  ): boolean {
    const cutoff = nowMs - this.params.boxedInWindowMs;
    const clusters: number[] = [];
    for (const c of contacts) {
      if (!Number.isFinite(c.tMs) || c.tMs < cutoff) continue;
      if (!Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(c.impactDirRad)) continue;
      if (distance(c, pose) > this.params.boxedInRadiusM) continue;
      const dir = wrapRad(c.impactDirRad);
      const matchesExisting = clusters.some(
        clusterDir => Math.abs(wrapRad(dir - clusterDir)) < this.params.boxedInSectorSeparationRad,
      );
      if (!matchesExisting) {
        clusters.push(dir);
        if (clusters.length >= this.params.boxedInMinDistinctDirections) {
          return true;
        }
      }
    }
    return false;
  }

  private isOscillating(pose: Readonly<Pose>, nowMs: number): boolean {
    if (this.targetHistory.length < 3) return false;

    const runs: { key: string; firstMs: number; lastMs: number }[] = [];
    for (const entry of this.targetHistory) {
      const prev = runs[runs.length - 1];
      if (prev && prev.key === entry.targetKey) {
        prev.lastMs = entry.tMs;
      } else {
        runs.push({ key: entry.targetKey, firstMs: entry.tMs, lastMs: entry.tMs });
      }
    }
    if (runs.length < 3) return false;

    const r0 = runs[runs.length - 3]!;
    const r1 = runs[runs.length - 2]!;
    const r2 = runs[runs.length - 1]!;
    if (r0.key !== r2.key || r0.key === r1.key) return false;
    if (r2.lastMs - r0.firstMs > this.params.oscillationWindowMs) return false;
    if (nowMs - r2.lastMs > this.params.oscillationRecencyMs) return false;

    // Check net displacement over the A->B->A span.
    const startPose = this.poseAtOrAfter(r0.firstMs) ?? pose;
    return distance(startPose, pose) < this.params.oscillationMaxNetProgressM;
  }

  private isOrbiting(sample: MotionTelemetrySample, nowMs: number): boolean {
    const cutoff = nowMs - this.params.orbitingWindowMs;
    const windowPoses = this.poseWindow.filter(p => p.tMs >= cutoff);
    if (windowPoses.length < 3) return false;

    let pathLength = 0;
    let accumulatedTurnRad = 0;
    for (let i = 1; i < windowPoses.length; i++) {
      const prev = windowPoses[i - 1]!;
      const cur = windowPoses[i]!;
      pathLength += distance(prev, cur);
      if (!cur.isIntentionalTurn && !prev.isIntentionalTurn) {
        accumulatedTurnRad += Math.abs(wrapRad(cur.theta - prev.theta));
      }
    }

    if (pathLength < this.params.orbitingMinPathLengthM) return false;
    if (accumulatedTurnRad < this.params.orbitingMinTurnRad) return false;

    // Subsample moving waypoints to estimate revisit density when not explicitly provided.
    const waypoints: PoseHistoryEntry[] = [windowPoses[0]!];
    for (let i = 1; i < windowPoses.length; i++) {
      const cur = windowPoses[i]!;
      if (distance(waypoints[waypoints.length - 1]!, cur) >= this.params.orbitingPoseSpacingM) {
        waypoints.push(cur);
      }
    }

    let revisitDensity: number;
    if (sample.revisitDensity !== undefined && Number.isFinite(sample.revisitDensity)) {
      revisitDensity = clamp01(sample.revisitDensity);
    } else {
      if (waypoints.length < this.params.orbitingMinMovingSamples) return false;
      const cellSize = this.params.orbitingVisitCellSizeM;
      const firstSeenCell = new Map<string, number>();
      let revisited = 0;
      for (let i = 0; i < waypoints.length; i++) {
        const w = waypoints[i]!;
        const cellKey = `${Math.floor(w.x / cellSize)},${Math.floor(w.y / cellSize)}`;
        const seenAt = firstSeenCell.get(cellKey);
        let isRevisit = seenAt !== undefined && i - seenAt >= 2;
        if (!isRevisit) {
          for (let j = 0; j <= i - 3; j++) {
            if (distance(waypoints[j]!, w) <= this.params.orbitingRevisitRadiusM) {
              isRevisit = true;
              break;
            }
          }
        }
        if (isRevisit) revisited++;
        if (seenAt === undefined) firstSeenCell.set(cellKey, i);
      }
      revisitDensity = revisited / waypoints.length;
    }

    if (revisitDensity < this.params.orbitingMinRevisitDensity) return false;

    // Verify no meaningful new area was explored over the orbiting window.
    const firstWithArea = windowPoses.find(p => p.exploredAreaM2 !== undefined);
    const lastWithArea = [...windowPoses].reverse().find(p => p.exploredAreaM2 !== undefined);
    if (firstWithArea?.exploredAreaM2 !== undefined && lastWithArea?.exploredAreaM2 !== undefined) {
      const areaGain = lastWithArea.exploredAreaM2 - firstWithArea.exploredAreaM2;
      return areaGain < this.params.orbitingMaxAreaGainM2;
    }

    // Fallback when exploredAreaM2 is not supplied: net displacement is small relative to path length.
    const netDisp = distance(windowPoses[0]!, windowPoses[windowPoses.length - 1]!);
    return netDisp < 0.45 * pathLength;
  }

  private isTransientObstacle(
    contacts: readonly RecoveryContactSample[],
    confidence: number,
    nowMs: number,
  ): boolean {
    if (confidence < this.params.lowLocalizationConfidence) return false;
    const cutoff = nowMs - this.params.transientObstacleWindowMs;
    for (const c of contacts) {
      if (!Number.isFinite(c.tMs) || c.tMs < cutoff) continue;
      if (c.onVerifiedFreeLeg === true) {
        return true;
      }
    }
    return false;
  }

  private advanceOutcomeVerification(
    sample: MotionTelemetrySample,
    pose: Readonly<Pose>,
    nowMs: number,
    detectedIssue: MotionIssueKind,
  ): void {
    const ep = this.activeEpisode;
    if (!ep) return;

    if (ep.status === 'pending') {
      ep.progressM = Math.max(ep.progressM, distance(ep.startPose, pose));
      const elapsedMs = nowMs - ep.startedAtMs;
      const reachedMilestone =
        sample.taskCompleted === true ||
        (ep.progressM >= this.params.recoveryProgressM && detectedIssue === 'none');

      if (reachedMilestone && elapsedMs <= this.params.recoveryMilestoneWindowMs) {
        ep.status = 'observing';
        ep.milestoneAtMs = nowMs;
        ep.level = 0;
        this.syncOutcomeRecord(ep);
        return;
      }

      if (elapsedMs > this.params.recoveryMilestoneWindowMs) {
        ep.status = 'failed';
        ep.finishedAtMs = nowMs;
        this.syncOutcomeRecord(ep);
        this.activeEpisode = undefined;
      }
      return;
    }

    if (ep.status === 'observing') {
      const milestoneAt = ep.milestoneAtMs ?? ep.startedAtMs;
      if (detectedIssue !== 'none') {
        ep.status = 'relapsed';
        ep.finishedAtMs = nowMs;
        this.syncOutcomeRecord(ep);
        this.activeEpisode = undefined;
        return;
      }
      if (nowMs - milestoneAt >= this.params.relapseObservationWindowMs) {
        ep.status = 'succeeded';
        ep.finishedAtMs = nowMs;
        this.syncOutcomeRecord(ep);
        this.activeEpisode = undefined;
      }
    }
  }

  private advanceLadder(
    sample: MotionTelemetrySample,
    pose: Readonly<Pose>,
    nowMs: number,
    issue: Exclude<MotionIssueKind, 'none' | 'staleTelemetry'>,
    targetKey: string,
    approachSide: string,
    returnActive: boolean,
  ): RecoveryDirective {
    let ep = this.activeEpisode;
    let enteredNewLevel = false;

    if (!ep || ep.status !== 'pending') {
      const initialLevel = this.initialLevelFor(issue, targetKey, approachSide, sample, returnActive);
      this.totalRecoveryCount++;
      ep = {
        id: this.nextEpisodeId++,
        issue,
        level: initialLevel,
        maxLevel: initialLevel,
        startedAtMs: nowMs,
        levelStartedAtMs: nowMs,
        status: 'pending',
        startPose: { x: pose.x, y: pose.y },
        levelStartPose: { x: pose.x, y: pose.y },
        progressM: 0,
        targetKey,
        approachSide,
      };
      this.activeEpisode = ep;
      this.pushOutcomeRecord(ep);
      enteredNewLevel = true;
    } else {
      ep.issue = issue;
      ep.targetKey = targetKey;
      ep.approachSide = approachSide;
      const levelElapsedMs = nowMs - ep.levelStartedAtMs;
      const levelProgressM = distance(ep.levelStartPose, pose);
      const minLevelForIssue = this.initialLevelFor(issue, targetKey, approachSide, sample, returnActive);

      if (minLevelForIssue > ep.level) {
        ep.level = minLevelForIssue;
        ep.maxLevel = Math.max(ep.maxLevel, ep.level) as RecoveryLevel;
        ep.levelStartedAtMs = nowMs;
        ep.levelStartPose = { x: pose.x, y: pose.y };
        enteredNewLevel = true;
      } else if (
        levelElapsedMs >= this.params.levelEscalationIntervalMs &&
        levelProgressM < this.params.levelProgressResetM &&
        ep.level < 4
      ) {
        ep.level = (ep.level + 1) as RecoveryLevel;
        ep.maxLevel = Math.max(ep.maxLevel, ep.level) as RecoveryLevel;
        ep.levelStartedAtMs = nowMs;
        ep.levelStartPose = { x: pose.x, y: pose.y };
        enteredNewLevel = true;
      }
      this.syncOutcomeRecord(ep);
    }

    const cooldownKey = makeApproachCooldownKey(targetKey, approachSide);

    if (ep.level === 1) {
      return {
        level: 1,
        issue,
        action: 'replanLocal',
        preserveReturnOrder: returnActive,
        reason: returnActive
          ? `Level 1 (${issue}): local replan along return route; return order preserved`
          : `Level 1 (${issue}): keep goal and trigger local replan / sector adjustment`,
      };
    }

    if (ep.level === 2) {
      if (enteredNewLevel) {
        this.recordApproachFailure(targetKey, approachSide, nowMs, false);
      }
      return {
        enteredNewLevel,
        level: 2,
        issue,
        action: 'retreatAndShiftApproach',
        preserveReturnOrder: returnActive,
        cooldownKey,
        reason: returnActive
          ? `Level 2 (${issue}): bounded retreat along confirmed free path and shift return approach (${cooldownKey})`
          : `Level 2 (${issue}): recorded (${cooldownKey}) failure; bounded retreat and approach-angle shift`,
      };
    }

    if (ep.level === 3) {
      if (enteredNewLevel) {
        this.recordApproachFailure(targetKey, approachSide, nowMs, true);
      }
      return {
        enteredNewLevel,
        level: 3,
        issue,
        action: 'cooldownAndSwitch',
        preserveReturnOrder: returnActive,
        cooldownKey,
        reason: returnActive
          ? `Level 3 (${issue}): applied local cooldown to (${cooldownKey}) and switching to alternate return route; return order preserved`
          : `Level 3 (${issue}): applied local cooldown to (${cooldownKey}) and switching to alternate frontier/passage`,
      };
    }

    // Level 4 decision tree (§8.2)
    const directive = this.buildLevel4Directive(sample, issue, cooldownKey, returnActive);
    if (directive.action === 'haltSafe') {
      ep.status = 'failed';
      ep.finishedAtMs = nowMs;
      this.syncOutcomeRecord(ep);
      this.activeEpisode = undefined;
    }
    return directive;
  }

  private initialLevelFor(
    issue: Exclude<MotionIssueKind, 'none' | 'staleTelemetry'>,
    targetKey: string,
    approachSide: string,
    sample: MotionTelemetrySample,
    returnActive: boolean,
  ): RecoveryLevel {
    if (issue === 'uncertainLocalization') return 4;
    if (
      !returnActive &&
      sample.remainingBudgetReserveS <= this.params.budgetExhaustedThresholdS &&
      this.totalRecoveryCount >= this.params.maxTotalRecoveries
    ) {
      return 4;
    }
    if (issue === 'orbiting') return 3;
    if (issue === 'boxedIn') return 2;

    // Reuse (targetKey, approachSide) failure memory so repeated failures on the same side escalate faster.
    const priorFailures = this.getApproachFailureCount(targetKey, approachSide);
    if (priorFailures >= 2) return 3;
    if (priorFailures === 1) return 2;
    return 1;
  }

  private buildLevel4Directive(
    sample: MotionTelemetrySample,
    issue: Exclude<MotionIssueKind, 'none' | 'staleTelemetry'>,
    cooldownKey: string,
    returnActive: boolean,
  ): RecoveryDirective {
    const recoveriesExhausted = this.totalRecoveryCount >= this.params.maxTotalRecoveries;
    const noDefensibleRoute = sample.hasDefensibleRoute === false;
    const budgetExhausted =
      Number.isFinite(sample.remainingBudgetReserveS) &&
      sample.remainingBudgetReserveS <= this.params.budgetExhaustedThresholdS;
    const lowConfidence =
      issue === 'uncertainLocalization' ||
      clamp01(sample.localizationConfidence) < this.params.lowLocalizationConfidence;

    if (returnActive) {
      if (noDefensibleRoute || recoveriesExhausted) {
        return {
          level: 4,
          issue,
          action: 'haltSafe',
          preserveReturnOrder: true,
          cooldownKey,
          reason: 'Level 4: return recovery exhausted with no defensible route; halting safely while preserving return order',
        };
      }
      return {
        level: 4,
        issue,
        action: 'returnHome',
        preserveReturnOrder: true,
        cooldownKey,
        reason: `Level 4 (${issue}): preserving active return-home order during recovery`,
      };
    }

    if (noDefensibleRoute && recoveriesExhausted) {
      return {
        level: 4,
        issue,
        action: 'haltSafe',
        preserveReturnOrder: false,
        cooldownKey,
        reason: 'Level 4: maximum recoveries exhausted and no defensible route available; halting safely',
      };
    }

    if (budgetExhausted) {
      if (noDefensibleRoute) {
        return {
          level: 4,
          issue,
          action: 'haltSafe',
          preserveReturnOrder: true,
          cooldownKey,
          reason: 'Level 4: budget exhausted with no defensible return route; halting safely',
        };
      }
      return {
        level: 4,
        issue,
        action: 'returnHome',
        preserveReturnOrder: true,
        cooldownKey,
        reason: `Level 4 (${issue}): budget reserve exhausted; transitioning to returnHome`,
      };
    }

    if (lowConfidence) {
      if (noDefensibleRoute || recoveriesExhausted) {
        return {
          level: 4,
          issue,
          action: 'haltSafe',
          preserveReturnOrder: false,
          cooldownKey,
          reason: 'Level 4: localization confidence dropped and recovery budget exhausted; halting safely',
        };
      }
      return {
        level: 4,
        issue,
        action: 'seekReference',
        preserveReturnOrder: false,
        cooldownKey,
        reason: `Level 4 (${issue}): localization confidence degraded; seeking reliable reference before invalidating map`,
      };
    }

    return {
      level: 4,
      issue,
      action: 'haltSafe',
      preserveReturnOrder: false,
      cooldownKey,
      reason: recoveriesExhausted
        ? 'Level 4: maximum recovery attempts exhausted with no defensible route; halting safely'
        : `Level 4 (${issue}): local recovery ladder exhausted with no defensible local alternative; halting safely`,
    };
  }

  private poseAtOrAfter(tMs: number): PoseHistoryEntry | undefined {
    for (const p of this.poseWindow) {
      if (p.tMs >= tMs) return p;
    }
    return this.poseWindow[0];
  }

  private pushOutcomeRecord(ep: MutableRecoveryEpisode): void {
    this.outcomeHistory.push(toOutcomeRecord(ep));
    if (this.outcomeHistory.length > this.params.maxOutcomeHistory) {
      this.outcomeHistory.shift();
    }
  }

  private syncOutcomeRecord(ep: MutableRecoveryEpisode): void {
    for (let i = this.outcomeHistory.length - 1; i >= 0; i--) {
      if (this.outcomeHistory[i]!.id === ep.id) {
        this.outcomeHistory[i] = toOutcomeRecord(ep);
        return;
      }
    }
    this.pushOutcomeRecord(ep);
  }
}

function sanitizePose(pose: Readonly<Pose>): Readonly<Pose> {
  return {
    x: Number.isFinite(pose.x) ? pose.x : 0,
    y: Number.isFinite(pose.y) ? pose.y : 0,
    theta: Number.isFinite(pose.theta) ? pose.theta : 0,
  };
}

function resolveTargetAndSide(sample: MotionTelemetrySample): {
  targetKey: string;
  approachSide: string;
} {
  let latest: RecoveryTargetSample | undefined;
  for (const t of sample.recentTargets) {
    if (!latest || t.tMs >= latest.tMs) latest = t;
  }
  const targetKey =
    sample.currentTargetKey && sample.currentTargetKey.length > 0
      ? sample.currentTargetKey
      : latest?.targetKey && latest.targetKey.length > 0
        ? latest.targetKey
        : DEFAULT_TARGET_KEY;
  const approachSide =
    sample.approachSide && sample.approachSide.length > 0
      ? sample.approachSide
      : latest?.approachSide && latest.approachSide.length > 0
        ? latest.approachSide
        : DEFAULT_APPROACH_SIDE;
  return { targetKey, approachSide };
}

function toOutcomeRecord(ep: MutableRecoveryEpisode): RecoveryOutcomeRecord {
  return {
    id: ep.id,
    issue: ep.issue,
    maxLevel: ep.maxLevel,
    startedAtMs: ep.startedAtMs,
    milestoneAtMs: ep.milestoneAtMs,
    finishedAtMs: ep.finishedAtMs,
    status: ep.status,
    progressM: ep.progressM,
    targetKey: ep.targetKey,
    approachSide: ep.approachSide,
  };
}
