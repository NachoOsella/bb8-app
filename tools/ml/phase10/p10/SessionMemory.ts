import { wrapRad } from '../../../../app/src/shared/angles';
import type { ChunkedGrid } from '../../../../app/src/brain/map/ChunkedGrid';
import { MAP_PARAMS, type Pose } from '../../../../app/src/brain/map/params';
import { PLANNING_PARAMS, type Waypoint } from '../../../../app/src/brain/planning';
import { distance } from '../../../../app/src/brain/behaviors/motion';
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
const ZONE_MERGE_RADIUS_M = 1.4;

/**
 * Pure, deterministic, strictly bounded session memory for Phase 10 autonomy.
 * Tracks visits, contacts, failures, loops, unexpected obstacles, trusted breadcrumbs,
 * reliable references, zones, travel/turn/drift history, and corrected localization confidence.
 *
 * Reset whenever a new map begins or the robot re-anchors at home.
 */
export class SessionMemory {
  private readonly visits = new Map<string, VisitRecord>();
  private readonly contacts: ContactRecord[] = [];
  private readonly failures: FailedAttempt[] = [];
  private readonly unexpectedObstacles: UnexpectedObstacle[] = [];
  private readonly breadcrumbs: TrustedBreadcrumb[] = [];
  private readonly references: ReliableReference[] = [];
  private readonly zones: ZoneRecord[] = [];
  // At most one passage per unordered pair of zones. Revisiting a passage refreshes its location.
  private readonly passages = new Map<string, { a: number; b: number; point: Waypoint }>();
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
  private activeZoneIdValue = 0;
  private nextReferenceId = 1;
  private nextZoneId = 1;
  private loopRecoveryCount = 0;
  private perimeterClosedFlag = false;
  private lastCorrectorReanchors = 0;

