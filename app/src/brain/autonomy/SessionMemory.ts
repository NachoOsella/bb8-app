import { wrapRad } from '../../shared/angles';
import type { ChunkedGrid } from '../map/ChunkedGrid';
import { MAP_PARAMS, type Pose } from '../map/params';
import { PLANNING_PARAMS, type CostMap, type Waypoint } from '../planning';
import { distance } from '../behaviors/motion';
import type { PassageTracker } from './PassageTracker';
import {
  ZoneGraph,
  type ZoneNode,
  type ZoneObservePoseResult,
  type ZoneRoute,
} from './ZoneGraph';
import {
  clamp01,
  PHASE10_PARAMS,
  type Phase10Action,
  type Phase10LocalizationInput,
  type Phase10Params,
} from './types';

export type VisitRecord = {
  readonly cx: number;
  readonly cy: number;
  count: number;
  firstAtMs: number;
  lastAtMs: number;
};

export type ContactRecord = Readonly<{
  x: number;
  y: number;
  impactDirRad: number;
  known: boolean;
  soft: boolean;
  consistent: boolean;
  tMs: number;
}>;

export type FailedAttempt = {
  x: number;
  y: number;
  action: Phase10Action;
  count: number;
  lastAtMs: number;
  cooldownUntilMs: number;
};

export type UnexpectedObstacle = Readonly<{
  x: number;
  y: number;
  tMs: number;
}>;

export type TrustedBreadcrumb = Readonly<{
  x: number;
  y: number;
  tMs: number;
  confidence: number;
  distanceFromStartM: number;
}>;

export type ReferenceKind = 'home' | 'corner' | 'wall';

/** Explicit verification source separating action completion, raw contact, and independent evidence (Section 6.1). */
export type ReferenceVerificationSource = 'action' | 'contact' | 'evidence';

export type ReliableReference = {
  readonly id: number;
  readonly kind: ReferenceKind;
  x: number;
  y: number;
  normalRad?: number;
  touches: number;
  lastVerifiedAtMs: number;
  confidence: number;
};

export type ZoneStatus = 'pending' | 'active' | 'complete';

export type ZoneRecord = {
  readonly id: number;
  anchor: Waypoint;
  discoveredAtMs: number;
  entered: boolean;
  verified: boolean;
  frontierCount: number;
  visitedCells: number;
  status: ZoneStatus;
};

type LoopSample = Readonly<{ x: number; y: number; tMs: number; revisited: boolean }>;

const HOME_WAYPOINT: Waypoint = { x: 0, y: 0 };
// Approximate conservative gyro drift rate per radian turned when no corrector is active (~1.1% per rad).
const UNCORRECTED_DRIFT_PER_RAD_DEG = 0.65;
const CORRECTED_RESIDUAL_DRIFT_PER_RAD_DEG = 0.08;

/**
 * Pure, deterministic, strictly bounded session memory for Phase 10 autonomy.
 * Tracks visits, contacts, failures, loops, unexpected obstacles, trusted breadcrumbs,
 * reliable references, zones (backed by ZoneGraph & PassageTracker), travel/turn/drift history,
 * coordinate frame epoch, and corrected localization confidence.
 *
 * Reset whenever a new map begins or the robot re-anchors at home.
 */
export class SessionMemory {
  readonly zoneGraph: ZoneGraph;
  readonly passageTracker: PassageTracker;

  private readonly visits = new Map<string, VisitRecord>();
  private readonly contacts: ContactRecord[] = [];
  private readonly failures: FailedAttempt[] = [];
  private readonly unexpectedObstacles: UnexpectedObstacle[] = [];
  private readonly breadcrumbs: TrustedBreadcrumb[] = [];
  private readonly references: ReliableReference[] = [];
  private readonly loopWindow: LoopSample[] = [];

