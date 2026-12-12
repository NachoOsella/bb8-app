import { MAP_PARAMS } from '../map/params';

export type Point2D = Readonly<{ x: number; y: number }>;

export type PassageState =
  | 'candidate'
  | 'traversed'
  | 'verified'
  | 'temporarilyBlocked'
  | 'rejected';

export type CrossingDirection = 'AtoB' | 'BtoA';

export type CrossingAmbiguityReason =
  | 'epoch-change'
  | 'time-gap'
  | 'pose-jump'
  | 'outside-span';

export type Passage = {
  readonly id: number;
  readonly epoch: number;
  /** Zone on the -normal side (d < 0), or null if not yet assigned. */
  a: number | null;
  /** Zone on the +normal side (d > 0), or null if not yet assigned. */
  b: number | null;
  center: Point2D;
  /** Canonical unit normal pointing from side A (d < 0) to side B (d > 0). */
  normal: Point2D;
  /** Unit tangent perpendicular to normal: (-normal.y, normal.x). */
  tangent: Point2D;
  spanM: number;
  approachA: Point2D;
  approachB: Point2D;
  state: PassageState;
  traversalsAB: number;
  traversalsBA: number;
  lastEvidenceMs: number;
  recentFailures: number;
  cooldownUntilMs: number;
  lastCrossedAtMs: number | null;
};

export type PassageMatchInput = Readonly<{
  center: Point2D;
  /** Normal vector pointing from the observed approach side toward the far side. */
  normal: Point2D;
  spanM: number;
  /** Zone on the -normal side of this observation, if known. */
  zoneA?: number | null;
  /** Zone on the +normal side of this observation, if known. */
  zoneB?: number | null;
  approachA?: Point2D;
  approachB?: Point2D;
  nowMs: number;
  epoch?: number;
  /** When true, fresh positive evidence can reactivate a temporarilyBlocked passage. */
  positiveEvidence?: boolean;
}>;

export type CrossingEvent = Readonly<{
  passageId: number;
  epoch: number;
  direction: CrossingDirection;
  fromZone: number | null;
  toZone: number | null;
  crossingPoint: Point2D;
  lateralOffsetM: number;
  penetrationM: number;
  tMs: number;
  ambiguous: boolean;
  reason?: CrossingAmbiguityReason;
}>;

export type PassageUpsertResult = Readonly<{
  passage: Passage;
  created: boolean;
  flipped: boolean;
}>;

export type ObservePoseResult = Readonly<{
  crossings: readonly CrossingEvent[];
  ambiguous: readonly CrossingEvent[];
}>;

export type PassageTrackerOptions = Partial<{
  robotRadiusM: number;
  passageClearanceM: number;
  approachOffsetM: number;
  matchNormalTolM: number;
  matchOrientationTolRad: number;
  minSpanOverlapFraction: number;
  hysteresisMarginM: number;
  minPenetrationM: number;
  immediatePenetrationM: number;
  confirmSamples: number;
  minCrossingIntervalMs: number;
  pendingTimeoutMs: number;
  portalCaptureDepthM: number;
  portalCaptureLateralMarginM: number;
  maxTelemetryGapMs: number;
  maxPlausibleSpeedMps: number;
  poseJumpMarginM: number;
  maxPoseJumpM: number;
  defaultBlockCooldownMs: number;
  maxPassages: number;
}>;

type ResolvedPassageTrackerOptions = Readonly<{
  robotRadiusM: number;
  passageClearanceM: number;
  approachOffsetM: number;
  matchNormalTolM: number;
  matchOrientationTolRad: number;
  minSpanOverlapFraction: number;
  hysteresisMarginM: number;
  minPenetrationM: number;
  immediatePenetrationM: number;
  confirmSamples: number;
  minCrossingIntervalMs: number;
  pendingTimeoutMs: number;
  portalCaptureDepthM: number;
  portalCaptureLateralMarginM: number;
  maxTelemetryGapMs: number;
  maxPlausibleSpeedMps: number;
  poseJumpMarginM: number;
  maxPoseJumpM: number;
  defaultBlockCooldownMs: number;
  maxPassages: number;
}>;

