import { wrapRad } from '../../shared/angles';
import { createRng, type Rng } from '../../shared/rng';
import { ChunkedGrid, type ChunkKey, type MapSnapshot } from '../map/ChunkedGrid';
import type { Point, Pose } from '../map/params';
import { contactPoint, discCells, hasOccupiedWithin, markHitAheadOfTangent, newDiscCells } from '../map/raster';
import { clampScale, gaussian, sampleMotion, type MotionDelta } from './motion';
import { collisionLogLik, freeSpaceLogLik } from './observations';
import { HOME, SLAM_PARAMS, type Particle, type SlamEvent, type SlamOutput, type SlamParams, type SlamStepInput } from './params';
import { normalizeWeights, systematicResample } from './resample';
import { maybeAddWallSegment } from './segments';
import { poseStatistics, sampleParticles } from './statistics';

type RecentMotion = { dx: number; dy: number; start: number; end: number };
type HitReport = { contact: Point; kind: 'KnownObstacleHit' | 'NewObstacle' | null };
export type MapExportCache = Readonly<{ sourceParticleId: number | null; revisions: ReadonlyMap<ChunkKey, number> }>;

export class ParticleFilter {
  readonly params: SlamParams;
  private readonly rng: Rng;
  private particles: Particle[];
  private best: Particle;
  private nextId: number;
  private current: SlamOutput;
  private lastOdometry?: { pose: Pose; time: number };
  private readonly recent: RecentMotion[] = [];
  private lastCollisionAt = -Infinity;
  private lowLikSince?: number;
  private lastLowLikAt?: number;
  private lost = false;

  /** With a loaded room map (doc 07 §10), every particle starts at home sharing it copy-on-write. */
  constructor(seed: number, params?: Partial<SlamParams>, initialGrid?: ChunkedGrid) {
    this.params = { ...SLAM_PARAMS, ...params };
    const { N, res, lMin, lMax, initScaleStd } = this.params;
    if (!Number.isInteger(N) || N < 1) throw new RangeError('SLAM particle count must be a positive integer');
    this.rng = createRng(seed);
    this.particles = Array.from({ length: N }, (_, i) => ({
      id: i + 1,
      pose: HOME,
      scale: clampScale(1 + gaussian(this.rng) * initScaleStd, this.params),
      logWeight: 0,
      map: initialGrid?.cloneForOwner(i + 1) ?? new ChunkedGrid(i + 1, res, lMin, lMax),
    }));
    this.best = this.particles[0]!;
    this.nextId = N + 1;
    this.current = this.makeOutput(this.uniformWeights(), [], undefined);
  }

  get bestGrid(): ChunkedGrid {
    return this.best.map;
  }

  get output(): SlamOutput {
    return this.current;
  }

  exportMapSnapshot(cache?: MapExportCache, forceFullRefresh = false): MapSnapshot {
    const grid = this.bestGrid;
    const fullRefresh = forceFullRefresh || !cache || cache.sourceParticleId !== this.best.id ||
      !grid.canIncrementFrom(cache.revisions);
    return grid.exportSnapshot(cache?.revisions, fullRefresh);
  }

  reanchor(nowMs: number): SlamOutput {
    return this.step({ nowMs, reanchor: true });
  }