  private gridRef?: ChunkedGrid;
  private startedAtMs?: number;
  private lastStepAtMs?: number;
  private lastPose?: Pose;
  private lastLoopPose?: Waypoint;
  private traveledM = 0;
  private cumulativeTurnRad = 0;
  private netTurnRad = 0;
  private lastCollisionAtMs?: number;
  private lastReferenceVerifiedAtMs = 0;
  private lastDistanceAtReferenceM = 0;
  private confidenceValue = 1;
  private contactConsistencyValue = 1;
  private estimatedTurnDriftDegValue = 0;
  private loopRateValue = 0;
  private exploredCells = 0;
  private nextReferenceId = 1;
  private loopRecoveryCount = 0;
  private perimeterClosedFlag = false;
  private lastCorrectorReanchors = 0;
  private frameEpochValue = 0;
  private poseEpochValue = 0;

  get poseEpoch(): number {
    return this.poseEpochValue;
  }

  acknowledgePoseCorrection(): void {
    this.poseEpochValue++;
    this.lastDistanceAtReferenceM = this.traveledM;
    this.lastPose = undefined;
  }

  constructor(readonly params: Phase10Params = PHASE10_PARAMS) {
    this.zoneGraph = new ZoneGraph({ maxZones: this.params.maxZones });
    this.passageTracker = this.zoneGraph.passages;
    this.initBaseline(0);
  }

  /** Resets all session memory cleanly (new map, re-anchor, or new session). */
  reset(nowMs = 0, grid?: ChunkedGrid): void {
    this.visits.clear();
    this.contacts.length = 0;
    this.failures.length = 0;
    this.unexpectedObstacles.length = 0;
    this.breadcrumbs.length = 0;
    this.references.length = 0;
    this.loopWindow.length = 0;

    this.gridRef = grid;
    this.startedAtMs = nowMs;
    this.lastStepAtMs = nowMs;
    this.lastPose = undefined;
    this.lastLoopPose = undefined;
    this.traveledM = 0;
    this.cumulativeTurnRad = 0;
    this.netTurnRad = 0;
    this.lastCollisionAtMs = undefined;
    this.lastReferenceVerifiedAtMs = nowMs;
    this.lastDistanceAtReferenceM = 0;
    this.confidenceValue = 1;
    this.contactConsistencyValue = 1;
    this.estimatedTurnDriftDegValue = 0;
    this.loopRateValue = 0;
    this.exploredCells = 0;
    this.nextReferenceId = 1;
    this.loopRecoveryCount = 0;
    this.perimeterClosedFlag = false;
    this.lastCorrectorReanchors = 0;
    this.frameEpochValue = 0;
    this.poseEpochValue = 0;
    this.zoneGraph.reset(nowMs, 0);
    this.initBaseline(nowMs);
  }

  /** Monotonic coordinate-frame epoch incremented on SLAM/wall-line re-anchoring. */
  get frameEpoch(): number {
    return this.frameEpochValue;
  }

  /** Increments frame epoch and notifies ZoneGraph / PassageTracker to invalidate stale coordinates. */
  incrementFrameEpoch(nowMs = this.lastStepAtMs ?? 0): number {
    this.frameEpochValue++;
    this.zoneGraph.onEpochChange(this.frameEpochValue, nowMs);
    return this.frameEpochValue;
  }

  /** Ensures memory automatically resets if the live grid instance changed (new map). */
  syncGrid(grid: ChunkedGrid, nowMs: number): boolean {
    if (this.gridRef === undefined) {
      this.gridRef = grid;
      this.startedAtMs ??= nowMs;
      this.lastReferenceVerifiedAtMs = nowMs;
      return false;
    }
    if (this.gridRef !== grid) {
      this.reset(nowMs, grid);
      return true;
    }
    return false;
  }