export const DEFAULT_PASSAGE_TRACKER_OPTIONS: ResolvedPassageTrackerOptions = {
  robotRadiusM: MAP_PARAMS.rRobot,
  passageClearanceM: 0.02,
  approachOffsetM: 0.25,
  matchNormalTolM: 0.28,
  matchOrientationTolRad: (25 * Math.PI) / 180,
  minSpanOverlapFraction: 0.35,
  hysteresisMarginM: 0.06,
  minPenetrationM: 0.12,
  immediatePenetrationM: 0.24,
  confirmSamples: 2,
  minCrossingIntervalMs: 300,
  pendingTimeoutMs: 4_000,
  portalCaptureDepthM: 1.2,
  portalCaptureLateralMarginM: 0.4,
  maxTelemetryGapMs: 1_500,
  maxPlausibleSpeedMps: 1.5,
  poseJumpMarginM: 0.12,
  maxPoseJumpM: 0.60,
  defaultBlockCooldownMs: 35_000,
  maxPassages: 64,
};

type Side = -1 | 1;

type PendingCrossing = {
  fromSide: Side;
  crossingPoint: Point2D;
  lateralOffsetM: number;
  crossedAtMs: number;
  farSamples: number;
  maxPenetrationM: number;
};

type PassageTrackState = {
  stableSide: Side | null;
  stableSideSinceMs: number;
  pending: PendingCrossing | null;
  lastConfirmedAtMs: number | null;
};

type PoseSample = Readonly<{
  pose: Point2D;
  tMs: number;
  epoch: number;
}>;

function dot2(ax: number, ay: number, bx: number, by: number): number {
  return ax * bx + ay * by;
}

function normalizeOrDefault(v: Point2D): Point2D {
  const len = Math.hypot(v.x, v.y);
  if (!Number.isFinite(len) || len <= 1e-6) return { x: 1, y: 0 };
  return { x: v.x / len, y: v.y / len };
}

/**
 * Canonicalizes normal orientation so observations from B->A and A->B yield
 * the exact same unit normal sign (positive x, or positive y when x ≈ 0).
 */
export function canonicalizeNormal(normal: Point2D): { normal: Point2D; tangent: Point2D; flipped: boolean } {
  const unit = normalizeOrDefault(normal);
  const flipped = unit.x < -1e-6 || (Math.abs(unit.x) <= 1e-6 && unit.y < 0);
  const canonical = flipped ? { x: -unit.x, y: -unit.y } : unit;
  return {
    normal: canonical,
    tangent: { x: -canonical.y, y: canonical.x },
    flipped,
  };
}

function defaultApproaches(center: Point2D, normal: Point2D, offsetM: number): {
  approachA: Point2D;
  approachB: Point2D;
} {
  return {
    approachA: { x: center.x - normal.x * offsetM, y: center.y - normal.y * offsetM },
    approachB: { x: center.x + normal.x * offsetM, y: center.y + normal.y * offsetM },
  };
}

/**
 * Pure, deterministic tracker for physical doorways/passages and geometric
 * plane-crossing detection independent of the active autonomy action.
 *
 * Multiple physical passages between the same pair of zones coexist under
 * distinct stable IDs.
 */
export class PassageTracker {
  readonly options: ResolvedPassageTrackerOptions;
  private readonly passages = new Map<number, Passage>();
  private readonly trackStates = new Map<number, PassageTrackState>();
  private currentEpoch: number;
  private nextPassageId = 1;
  private lastSample?: PoseSample;

  constructor(options: PassageTrackerOptions = {}, initialEpoch = 0) {
    this.options = { ...DEFAULT_PASSAGE_TRACKER_OPTIONS, ...options };
    this.currentEpoch = initialEpoch;
  }

  get epoch(): number {
    return this.currentEpoch;
  }

  reset(epoch = 0): void {
    this.passages.clear();
    this.trackStates.clear();
    this.currentEpoch = epoch;
    this.nextPassageId = 1;
    this.lastSample = undefined;
  }