  step(input: SlamStepInput): SlamOutput {
    const { nowMs } = input;
    const { N, res, rRobot, lFree, tauOcc, tauFree, knownHitRadius, lowLikelihoodThreshold } = this.params;
    const { motion, slip, oldest } = this.updateOdometry(input);
    const hits = input.collisions?.filter(c => !c.duringAnimation) ?? [];
    const phi = hits.length ? this.impactDirection(oldest) : 0;
    const events: SlamEvent[] = [];
    const hitReports = hits.length ? new Map<number, HitReport>() : undefined;
    let observedFree = false;
    let freeLikelihoodSum = 0;
    let hitLikelihoodSum = 0;

    for (const p of this.particles) {
      const prev = p.pose;
      if (motion) ({ pose: p.pose, scale: p.scale } = sampleMotion(p, motion, slip, this.params, this.rng));
      const newCells = newDiscCells(prev, p.pose, rRobot, res);
      observedFree ||= newCells.length > 0;
      const freeLogLik = freeSpaceLogLik(p.map, newCells, this.params);
      freeLikelihoodSum += Math.exp(freeLogLik);
      p.logWeight += freeLogLik;

      // All hits in this tick use the same pose and the same pre-update map.
      const contact = hits.length ? contactPoint(p.pose, phi, this.params) : undefined;
      if (contact) {
        const hitLogLik = collisionLogLik(p.map, contact, this.params);
        hitLikelihoodSum += Math.exp(hitLogLik);
        p.logWeight += hits.length * hitLogLik;
        const known = hasOccupiedWithin(p.map, contact.x, contact.y, knownHitRadius, tauOcc);
        const contactL = p.map.get(Math.floor(contact.x / res), Math.floor(contact.y / res));
        const kind = known ? 'KnownObstacleHit' : contactL >= tauFree ? 'NewObstacle' : null;
        hitReports!.set(p.id, { contact, kind });
      }

      for (const [i, j] of newCells) p.map.add(i, j, lFree);
      if (!contact) continue;
      const footprint = discCells(p.pose.x, p.pose.y, rRobot, res);
      for (const hit of hits) {
        for (const [i, j] of footprint) p.map.add(i, j, lFree);
        markHitAheadOfTangent(p.map, p.pose, phi, this.params);
        maybeAddWallSegment(p, contact, hit, this.params);
      }
    }
    if (hits.length) this.lastCollisionAt = nowMs;
    if (input.reanchor) this.reanchorParticles(input.odometry !== undefined);

    const { weights, nEff } = normalizeWeights(this.particles);
    const bestIndex = this.particles.indexOf(this.best);
    const topIndex = bestWeightIndex(weights);
    if (bestIndex < 0 || weights[topIndex]! > this.params.hysteresis * weights[bestIndex]!) {
      this.best = this.particles[topIndex]!;
    }
    let outputWeights = weights;
    let resampled: SlamEvent | undefined;
    if (nEff < N * this.params.resampleFraction) {
      resampled = this.resample(weights, nEff, nowMs);
      outputWeights = this.uniformWeights();
    }

    const report = hitReports?.get(this.best.id);
    if (report?.kind) {
      for (let i = 0; i < hits.length; i++) {
        events.push({ kind: report.kind, ...report.contact, t: nowMs });
      }
    }
    if (input.reanchor) events.push({ kind: 'Reanchored', t: nowMs });
    if (resampled) events.push(resampled);

    // No observations at rest neither start nor confirm a low-likelihood interval.
    const observed = !input.reanchor && (observedFree || hits.length > 0);
    const lowLikelihood = observed
      ? (observedFree && freeLikelihoodSum / N < lowLikelihoodThreshold) ||
        (hits.length > 0 && hitLikelihoodSum / N < lowLikelihoodThreshold)
      : undefined;
    this.current = this.makeOutput(outputWeights, events, nowMs, lowLikelihood);
    return this.current;
  }

  private updateOdometry({ nowMs, odometry, commandedSpeedMps }: SlamStepInput): {
    motion?: MotionDelta; slip: number; oldest: number;
  } {
    const { recentMotionWindowMs, postCollisionSlipMs, slipSpeedMismatchMps, kSlip } = this.params;
    const oldest = nowMs - recentMotionWindowMs;
    let motion: MotionDelta | undefined;
    let speed = odometry?.speedMps;
    if (odometry) {
      const { x, y, theta } = odometry;
      if (this.lastOdometry) {
        const { pose: prev, time: start } = this.lastOdometry;
        const dx = x - prev.x;
        const dy = y - prev.y;
        motion = { dx, dy, thetaOdoPrev: prev.theta, dTheta: wrapRad(theta - prev.theta) };
        if (dx !== 0 || dy !== 0) this.recent.push({ dx, dy, start, end: nowMs });
        if (speed === undefined && nowMs > start) speed = Math.hypot(dx, dy) * 1000 / (nowMs - start);
      }
      this.lastOdometry = { pose: { x, y, theta }, time: nowMs };
    }

    while (this.recent[0] && this.recent[0].end <= oldest) this.recent.shift();
    const speedMismatch = speed !== undefined && commandedSpeedMps !== undefined &&
      Math.abs(Math.abs(speed) - Math.abs(commandedSpeedMps)) > slipSpeedMismatchMps;
    const slip = speedMismatch || nowMs - this.lastCollisionAt < postCollisionSlipMs ? kSlip : 1;
    return { motion, slip, oldest };
  }