  /** Updates odometry, visits, loops, breadcrumbs, and localization confidence for one brain tick. */
  step(input: {
    pose: Readonly<Pose>;
    nowMs: number;
    grid: ChunkedGrid;
    slamConfidence: number;
    slamSpread?: number;
    lost: boolean;
    collision: boolean;
    duringAnimation?: boolean;
    localization?: Phase10LocalizationInput;
  }): void {
    this.syncGrid(input.grid, input.nowMs);
    this.startedAtMs ??= input.nowMs;
    this.lastStepAtMs = input.nowMs;

    const { pose, nowMs } = input;
    const prev = this.lastPose;
    if (prev) {
      const stepDist = distance(prev, pose);
      // Ignore teleport jumps (> 0.6 m in one 100 ms tick) from re-integration when integrating traveled distance.
      if (stepDist < 0.6) {
        this.traveledM += stepDist;
      }
      const dTheta = wrapRad(pose.theta - prev.theta);
      this.cumulativeTurnRad += Math.abs(dTheta);
      this.netTurnRad += dTheta;
    }
    this.lastPose = { x: pose.x, y: pose.y, theta: pose.theta };

    // Record visit cell
    const visitedBefore = this.recordVisit(pose.x, pose.y, nowMs);

    // Record loop window samples every loopPoseSpacingM
    if (!this.lastLoopPose || distance(this.lastLoopPose, pose) >= this.params.loopPoseSpacingM) {
      this.lastLoopPose = { x: pose.x, y: pose.y };
      const revisited = visitedBefore >= 2;
      this.loopWindow.push({ x: pose.x, y: pose.y, tMs: nowMs, revisited });
      if (this.loopWindow.length > this.params.loopWindowSize) this.loopWindow.shift();
      this.recomputeLoopRate();
    }

    // Track corroborated wall-line corrector re-anchors as independent reference verifications
    if (input.localization && input.localization.reanchors > this.lastCorrectorReanchors) {
      this.lastCorrectorReanchors = input.localization.reanchors;
      const corroborated =
        input.localization.active &&
        (input.localization.inlierFraction === null || input.localization.inlierFraction >= 0.5);
      if (corroborated) {
        this.lastReferenceVerifiedAtMs = input.localization.lastReanchorAtMs ?? nowMs;
        this.lastDistanceAtReferenceM = this.traveledM;
      }
    }

    // Record visit sample in the active zone (without forcing geodesic sync when costMap is absent)
    this.zoneGraph.recordVisit(pose, nowMs);

    // Update drift and corrected localization confidence
    this.updateLocalizationConfidence(input);

    // Record trusted breadcrumb when pose is verified free and confidence is healthy
    if (!input.collision && !input.duringAnimation && !input.lost &&
        this.confidenceValue >= this.params.breadcrumbMinConfidence) {
      this.maybeAddBreadcrumb(pose, nowMs);
    }
  }

  /** Records a contact event (hardware or soft), checking consistency and unexpected obstacles. */
  recordContact(input: {
    pose: Readonly<Pose>;
    impactDirRad: number;
    nowMs: number;
    grid: ChunkedGrid;
    known: boolean;
    soft: boolean;
    activeRouteInterrupted?: boolean;
  }): ContactRecord {
    const dir = Number.isFinite(input.impactDirRad) ? input.impactDirRad : input.pose.theta;
    const hitX = input.pose.x + (MAP_PARAMS.rRobot + MAP_PARAMS.contactDelta) * Math.cos(dir);
    const hitY = input.pose.y + (MAP_PARAMS.rRobot + MAP_PARAMS.contactDelta) * Math.sin(dir);
    const ci = Math.floor(hitX / input.grid.res);
    const cj = Math.floor(hitY / input.grid.res);
    const cellL = input.grid.get(ci, cj);

    // Unexpected if hitting a cell previously mapped as clearly free or interrupting a planned route unexpectedly
    const wasClearlyFree = cellL < PLANNING_PARAMS.tauFree;
    const unexpected = (wasClearlyFree && !input.known) || Boolean(input.activeRouteInterrupted && wasClearlyFree);
    if (unexpected) {
      this.unexpectedObstacles.push({ x: hitX, y: hitY, tMs: input.nowMs });
      if (this.unexpectedObstacles.length > this.params.maxUnexpectedObstacles) {
        this.unexpectedObstacles.shift();
      }
    }

    // Consistent if it agrees with a known obstacle, or is a fresh contact in unknown space (not contradicting free space)
    const consistent = input.known || !wasClearlyFree;
    const record: ContactRecord = {
      x: hitX,
      y: hitY,
      impactDirRad: dir,
      known: input.known,
      soft: input.soft,
      consistent,
      tMs: input.nowMs,
    };
    this.contacts.push(record);
    if (this.contacts.length > this.params.maxContacts) this.contacts.shift();
    this.lastCollisionAtMs = input.nowMs;

    // Update recent contact consistency over last 20 contacts
    const recent = this.contacts.slice(-20);
    let ok = 0;
    for (const c of recent) if (c.consistent) ok++;
    this.contactConsistencyValue = recent.length > 0 ? ok / recent.length : 1;

    // A known consistent hit near a reliable reference counts as 'contact' evidence (not full high-trust re-anchor)
    if (input.known && consistent) {
      const ref = this.findNearestReference({ x: hitX, y: hitY }, 0.30);
      if (ref) {
        this.markReferenceVerified(ref.id, input.nowMs, 0.10, 'contact');
      }
    }

    return record;
  }