  /**
   * Invalidates tracking state and active-epoch passage visibility on a frame/map reset.
   * Prevents cross-epoch crossing inference from old coordinates.
   */
  onEpochChange(newEpoch: number): void {
    if (newEpoch === this.currentEpoch) return;
    this.currentEpoch = newEpoch;
    this.lastSample = undefined;
    this.trackStates.clear();
  }

  /**
   * Registers or matches a physical passage in the current epoch.
   * Canonicalizes normal sign so observing a doorway from B->A matches the
   * existing passage (swapping A/B consistently) instead of duplicating it.
   */
  upsertPassage(input: PassageMatchInput): PassageUpsertResult {
    const epoch = input.epoch ?? this.currentEpoch;
    if (epoch !== this.currentEpoch) {
      this.onEpochChange(epoch);
    }

    const spanM = Math.max(0.05, Number.isFinite(input.spanM) ? input.spanM : 0.4);
    const inputNormal = normalizeOrDefault(input.normal);
    const match = this.findMatchingPassage(input.center, inputNormal, spanM, input.zoneA, input.zoneB, epoch);

    if (match) {
      const { passage, inverted } = match;
      const mappedA = inverted ? (input.zoneB ?? null) : (input.zoneA ?? null);
      const mappedB = inverted ? (input.zoneA ?? null) : (input.zoneB ?? null);

      if (passage.a === null && mappedA !== null) passage.a = mappedA;
      if (passage.b === null && mappedB !== null) passage.b = mappedB;

      // Gently refine geometry without letting a single noisy sample drag identity away.
      const blend = 0.25;
      passage.center = {
        x: passage.center.x * (1 - blend) + input.center.x * blend,
        y: passage.center.y * (1 - blend) + input.center.y * blend,
      };
      passage.spanM = passage.spanM * (1 - blend) + spanM * blend;

      const alignedNormal = inverted
        ? { x: -inputNormal.x, y: -inputNormal.y }
        : inputNormal;
      const blendedNormal = normalizeOrDefault({
        x: passage.normal.x * (1 - blend) + alignedNormal.x * blend,
        y: passage.normal.y * (1 - blend) + alignedNormal.y * blend,
      });
      passage.normal = blendedNormal;
      passage.tangent = { x: -blendedNormal.y, y: blendedNormal.x };

      const defaults = defaultApproaches(passage.center, passage.normal, this.options.approachOffsetM);
      const mappedApproachA = inverted ? input.approachB : input.approachA;
      const mappedApproachB = inverted ? input.approachA : input.approachB;
      passage.approachA = mappedApproachA ? { ...mappedApproachA } : defaults.approachA;
      passage.approachB = mappedApproachB ? { ...mappedApproachB } : defaults.approachB;
      passage.lastEvidenceMs = Math.max(passage.lastEvidenceMs, input.nowMs);

      if (input.positiveEvidence && passage.state === 'temporarilyBlocked') {
        this.reactivatePassage(passage.id, input.nowMs);
      }

      return { passage, created: false, flipped: inverted };
    }

    this.evictIfFull(epoch);
    const { normal, tangent, flipped } = canonicalizeNormal(inputNormal);
    const zoneA = flipped ? (input.zoneB ?? null) : (input.zoneA ?? null);
    const zoneB = flipped ? (input.zoneA ?? null) : (input.zoneB ?? null);
    const defaults = defaultApproaches(input.center, normal, this.options.approachOffsetM);
    const approachA = flipped
      ? (input.approachB ? { ...input.approachB } : defaults.approachA)
      : (input.approachA ? { ...input.approachA } : defaults.approachA);
    const approachB = flipped
      ? (input.approachA ? { ...input.approachA } : defaults.approachB)
      : (input.approachB ? { ...input.approachB } : defaults.approachB);

    const created: Passage = {
      id: this.nextPassageId++,
      epoch,
      a: zoneA,
      b: zoneB,
      center: { x: input.center.x, y: input.center.y },
      normal,
      tangent,
      spanM,
      approachA,
      approachB,
      state: 'candidate',
      traversalsAB: 0,
      traversalsBA: 0,
      lastEvidenceMs: input.nowMs,
      recentFailures: 0,
      cooldownUntilMs: 0,
      lastCrossedAtMs: null,
    };
    this.passages.set(created.id, created);
    if (this.lastSample && this.lastSample.epoch === epoch) {
      const { d, u } = this.projectPose(created, this.lastSample.pose);
      if (this.inLocalCaptureZone(created, d, u) && Math.abs(d) >= this.options.hysteresisMarginM) {
        const state = this.getOrCreateTrackState(created.id);
        state.stableSide = d < 0 ? -1 : 1;
        state.stableSideSinceMs = this.lastSample.tMs;
      }
    }
    return { passage: created, created: true, flipped };
  }