  private impactDirection(oldest: number): number {
    let dx = 0;
    let dy = 0;
    for (const { dx: x, dy: y, start, end } of this.recent) {
      const fraction = start < oldest ? (end - oldest) / (end - start) : 1;
      dx += x * fraction;
      dy += y * fraction;
    }
    return dx === 0 && dy === 0 ? 0 : wrapRad(Math.atan2(dy, dx) - this.lastOdometry!.pose.theta);
  }

  private reanchorParticles(hasOdometry: boolean): void {
    const { reanchorPosStdM, reanchorAngStdRad } = this.params;
    for (const p of this.particles) {
      p.pose = {
        x: HOME.x + reanchorPosStdM * gaussian(this.rng),
        y: HOME.y + reanchorPosStdM * gaussian(this.rng),
        theta: wrapRad(HOME.theta + reanchorAngStdRad * gaussian(this.rng)),
      };
      p.wallTrace = undefined;
    }
    if (!hasOdometry) this.lastOdometry = undefined;
    this.recent.length = 0;
    this.lastCollisionAt = -Infinity;
    this.lowLikSince = undefined;
    this.lastLowLikAt = undefined;
  }

  private resample(weights: readonly number[], nEff: number, t: number): SlamEvent {
    const result = systematicResample(this.particles, weights, this.nextId, this.params, this.rng);
    if (!result.parentIds.includes(this.best.id)) {
      const survived = new Set(result.parentIds);
      const bestSurvivor = bestWeightIndex(weights, i => survived.has(this.particles[i]!.id));
      // Resampling retains the first child with the original parent's id.
      this.best = this.particles[bestSurvivor]!;
    }
    this.particles = result.particles;
    this.nextId = result.nextId;
    return { kind: 'Resampled', nEff, distinctAncestors: result.distinctAncestors, t };
  }

  private uniformWeights(): number[] {
    return this.particles.map(() => 1 / this.particles.length);
  }

  private makeOutput(
    weights: readonly number[], events: SlamEvent[], nowMs: number | undefined, lowLikelihood?: boolean,
  ): SlamOutput {
    const { meanPose, spread } = poseStatistics(this.particles, weights);
    if (nowMs !== undefined) this.updateLocalization(spread.posM, nowMs, lowLikelihood, events);
    return {
      bestParticleId: this.best.id,
      bestPose: this.best.pose,
      meanPose,
      spread,
      confidence: this.lost ? 0 : spread.posM === 0 ? 1 : Math.max(0, 1 - spread.posM / this.params.lostSpreadPosM),
      particles: sampleParticles(this.particles, weights, this.params.maxSubsampledParticles),
      events,
    };
  }

  private updateLocalization(posM: number, t: number, lowLikelihood: boolean | undefined, events: SlamEvent[]): void {
    if (this.lowLikSince !== undefined && this.lastLowLikAt !== undefined &&
        t - this.lastLowLikAt > this.params.lowLikMaxGapMs) {
      this.lowLikSince = undefined;
      this.lastLowLikAt = undefined;
    }
    if (lowLikelihood === true) {
      this.lowLikSince ??= t;
      this.lastLowLikAt = t;
    } else if (lowLikelihood === false) {
      this.lowLikSince = undefined;
      this.lastLowLikAt = undefined;
    }
    const sustainedLow = this.lowLikSince !== undefined && t - this.lowLikSince >= this.params.lostLowLikMs;
    if (!this.lost && (posM > this.params.lostSpreadPosM || (lowLikelihood === true && sustainedLow))) {
      this.lost = true;
      events.push({ kind: 'Lost', t });
    } else if (this.lost && posM < this.params.relocalizedSpreadPosM && !sustainedLow) {
      this.lost = false;
      this.lowLikSince = undefined;
      this.lastLowLikAt = undefined;
      events.push({ kind: 'Relocalized', t });
    }
  }
}

function bestWeightIndex(weights: readonly number[], eligible?: (index: number) => boolean): number {
  let best = -1;
  for (const [i, weight] of weights.entries()) {
    if ((!eligible || eligible(i)) && (best < 0 || weight > weights[best]!)) best = i;
  }
  return best;
}