  /** Records a failed attempt for a target and action, applying a bounded cooldown. */
  recordFailedAttempt(target: Waypoint, action: Phase10Action, nowMs: number): void {
    const existing = this.failures.find(
      f => f.action === action && distance(f, target) <= this.params.failedAttemptRadiusM,
    );
    if (existing) {
      existing.count++;
      existing.lastAtMs = nowMs;
      existing.cooldownUntilMs = nowMs + this.params.failedAttemptCooldownMs * Math.min(3, existing.count);
      return;
    }
    if (this.failures.length >= this.params.maxFailedAttempts) {
      // Evict oldest failure entry
      this.failures.shift();
    }
    this.failures.push({
      x: target.x,
      y: target.y,
      action,
      count: 1,
      lastAtMs: nowMs,
      cooldownUntilMs: nowMs + this.params.failedAttemptCooldownMs,
    });
  }

  /** Checks whether a target+action is currently on failure cooldown. */
  isCoolingDown(target: Waypoint, action: Phase10Action, nowMs: number): boolean {
    return this.failures.some(
      f => f.action === action && f.cooldownUntilMs > nowMs && distance(f, target) <= this.params.failedAttemptRadiusM,
    );
  }

  /** Prior failed attempt count near a target (optionally filtered by action). */
  failedAttemptCount(target: Waypoint, action?: Phase10Action): number {
    let total = 0;
    for (const f of this.failures) {
      if (action && f.action !== action) continue;
      if (distance(f, target) <= this.params.failedAttemptRadiusM * 1.3) total += f.count;
    }
    return total;
  }

  /** Returns the number of visits to the spatial cell containing `point`. */
  visitCountAt(point: Waypoint): number {
    const { key } = this.visitCoords(point.x, point.y);
    return this.visits.get(key)?.count ?? 0;
  }

  /** Registers or reinforces a reliable reference (confirmed wall or corner). */
  upsertReference(input: {
    kind: ReferenceKind;
    x: number;
    y: number;
    normalRad?: number;
    nowMs: number;
    confidence: number;
    verifiedNow?: boolean;
  }): ReliableReference {
    const existing = this.references.find(
      r => r.kind === input.kind && distance(r, input) <= 0.28,
    );
    if (existing) {
      existing.x = (existing.x * existing.touches + input.x) / (existing.touches + 1);
      existing.y = (existing.y * existing.touches + input.y) / (existing.touches + 1);
      if (input.normalRad !== undefined) existing.normalRad = input.normalRad;
      if (input.verifiedNow) existing.touches++;
      existing.confidence = Math.max(existing.confidence, clamp01(input.confidence));
      if (input.verifiedNow) {
        existing.lastVerifiedAtMs = input.nowMs;
        this.lastReferenceVerifiedAtMs = input.nowMs;
        this.lastDistanceAtReferenceM = this.traveledM;
      }
      return existing;
    }

    if (this.references.length >= this.params.maxReferences) {
      // Never evict home (index 0); drop the lowest-touch non-home reference
      let drop = -1;
      for (let i = 0; i < this.references.length; i++) {
        if (this.references[i]!.kind === 'home') continue;
        if (drop < 0 || this.references[i]!.touches < this.references[drop]!.touches) drop = i;
      }
      if (drop >= 0) this.references.splice(drop, 1);
    }

    const created: ReliableReference = {
      id: this.nextReferenceId++,
      kind: input.kind,
      x: input.x,
      y: input.y,
      normalRad: input.normalRad,
      touches: 1,
      lastVerifiedAtMs: input.nowMs,
      confidence: clamp01(input.confidence),
    };
    this.references.push(created);
    if (input.verifiedNow) {
      this.lastReferenceVerifiedAtMs = input.nowMs;
      this.lastDistanceAtReferenceM = this.traveledM;
    }
    return created;
  }