  linkPassageZones(passageId: number, zoneA: number | null, zoneB: number | null): boolean {
    const passage = this.passages.get(passageId);
    if (!passage || passage.epoch !== this.currentEpoch) return false;
    passage.a = zoneA;
    passage.b = zoneB;
    return true;
  }

  remapZoneId(fromZoneId: number, toZoneId: number): void {
    for (const passage of this.passages.values()) {
      if (passage.epoch !== this.currentEpoch) continue;
      if (passage.a === fromZoneId) passage.a = toZoneId;
      if (passage.b === fromZoneId) passage.b = toZoneId;
      if (passage.a !== null && passage.a === passage.b) {
        passage.state = 'rejected';
      }
    }
  }

  removeCandidatePassagesForZone(zoneId: number): void {
    for (const [id, passage] of this.passages) {
      if (passage.epoch !== this.currentEpoch) continue;
      if (
        (passage.a === zoneId || passage.b === zoneId) &&
        passage.state === 'candidate' &&
        passage.traversalsAB === 0 &&
        passage.traversalsBA === 0
      ) {
        this.passages.delete(id);
        this.trackStates.delete(id);
      }
    }
  }

  getPassage(passageId: number): Passage | undefined {
    const passage = this.passages.get(passageId);
    if (!passage || passage.epoch !== this.currentEpoch) return undefined;
    return passage;
  }

  getPassages(epoch = this.currentEpoch): readonly Passage[] {
    const list: Passage[] = [];
    for (const passage of this.passages.values()) {
      if (passage.epoch === epoch) list.push(passage);
    }
    return list;
  }

  getPassagesBetween(zoneA: number, zoneB: number, epoch = this.currentEpoch): readonly Passage[] {
    const list: Passage[] = [];
    for (const passage of this.passages.values()) {
      if (passage.epoch !== epoch || passage.state === 'rejected') continue;
      if ((passage.a === zoneA && passage.b === zoneB) || (passage.a === zoneB && passage.b === zoneA)) {
        list.push(passage);
      }
    }
    return list;
  }

  getPassagesForZone(zoneId: number, epoch = this.currentEpoch): readonly Passage[] {
    const list: Passage[] = [];
    for (const passage of this.passages.values()) {
      if (passage.epoch !== epoch || passage.state === 'rejected') continue;
      if (passage.a === zoneId || passage.b === zoneId) list.push(passage);
    }
    return list;
  }

  /**
   * Marks a passage temporarily blocked, incrementing failure count and applying
   * a bounded cooldown proportional to repeated failures.
   */
  markTemporarilyBlocked(passageId: number, nowMs: number, cooldownMs?: number): boolean {
    const passage = this.getPassage(passageId);
    if (!passage || passage.state === 'rejected') return false;
    passage.recentFailures += 1;
    passage.state = 'temporarilyBlocked';
    const baseCooldown = cooldownMs ?? this.options.defaultBlockCooldownMs;
    const multiplier = Math.min(3, passage.recentFailures);
    passage.cooldownUntilMs = nowMs + baseCooldown * multiplier;
    passage.lastEvidenceMs = Math.max(passage.lastEvidenceMs, nowMs);
    return true;
  }