  constructor(readonly params: Phase10Params = PHASE10_PARAMS) {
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
    this.zones.length = 0;
    this.passages.clear();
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
    this.activeZoneIdValue = 0;
    this.nextReferenceId = 1;
    this.nextZoneId = 1;
    this.loopRecoveryCount = 0;
    this.perimeterClosedFlag = false;
    this.lastCorrectorReanchors = 0;
    this.initBaseline(nowMs);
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

    // Track wall-line corrector re-anchors as reference verifications
    if (input.localization && input.localization.reanchors > this.lastCorrectorReanchors) {
      this.lastCorrectorReanchors = input.localization.reanchors;
      this.lastReferenceVerifiedAtMs = input.localization.lastReanchorAtMs ?? nowMs;
      this.lastDistanceAtReferenceM = this.traveledM;
    }

    // Update active zone proximity
    this.updateActiveZone(pose);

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

    // A known consistent hit near a reliable reference refreshes reference verification
    if (input.known && consistent) {
      const ref = this.findNearestReference({ x: hitX, y: hitY }, 0.30);
      if (ref) {
        ref.touches++;
        ref.lastVerifiedAtMs = input.nowMs;
        ref.confidence = clamp01(ref.confidence + 0.1);
        this.lastReferenceVerifiedAtMs = input.nowMs;
        this.lastDistanceAtReferenceM = this.traveledM;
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

  /** Marks that localization was actively verified at `referenceId` (e.g. reference touch or loop close). */
  markReferenceVerified(referenceId: number | undefined, nowMs: number, boost = 0.25): void {
    this.lastReferenceVerifiedAtMs = nowMs;
    this.lastDistanceAtReferenceM = this.traveledM;
    this.confidenceValue = clamp01(Math.max(this.confidenceValue + boost, 0.72));
    if (referenceId !== undefined) {
      const ref = this.references.find(r => r.id === referenceId);
      if (ref) {
        ref.touches++;
        ref.lastVerifiedAtMs = nowMs;
        ref.confidence = clamp01(ref.confidence + 0.15);
      }
    }
  }

  /** Registers a discovered connected zone (after crossing/verifying an opening) or returns an existing nearby one. */
  registerZone(anchor: Waypoint, nowMs: number, entered = false): { zone: ZoneRecord; created: boolean } {
    const existing = this.zones.find(z => distance(z.anchor, anchor) <= ZONE_MERGE_RADIUS_M);
    if (existing) {
      if (entered) {
        existing.entered = true;
        existing.verified = true;
        if (existing.status === 'pending') existing.status = 'active';
      }
      return { zone: existing, created: false };
    }
    if (this.zones.length >= this.params.maxZones) {
      // Reuse the closest existing zone if capped
      let nearest = this.zones[0]!;
      let minD = distance(nearest.anchor, anchor);
      for (let i = 1; i < this.zones.length; i++) {
        const d = distance(this.zones[i]!.anchor, anchor);
        if (d < minD) {
          minD = d;
          nearest = this.zones[i]!;
        }
      }
      return { zone: nearest, created: false };
    }
    const zone: ZoneRecord = {
      id: this.nextZoneId++,
      anchor: { x: anchor.x, y: anchor.y },
      discoveredAtMs: nowMs,
      entered,
      verified: entered,
      frontierCount: 1,
      visitedCells: entered ? 1 : 0,
      status: entered ? 'active' : 'pending',
    };
    this.zones.push(zone);
    return { zone, created: true };
  }

  crossOpening(from: number, passage: Waypoint, destination: Waypoint, nowMs: number): boolean {
    const { zone, created } = this.registerZone(destination, nowMs, true);
    if (zone.id === from || distance(zone.anchor, destination) > ZONE_MERGE_RADIUS_M) return false;
    const a = Math.min(from, zone.id);
    const b = Math.max(from, zone.id);
    this.passages.set(a + '/' + b, { a, b, point: { x: passage.x, y: passage.y } });
    this.activeZoneIdValue = zone.id;
    return created;
  }

  /** Minimum-hop passage chain. Geometric planning still validates every waypoint. */
  passagesTo(destination: number): Waypoint[] {
    const routes = new Map<number, Waypoint[]>([[this.activeZoneIdValue, []]]);
    for (const [zone, route] of routes) {
      if (zone === destination) return route;
      for (const { a, b, point } of this.passages.values()) {
        const next = a === zone ? b : b === zone ? a : undefined;
        if (next !== undefined && !routes.has(next)) routes.set(next, [...route, point]);
      }
    }
    return [];
  }

  /** Updates zone frontier counts and marks zones complete when explored with zero remaining frontiers. */
  updateZoneCompletion(frontiers: readonly Waypoint[]): void {
    for (const zone of this.zones) {
      zone.frontierCount = 0;
    }
    for (const f of frontiers) {
      let best = this.zones[0];
      let bestD = Infinity;
      for (const z of this.zones) {
        const d = distance(z.anchor, f);
        if (d < bestD) {
          bestD = d;
          best = z;
        }
      }
      if (best) best.frontierCount++;
    }
    for (const zone of this.zones) {
      if (zone.entered && zone.frontierCount === 0 && zone.visitedCells >= 3) {
        zone.status = 'complete';
      } else if (!zone.entered && zone.frontierCount > 0) {
        zone.status = 'pending';
      } else if (zone.entered && zone.frontierCount > 0 && zone.id !== this.activeZoneIdValue) {
        zone.status = 'pending';
      }
    }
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
    return this.activeZoneIdValue;
  }

  get pendingZones(): readonly ZoneRecord[] {
    return this.zones.filter(z => z.status === 'pending');
  }

  get allZones(): readonly ZoneRecord[] {
    return this.zones;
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
    this.zones.push({
      id: 0,
      anchor: { ...HOME_WAYPOINT },
      discoveredAtMs: nowMs,
      entered: true,
      verified: true,
      frontierCount: 1,
      visitedCells: 1,
      status: 'active',
    });
    this.breadcrumbs.push({
      x: HOME_WAYPOINT.x,
      y: HOME_WAYPOINT.y,
      tMs: nowMs,
      confidence: 1,
      distanceFromStartM: 0,
    });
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
    this.visits.set(key, { cx, cy, count: 1, firstAtMs: nowMs, lastAtMs: nowMs });
    const activeZone = this.zones.find(z => z.id === this.activeZoneIdValue);
    if (activeZone) activeZone.visitedCells++;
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

  private updateActiveZone(pose: Readonly<Pose>): void {
    let best = this.zones[0];
    let bestD = Infinity;
    for (const z of this.zones) {
      const d = distance(z.anchor, pose);
      if (d < bestD) {
        bestD = d;
        best = z;
      }
    }
    if (best && bestD <= ZONE_MERGE_RADIUS_M) {
      this.activeZoneIdValue = best.id;
      best.entered = true;
      best.verified = true;
      if (best.status === 'pending') best.status = 'active';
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