  /**
   * Records reference verification with strict ID validation and source separation (Section 6.1):
   * - Never bumps confidence or `lastReferenceVerifiedAtMs` if `referenceId` is missing or unknown.
   * - `'action'`: generic action completion — does NOT refresh high-trust verification or bump confidence.
   * - `'contact'`: raw physical contact near a known reference — modest touch/confidence increment only.
   * - `'evidence'`: independent physical evidence or corroborated wall-line re-anchor — refreshes
   *   `lastReferenceVerifiedAtMs`, `lastDistanceAtReferenceM`, and high-trust confidence floor.
   */
  markReferenceVerified(
    referenceId: number | undefined,
    nowMs: number,
    boost = 0.25,
    source: ReferenceVerificationSource = 'action',
  ): boolean {
    if (referenceId === undefined) return false;
    const ref = this.references.find(r => r.id === referenceId);
    if (!ref) return false;

    if (source === 'action') {
      return false;
    }

    if (source === 'contact') {
      ref.touches++;
      ref.confidence = clamp01(ref.confidence + 0.06);
      const modestBoost = Math.min(0.08, Math.max(0, boost * 0.3));
      this.confidenceValue = clamp01(this.confidenceValue + modestBoost);
      return true;
    }

    ref.touches++;
    ref.lastVerifiedAtMs = nowMs;
    ref.confidence = clamp01(ref.confidence + 0.15);
    this.lastReferenceVerifiedAtMs = nowMs;
    this.lastDistanceAtReferenceM = this.traveledM;
    this.confidenceValue = clamp01(Math.max(this.confidenceValue + Math.max(0, boost), 0.72));
    return true;
  }

  /** Observes pose through ZoneGraph / PassageTracker to detect doorway crossings independent of action name. */
  observeZonePose(pose: Readonly<Pose>, nowMs: number, costMap?: CostMap): ZoneObservePoseResult {
    return this.zoneGraph.observePose(pose, nowMs, costMap, this.frameEpochValue);
  }

  /** Registers a discovered connected zone via ZoneGraph or returns an existing geodesically connected one. */
  registerZone(
    anchor: Waypoint,
    nowMs: number,
    entered = false,
    costMap?: CostMap,
  ): { zone: ZoneRecord; created: boolean } {
    const res = this.zoneGraph.registerZone(anchor, nowMs, { entered, costMap });
    if (res.zone) {
      return { zone: this.toZoneRecord(res.zone), created: res.created };
    }
    // Saturated: never invent a fake connection; return nearest existing zone view for legacy callers.
    const all = this.zoneGraph.allZones;
    let nearest = all[0]!;
    let minD = distance(nearest.anchors[0] ?? HOME_WAYPOINT, anchor);
    for (let i = 1; i < all.length; i++) {
      const candidate = all[i]!;
      const d = distance(candidate.anchors[0] ?? HOME_WAYPOINT, anchor);
      if (d < minD) {
        minD = d;
        nearest = candidate;
      }
    }
    return { zone: this.toZoneRecord(nearest), created: false };
  }

  crossOpening(
    from: number,
    passage: Waypoint,
    destination: Waypoint,
    nowMs: number,
    costMap?: CostMap,
  ): boolean {
    const dx = destination.x - passage.x;
    const dy = destination.y - passage.y;
    const len = Math.hypot(dx, dy);
    const normal = len > 1e-4 ? { x: dx / len, y: dy / len } : { x: 1, y: 0 };

    const upserted = this.zoneGraph.upsertPassage({
      center: { x: passage.x, y: passage.y },
      normal,
      spanM: 0.60,
      zoneA: from,
      nowMs,
      epoch: this.frameEpochValue,
      positiveEvidence: true,
    });

    const reg = this.zoneGraph.registerZone(destination, nowMs, {
      costMap,
      entered: true,
      throughPassageId: upserted.passage.id,
    });
    if (!reg.zone || reg.zone.id === from) return false;

    if (upserted.flipped) {
      this.passageTracker.linkPassageZones(upserted.passage.id, reg.zone.id, from);
    } else {
      this.passageTracker.linkPassageZones(upserted.passage.id, from, reg.zone.id);
    }
    this.zoneGraph.setActiveZone(reg.zone.id, nowMs);
    return reg.created;
  }