  /**
   * Reactivates a temporarily blocked passage upon fresh positive evidence,
   * restoring its state from traversal history and clearing active block cooldown.
   */
  reactivatePassage(passageId: number, nowMs: number): boolean {
    const passage = this.getPassage(passageId);
    if (!passage || passage.state === 'rejected') return false;
    passage.cooldownUntilMs = 0;
    passage.recentFailures = 0;
    passage.lastEvidenceMs = Math.max(passage.lastEvidenceMs, nowMs);
    const totalTraversals = passage.traversalsAB + passage.traversalsBA;
    passage.state = totalTraversals >= 2 ? 'verified' : totalTraversals >= 1 ? 'traversed' : 'candidate';
    return true;
  }

  markRejected(passageId: number, nowMs: number): boolean {
    const passage = this.getPassage(passageId);
    if (!passage) return false;
    passage.state = 'rejected';
    passage.lastEvidenceMs = Math.max(passage.lastEvidenceMs, nowMs);
    this.trackStates.delete(passageId);
    return true;
  }

  isTemporarilyBlocked(passage: Passage, nowMs: number): boolean {
    return passage.state === 'temporarilyBlocked' && passage.cooldownUntilMs > nowMs;
  }

  /** Traversable half-span with robot radius + clearance applied exactly once. */
  traversableHalfSpanM(passage: Passage): number {
    return Math.max(0, passage.spanM / 2 - (this.options.robotRadiusM + this.options.passageClearanceM));
  }

  /**
   * Observes a robot pose sample and detects geometric plane crossings across
   * all active-epoch passages, independent of the currently executing action.
   */
  observePose(pose: Point2D, nowMs: number, epoch = this.currentEpoch): ObservePoseResult {
    const crossings: CrossingEvent[] = [];
    const ambiguous: CrossingEvent[] = [];

    const prev = this.lastSample;

    // 1. Epoch change: reject cross-epoch crossing inference and invalidate tracking.
    if (epoch !== this.currentEpoch || (prev && prev.epoch !== epoch)) {
      if (prev) {
        this.recordAmbiguousForActivePassages(prev.pose, pose, nowMs, epoch, 'epoch-change', ambiguous);
      }
      this.onEpochChange(epoch);
      this.lastSample = { pose: { x: pose.x, y: pose.y }, tMs: nowMs, epoch };
      this.seedStableSides(pose, nowMs);
      return { crossings, ambiguous };
    }

    if (!prev) {
      this.lastSample = { pose: { x: pose.x, y: pose.y }, tMs: nowMs, epoch };
      this.seedStableSides(pose, nowMs);
      return { crossings, ambiguous };
    }

    const dtMs = nowMs - prev.tMs;

    // 2. Telemetry time gap or non-monotonic timestamp.
    if (dtMs <= 0) {
      if (dtMs < 0) {
        this.recordAmbiguousForActivePassages(prev.pose, pose, nowMs, epoch, 'time-gap', ambiguous);
        this.trackStates.clear();
        this.lastSample = { pose: { x: pose.x, y: pose.y }, tMs: nowMs, epoch };
        this.seedStableSides(pose, nowMs);
      }
      return { crossings, ambiguous };
    }
    if (dtMs > this.options.maxTelemetryGapMs) {
      this.recordAmbiguousForActivePassages(prev.pose, pose, nowMs, epoch, 'time-gap', ambiguous);
      this.trackStates.clear();
      this.lastSample = { pose: { x: pose.x, y: pose.y }, tMs: nowMs, epoch };
      this.seedStableSides(pose, nowMs);
      return { crossings, ambiguous };
    }

    // 3. Physically impossible pose jump.
    const stepDist = Math.hypot(pose.x - prev.pose.x, pose.y - prev.pose.y);
    const maxAllowedStep = Math.min(
      this.options.maxPoseJumpM,
      (dtMs / 1000) * this.options.maxPlausibleSpeedMps + this.options.poseJumpMarginM,
    );
    if (!Number.isFinite(stepDist) || stepDist > maxAllowedStep) {
      this.recordAmbiguousForActivePassages(prev.pose, pose, nowMs, epoch, 'pose-jump', ambiguous);
      this.trackStates.clear();
      this.lastSample = { pose: { x: pose.x, y: pose.y }, tMs: nowMs, epoch };
      this.seedStableSides(pose, nowMs);
      return { crossings, ambiguous };
    }

    // 4. Normal continuous step: evaluate plane crossing per active passage.
    for (const passage of this.passages.values()) {
      if (passage.epoch !== this.currentEpoch || passage.state === 'rejected') continue;
      const event = this.stepPassageCrossing(passage, prev.pose, pose, nowMs);
      if (event) {
        if (event.ambiguous) ambiguous.push(event);
        else crossings.push(event);
      }
    }

    this.lastSample = { pose: { x: pose.x, y: pose.y }, tMs: nowMs, epoch };
    return { crossings, ambiguous };
  }

  // --- Internal helpers ---

  private getOrCreateTrackState(passageId: number): PassageTrackState {
    let state = this.trackStates.get(passageId);
    if (!state) {
      state = {
        stableSide: null,
        stableSideSinceMs: 0,
        pending: null,
        lastConfirmedAtMs: null,
      };
      this.trackStates.set(passageId, state);
    }
    return state;
  }

  private seedStableSides(pose: Point2D, nowMs: number): void {
    for (const passage of this.passages.values()) {
      if (passage.epoch !== this.currentEpoch || passage.state === 'rejected') continue;
      const { d, u } = this.projectPose(passage, pose);
      if (this.inLocalCaptureZone(passage, d, u) && Math.abs(d) >= this.options.hysteresisMarginM) {
        const state = this.getOrCreateTrackState(passage.id);
        state.stableSide = d < 0 ? -1 : 1;
        state.stableSideSinceMs = nowMs;
      }
    }
  }

  private projectPose(passage: Passage, pose: Point2D): { d: number; u: number } {
    const dx = pose.x - passage.center.x;
    const dy = pose.y - passage.center.y;
    return {
      d: dot2(dx, dy, passage.normal.x, passage.normal.y),
      u: dot2(dx, dy, passage.tangent.x, passage.tangent.y),
    };
  }

  private inLocalCaptureZone(passage: Passage, d: number, u: number): boolean {
    return (
      Math.abs(d) <= this.options.portalCaptureDepthM &&
      Math.abs(u) <= passage.spanM / 2 + this.options.portalCaptureLateralMarginM
    );
  }