  /** Weighted Dijkstra passage chain via ZoneGraph (distinct edges & failure penalties preserved). */
  passagesTo(destination: number, nowMs = this.lastStepAtMs ?? 0, costMap?: CostMap): Waypoint[] {
    return this.zoneGraph.passagesTo(destination, nowMs, costMap).map(pt => ({ x: pt.x, y: pt.y }));
  }

  /** Multi-route weighted Dijkstra passage chains via ZoneGraph (for HomeRoutePlan Route C and ReturnToZone). */
  planZoneRoutesTo(
    destination: number,
    nowMs = this.lastStepAtMs ?? 0,
    costMap?: CostMap,
    startPose?: Waypoint,
    maxAlternatives = 2,
  ): readonly ZoneRoute[] {
    return this.zoneGraph.planZoneRoute(this.zoneGraph.activeZoneId, destination, {
      nowMs,
      costMap,
      startPose,
      maxAlternatives,
    });
  }

  /** Updates zone frontier counts, pending passages, and exhaustion state via ZoneGraph. */
  updateZoneCompletion(
    frontiers: readonly Waypoint[],
    costMap?: CostMap,
    nowMs = this.lastStepAtMs ?? 0,
    cooldownTargets?: readonly Waypoint[],
    newOpenings?: readonly Waypoint[],
  ): void {
    this.zoneGraph.evaluateZones({
      nowMs,
      frontiers,
      costMap,
      cooldownTargets,
      newOpenings,
    });
  }

  markLoopRecovery(): void {
    this.loopRecoveryCount++;
    // Clear older half of loop window so we don't re-trigger immediately on the same samples
    if (this.loopWindow.length > 4) {
      this.loopWindow.splice(0, Math.floor(this.loopWindow.length / 2));
      this.recomputeLoopRate();
    }
  }

  markPerimeterClosed(): void {
    this.perimeterClosedFlag = true;
  }

  // --- Read-only getters ---

  get elapsedMs(): number {
    if (this.startedAtMs === undefined || this.lastStepAtMs === undefined) return 0;
    return Math.max(0, this.lastStepAtMs - this.startedAtMs);
  }

  get traveledDistanceM(): number {
    return this.traveledM;
  }

  get distanceSinceReferenceM(): number {
    return Math.max(0, this.traveledM - this.lastDistanceAtReferenceM);
  }

  get cumulativeTurnRadians(): number {
    return this.cumulativeTurnRad;
  }

  get netTurnRadians(): number {
    return this.netTurnRad;
  }

  get referenceAgeS(): number {
    if (this.lastStepAtMs === undefined) return 0;
    return Math.max(0, (this.lastStepAtMs - this.lastReferenceVerifiedAtMs) / 1000);
  }

  get collisionAgeS(): number {
    if (this.lastStepAtMs === undefined || this.lastCollisionAtMs === undefined) return this.params.normCollisionAgeS;
    return Math.max(0, (this.lastStepAtMs - this.lastCollisionAtMs) / 1000);
  }

  get localizationConfidence(): number {
    return this.confidenceValue;
  }

  get contactConsistency(): number {
    return this.contactConsistencyValue;
  }

  get estimatedTurnDriftDeg(): number {
    return this.estimatedTurnDriftDegValue;
  }

  get loopRate(): number {
    return this.loopRateValue;
  }

  /** Progress proxy for short windows. A cell evicted from the visit cache can count again. */
  get exploredAreaM2(): number {
    return this.exploredCells * this.params.visitCellSizeM ** 2;
  }

  get isLooping(): boolean {
    return this.loopWindow.length >= 8 && this.loopRateValue >= this.params.loopRateTrigger;
  }

  get loopRecoveries(): number {
    return this.loopRecoveryCount;
  }

  get perimeterClosed(): boolean {
    return this.perimeterClosedFlag;
  }

  get activeZoneId(): number {
    return this.zoneGraph.activeZoneId;
  }

  get pendingZones(): readonly ZoneRecord[] {
    return this.zoneGraph.pendingZones.map(z => this.toZoneRecord(z));
  }

  get allZones(): readonly ZoneRecord[] {
    return this.zoneGraph.allZones.map(z => this.toZoneRecord(z));
  }

  get recentContacts(): readonly ContactRecord[] {
    return this.contacts;
  }

  get allUnexpectedObstacles(): readonly UnexpectedObstacle[] {
    return this.unexpectedObstacles;
  }

  get trustedBreadcrumbs(): readonly TrustedBreadcrumb[] {
    return this.breadcrumbs;
  }

  get reliableReferences(): readonly ReliableReference[] {
    return this.references;
  }

  /** Visit cells in insertion order (deterministic); read-only view for the v2 observation. */
  get visitRecords(): Iterable<Readonly<VisitRecord>> {
    return this.visits.values();
  }

  get visitedCellCount(): number {
    return this.visits.size;
  }

  get failedAttempts(): readonly FailedAttempt[] {
    return this.failures;
  }

  findNearestReference(point: Waypoint, maxRadiusM = Infinity): ReliableReference | undefined {
    let best: ReliableReference | undefined;
    let bestD = maxRadiusM;
    for (const ref of this.references) {
      const d = distance(point, ref);
      if (d <= bestD) {
        bestD = d;
        best = ref;
      }
    }
    return best;
  }

  // --- Internal helpers ---

  private initBaseline(nowMs: number): void {
    this.references.push({
      id: this.nextReferenceId++,
      kind: 'home',
      x: HOME_WAYPOINT.x,
      y: HOME_WAYPOINT.y,
      touches: 1,
      lastVerifiedAtMs: nowMs,
      confidence: 1,
    });
    this.breadcrumbs.push({
      x: HOME_WAYPOINT.x,
      y: HOME_WAYPOINT.y,
      tMs: nowMs,
      confidence: 1,
      distanceFromStartM: 0,
    });
  }

  private toZoneRecord(node: ZoneNode): ZoneRecord {
    const status: ZoneStatus =
      node.state === 'exhausted'
        ? 'complete'
        : node.state === 'active'
          ? 'active'
          : 'pending';
    const anchor = node.anchors[0] ?? HOME_WAYPOINT;
    return {
      id: node.id,
      anchor: { x: anchor.x, y: anchor.y },
      discoveredAtMs: node.discoveredAtMs,
      entered: node.entered,
      verified: node.entered,
      frontierCount: node.pendingFrontiers,
      visitedCells: node.visitedBins,
      status,
    };
  }

  private visitCoords(x: number, y: number): { cx: number; cy: number; key: string } {
    const cx = Math.floor(x / this.params.visitCellSizeM);
    const cy = Math.floor(y / this.params.visitCellSizeM);
    return { cx, cy, key: `${cx},${cy}` };
  }

  private recordVisit(x: number, y: number, nowMs: number): number {
    const { cx, cy, key } = this.visitCoords(x, y);
    const existing = this.visits.get(key);
    if (existing) {
      const prior = existing.count;
      // Only increment visit count when re-entering after >= 1.5 s
      if (nowMs - existing.lastAtMs >= 1_500) {
        existing.count++;
      }
      existing.lastAtMs = nowMs;
      return prior;
    }
    if (this.visits.size >= this.params.maxVisitCells) {
      // Evict oldest visited cell
      let oldestKey: string | undefined;
      let oldestMs = Infinity;
      for (const [k, v] of this.visits) {
        if (v.lastAtMs < oldestMs) {
          oldestMs = v.lastAtMs;
          oldestKey = k;
        }
      }
      if (oldestKey !== undefined) this.visits.delete(oldestKey);
    }
    this.exploredCells++;
    this.visits.set(key, { cx, cy, count: 1, firstAtMs: nowMs, lastAtMs: nowMs });
    return 0;
  }