  private stepPassageCrossing(
    passage: Passage,
    prevPose: Point2D,
    currPose: Point2D,
    nowMs: number,
  ): CrossingEvent | undefined {
    const track = this.getOrCreateTrackState(passage.id);
    const prevProj = this.projectPose(passage, prevPose);
    const currProj = this.projectPose(passage, currPose);
    const { d: dPrev, u: uPrev } = prevProj;
    const { d: dCurr, u: uCurr } = currProj;

    const halfSpan = this.traversableHalfSpanM(passage);
    const hysteresis = this.options.hysteresisMarginM;

    // Initialize stableSide if unknown and robot is clearly on one side inside local capture zone.
    if (track.stableSide === null) {
      if (this.inLocalCaptureZone(passage, dCurr, uCurr) && Math.abs(dCurr) >= hysteresis) {
        track.stableSide = dCurr < 0 ? -1 : 1;
        track.stableSideSinceMs = nowMs;
      }
      return undefined;
    }

    const fromSide = track.stableSide;
    const targetSide: Side = fromSide === -1 ? 1 : -1;

    // Check if the segment crossed the portal plane from fromSide into targetSide.
    if (!track.pending && dPrev * targetSide <= 0 && dCurr * targetSide > 0) {
      const denom = dCurr - dPrev;
      const alpha = Math.abs(denom) > 1e-9 ? Math.max(0, Math.min(1, -dPrev / denom)) : 0.5;
      const crossingPoint: Point2D = {
        x: prevPose.x + alpha * (currPose.x - prevPose.x),
        y: prevPose.y + alpha * (currPose.y - prevPose.y),
      };
      const uCross = uPrev + alpha * (uCurr - uPrev);

      if (Math.abs(uCross) <= halfSpan) {
        track.pending = {
          fromSide,
          crossingPoint,
          lateralOffsetM: uCross,
          crossedAtMs: nowMs,
          farSamples: 0,
          maxPenetrationM: 0,
        };
      } else {
        // Crossed the extended plane outside the doorway span (e.g. walked around via another door).
        track.stableSide = null;
        track.pending = null;
        if (this.inLocalCaptureZone(passage, dCurr, uCurr) && Math.abs(dCurr) >= hysteresis) {
          track.stableSide = targetSide;
          track.stableSideSinceMs = nowMs;
        }
        return undefined;
      }
    }

    // Evaluate any active pending crossing.
    if (track.pending) {
      const pending = track.pending;
      const pTargetSide: Side = pending.fromSide === -1 ? 1 : -1;
      const farDepth = dCurr * pTargetSide;

      // Returned cleanly to origin side before confirming -> oscillation cancelled.
      if (dCurr * pending.fromSide >= hysteresis) {
        track.pending = null;
        return undefined;
      }

      // Stale pending crossing lingering in threshold band -> cancel.
      if (nowMs - pending.crossedAtMs > this.options.pendingTimeoutMs) {
        track.pending = null;
        return undefined;
      }

      if (farDepth >= this.options.minPenetrationM) {
        pending.farSamples += 1;
        pending.maxPenetrationM = Math.max(pending.maxPenetrationM, farDepth);

        const enoughConfirmation =
          pending.farSamples >= this.options.confirmSamples ||
          farDepth >= this.options.immediatePenetrationM;
        const intervalOk =
          track.lastConfirmedAtMs === null ||
          nowMs - track.lastConfirmedAtMs >= this.options.minCrossingIntervalMs;

        if (enoughConfirmation && intervalOk) {
          const direction: CrossingDirection = pending.fromSide === -1 ? 'AtoB' : 'BtoA';
          const fromZone = direction === 'AtoB' ? passage.a : passage.b;
          const toZone = direction === 'AtoB' ? passage.b : passage.a;

          if (direction === 'AtoB') passage.traversalsAB += 1;
          else passage.traversalsBA += 1;

          passage.lastEvidenceMs = Math.max(passage.lastEvidenceMs, nowMs);
          passage.lastCrossedAtMs = nowMs;
          passage.cooldownUntilMs = 0;
          passage.recentFailures = 0;

          const total = passage.traversalsAB + passage.traversalsBA;
          passage.state = total >= 2 ? 'verified' : 'traversed';

          track.stableSide = pTargetSide;
          track.stableSideSinceMs = nowMs;
          track.lastConfirmedAtMs = nowMs;
          track.pending = null;

          return {
            passageId: passage.id,
            epoch: passage.epoch,
            direction,
            fromZone,
            toZone,
            crossingPoint: pending.crossingPoint,
            lateralOffsetM: pending.lateralOffsetM,
            penetrationM: pending.maxPenetrationM,
            tMs: nowMs,
            ambiguous: false,
          };
        }
      } else if (farDepth <= 0) {
        // Dipped back across 0 while oscillating: reset far sample streak so a single noisy bounce cannot confirm.
        pending.farSamples = 0;
      }
      return undefined;
    }

    // If not pending and robot drifted far away outside the capture zone on the opposite side,
    // allow re-seeding when approaching from that side later.
    if (dCurr * targetSide >= hysteresis && this.inLocalCaptureZone(passage, dCurr, uCurr)) {
      if (dPrev * targetSide > 0) {
        track.stableSide = targetSide;
        track.stableSideSinceMs = nowMs;
      }
    }

    return undefined;
  }