  private recomputeLoopRate(): void {
    if (this.loopWindow.length === 0) {
      this.loopRateValue = 0;
      return;
    }
    let revisited = 0;
    const latest = this.loopWindow[this.loopWindow.length - 1]!;
    let nearLatest = 0;
    for (let i = 0; i < this.loopWindow.length; i++) {
      const s = this.loopWindow[i]!;
      if (s.revisited) revisited++;
      if (i < this.loopWindow.length - 2 && distance(s, latest) <= this.params.loopRevisitRadiusM) {
        nearLatest++;
      }
    }
    const revisitFrac = revisited / this.loopWindow.length;
    const orbitFrac = Math.min(1, nearLatest / 4);
    this.loopRateValue = clamp01(0.55 * revisitFrac + 0.45 * orbitFrac);
  }

  private maybeAddBreadcrumb(pose: Readonly<Pose>, nowMs: number): void {
    const last = this.breadcrumbs[this.breadcrumbs.length - 1];
    if (last && distance(last, pose) < this.params.breadcrumbSpacingM) return;
    const next: TrustedBreadcrumb = {
      x: pose.x,
      y: pose.y,
      tMs: nowMs,
      confidence: this.confidenceValue,
      distanceFromStartM: this.traveledM,
    };
    this.breadcrumbs.push(next);
    if (this.breadcrumbs.length > this.params.maxBreadcrumbs) {
      // Keep origin breadcrumb at index 0, thin index 1
      this.breadcrumbs.splice(1, 1);
    }
  }

  private updateLocalizationConfidence(input: {
    nowMs: number;
    slamConfidence: number;
    slamSpread?: number;
    lost: boolean;
    localization?: Phase10LocalizationInput;
  }): void {
    const loc = input.localization;
    const refAgeS = this.referenceAgeS;
    const distSinceRef = this.distanceSinceReferenceM;

    // Estimate heading drift magnitude (degrees)
    if (loc?.active) {
      const residualFromSigma = Math.max(0, loc.sigmaDeg - 2) * 0.8;
      this.estimatedTurnDriftDegValue = Math.min(
        this.params.normTurnDriftDeg,
        Math.abs(this.netTurnRad) * CORRECTED_RESIDUAL_DRIFT_PER_RAD_DEG + residualFromSigma,
      );
    } else {
      this.estimatedTurnDriftDegValue = Math.min(
        this.params.normTurnDriftDeg,
        Math.abs(this.netTurnRad) * UNCORRECTED_DRIFT_PER_RAD_DEG +
          this.cumulativeTurnRad * 0.12,
      );
    }

    if (input.lost) {
      this.confidenceValue = 0.05;
      return;
    }

    // If SLAM mapper provides spread & confidence, blend it with contact consistency
    if (input.slamSpread !== undefined) {
      const spreadFactor = clamp01(1 - input.slamSpread / 0.45);
      const slamScore = clamp01(0.6 * input.slamConfidence + 0.4 * spreadFactor);
      this.confidenceValue = clamp01(0.75 * slamScore + 0.25 * this.contactConsistencyValue);
      return;
    }

    // Baseline mapper (with or without WallLineCorrector)
    const driftPenalty = clamp01(this.estimatedTurnDriftDegValue / this.params.normTurnDriftDeg);
    const refAgePenalty = clamp01(refAgeS / 90);
    const distPenalty = clamp01(distSinceRef / 16);
    const unexpectedPenalty = clamp01(this.unexpectedObstacles.length / 8);

    if (loc?.active) {
      const inlierScore = loc.inlierFraction ?? 0.6;
      const sigmaScore = clamp01(1 - Math.max(0, loc.sigmaDeg - 2) / 10);
      const wallBonus = Math.min(0.15, loc.establishedWalls * 0.03);
      const raw = 0.45 * inlierScore + 0.25 * sigmaScore + 0.20 * this.contactConsistencyValue +
        0.10 * (1 - refAgePenalty) + wallBonus - 0.22 * driftPenalty - 0.15 * unexpectedPenalty;
      this.confidenceValue = clamp01(raw);
    } else {
      // Raw odometry: starts high at home, decays conservatively with distance, turn drift, age, and mismatches
      const raw = 1.0 - 0.38 * driftPenalty - 0.22 * distPenalty - 0.18 * refAgePenalty -
        0.22 * (1 - this.contactConsistencyValue) - 0.18 * unexpectedPenalty;
      this.confidenceValue = clamp01(raw);
    }
  }
}