  private recordAmbiguousForActivePassages(
    prevPose: Point2D,
    currPose: Point2D,
    nowMs: number,
    epoch: number,
    reason: CrossingAmbiguityReason,
    out: CrossingEvent[],
  ): void {
    for (const passage of this.passages.values()) {
      if (passage.epoch !== this.currentEpoch || passage.state === 'rejected') continue;
      const track = this.trackStates.get(passage.id);
      const prevProj = this.projectPose(passage, prevPose);
      const currProj = this.projectPose(passage, currPose);
      const sideFlipped = prevProj.d * currProj.d < 0;
      if (!sideFlipped && !track?.pending) continue;

      const direction: CrossingDirection = prevProj.d <= 0 ? 'AtoB' : 'BtoA';
      out.push({
        passageId: passage.id,
        epoch,
        direction,
        fromZone: direction === 'AtoB' ? passage.a : passage.b,
        toZone: direction === 'AtoB' ? passage.b : passage.a,
        crossingPoint: { x: passage.center.x, y: passage.center.y },
        lateralOffsetM: currProj.u,
        penetrationM: Math.abs(currProj.d),
        tMs: nowMs,
        ambiguous: true,
        reason,
      });
    }
  }

  private findMatchingPassage(
    center: Point2D,
    unitNormal: Point2D,
    spanM: number,
    zoneA: number | null | undefined,
    zoneB: number | null | undefined,
    epoch: number,
  ): { passage: Passage; inverted: boolean } | undefined {
    const cosTol = Math.cos(this.options.matchOrientationTolRad);
    let best: { passage: Passage; inverted: boolean; score: number } | undefined;

    for (const passage of this.passages.values()) {
      if (passage.epoch !== epoch || passage.state === 'rejected') continue;

      const dot = dot2(unitNormal.x, unitNormal.y, passage.normal.x, passage.normal.y);
      if (Math.abs(dot) < cosTol) continue;

      const inverted = dot < 0;
      const dx = center.x - passage.center.x;
      const dy = center.y - passage.center.y;
      const normalDist = Math.abs(dot2(dx, dy, passage.normal.x, passage.normal.y));
      if (normalDist > this.options.matchNormalTolM) continue;

      const tangentShift = dot2(dx, dy, passage.tangent.x, passage.tangent.y);
      const halfExisting = passage.spanM / 2;
      const halfIncoming = spanM / 2;
      const overlap =
        Math.min(halfExisting, tangentShift + halfIncoming) -
        Math.max(-halfExisting, tangentShift - halfIncoming);
      const minRequiredOverlap = this.options.minSpanOverlapFraction * Math.min(passage.spanM, spanM);
      if (overlap < minRequiredOverlap) continue;

      // Side coherence: reject if both sides are explicitly known and contradict both existing sides.
      const mappedA = inverted ? (zoneB ?? null) : (zoneA ?? null);
      const mappedB = inverted ? (zoneA ?? null) : (zoneB ?? null);
      const conflictA = mappedA !== null && passage.a !== null && mappedA !== passage.a;
      const conflictB = mappedB !== null && passage.b !== null && mappedB !== passage.b;
      if (conflictA && conflictB) continue;

      const score = normalDist + Math.abs(tangentShift) * 0.5;
      if (!best || score < best.score || (score === best.score && passage.id < best.passage.id)) {
        best = { passage, inverted, score };
      }
    }

    return best ? { passage: best.passage, inverted: best.inverted } : undefined;
  }

  private evictIfFull(epoch: number): void {
    let count = 0;
    let oldestCandidate: Passage | undefined;
    for (const passage of this.passages.values()) {
      if (passage.epoch !== epoch) continue;
      count += 1;
      if (
        (passage.state === 'rejected' || (passage.state === 'candidate' && passage.traversalsAB + passage.traversalsBA === 0)) &&
        (!oldestCandidate ||
          passage.lastEvidenceMs < oldestCandidate.lastEvidenceMs ||
          (passage.lastEvidenceMs === oldestCandidate.lastEvidenceMs && passage.id < oldestCandidate.id))
      ) {
        oldestCandidate = passage;
      }
    }
    if (count >= this.options.maxPassages && oldestCandidate) {
      this.passages.delete(oldestCandidate.id);
      this.trackStates.delete(oldestCandidate.id);
    }
  }
}
