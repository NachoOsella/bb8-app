import { wrapRad } from '../../shared/angles';
import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import { CHUNK_SIZE, type ChunkedGrid } from '../map/ChunkedGrid';
import { MAP_PARAMS } from '../map/params';
import { PLANNING_PARAMS, type Waypoint } from '../planning';
import { distance } from '../behaviors/motion';
import type { ContactRecord, SessionMemory } from './SessionMemory';
import {
  clamp01, PHASE10_PARAMS, type Phase10HypothesisCounts, type Phase10HypothesisGeometry, type Phase10Params,
} from './types';

export type WallSegmentHypothesis = {
  readonly id: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Outward unit normal (points from free space into wall, matching contact impactDirRad). */
  nx: number;
  ny: number;
  normalRad: number;
  lengthM: number;
  supportCount: number;
  confidence: number;
  lastSeenMs: number;
  /** Optional robust normal residual RMS (m) from weighted orthogonal PCA fit. */
  residualRmsM?: number;
};

export type CornerHypothesis = {
  readonly id: number;
  x: number;
  y: number;
  /** Angle pointing into free space along the corner bisector (rad). */
  bisectorRad: number;
  confirmed: boolean;
  touches: number;
  confidence: number;
  segmentA: number;
  segmentB: number;
};

export type WallGapHypothesis = {
  readonly id: number;
  x: number;
  y: number;
  normalRad: number;
  widthM: number;
  segmentA: number;
  segmentB: number;
  confidence: number;
};

export type OpeningHypothesis = {
  readonly id: number;
  /** Midpoint of the opening between endpoints. */
  x: number;
  y: number;
  /** Target point slightly beyond the opening into the unexplored side. */
  throughPoint: Waypoint;
  widthM: number;
  traversed: boolean;
  confidence: number;
  /** Conservative [minWidthM, maxWidthM] interval accounting for endpoint uncertainty. */
  spanIntervalM?: readonly [number, number];
  /** Total supporting contacts across the framing wall segment(s). */
  supportingContactCount?: number;
};

export type IsolatedObstacleHypothesis = {
  readonly id: number;
  x: number;
  y: number;
  radiusM: number;
  cellCount: number;
  unknownNeighborCount: number;
  inspected: boolean;
  /** Radial RMS spread (m) of occupied cells around center. */
  spreadM?: number;
  /** Unit-circle bearings (rad) around the obstacle with verified free passable clearance. */
  passableDirectionsRad?: readonly number[];
  /** Number of supporting contacts near this compact obstacle. */
  supportingContactCount?: number;
};

/**
 * Pure, deterministic, bounded structural hypothesis inference for Phase 10.
 *
 * CRITICAL INVARIANT:
 * - Reads `ChunkedGrid` and `SessionMemory` contacts in read-only fashion.
 * - NEVER modifies `ChunkedGrid` or `CostMap` and NEVER blocks A* routes.
 * - Hypotheses are advisory targets for exploration, corner confirmation, gap bridging,
 *   opening investigation, obstacle inspection, and reliable reference creation.
 */
export class StructureHypotheses {
  private walls: WallSegmentHypothesis[] = [];
  private corners: CornerHypothesis[] = [];
  private gaps: WallGapHypothesis[] = [];
  private openings: OpeningHypothesis[] = [];
  private obstacles: IsolatedObstacleHypothesis[] = [];
  private traversedOpenings: Waypoint[] = [];
  private inspectedObstacles: Waypoint[] = [];
  private confirmedCorners: Waypoint[] = [];
  private coverageProgressValue = 0;
  private freeCellCount = 0;
  private occupiedCellCount = 0;
  private nextId = 1;
  private revisionValue = 0;

  constructor(readonly params: Phase10Params = PHASE10_PARAMS) {}

  reset(): void {
    this.walls = [];
    this.corners = [];
    this.gaps = [];
    this.openings = [];
    this.obstacles = [];
    this.traversedOpenings = [];
    this.inspectedObstacles = [];
    this.confirmedCorners = [];
    this.coverageProgressValue = 0;
    this.freeCellCount = 0;
    this.occupiedCellCount = 0;
    this.nextId = 1;
    this.revisionValue++;
  }

  /** Bumps on every change (sync, marks, reset); consumers rebuild derived views only when it moves. */
  get revision(): number {
    return this.revisionValue;
  }

  /** Re-infers structural hypotheses deterministically from contacts and read-only grid. */
  sync(grid: ChunkedGrid, memory: SessionMemory, frontiers: readonly Waypoint[], nowMs: number): void {
    this.inferWallsFromContacts(memory.recentContacts, grid, memory);
    this.inferCorners(memory, nowMs);
    this.inferGapsAndOpenings(grid, memory);
    this.inferIsolatedObstacles(grid, memory);
    this.updateCoverageProgress(grid, frontiers, memory);
    this.promoteReliableWallReferences(memory, nowMs);
    this.revisionValue++;
  }

  markOpeningTraversed(point: Waypoint): void {
    this.revisionValue++;
    if (!this.traversedOpenings.some(p => distance(p, point) <= 0.35)) {
      this.traversedOpenings.push({ x: point.x, y: point.y });
      if (this.traversedOpenings.length > this.params.maxOpenings * 2) this.traversedOpenings.shift();
    }
    for (const o of this.openings) {
      if (distance(o, point) <= 0.40) o.traversed = true;
    }
  }

  markCornerConfirmed(point: Waypoint): void {
    this.revisionValue++;
    if (!this.confirmedCorners.some(p => distance(p, point) <= 0.30)) {
      this.confirmedCorners.push({ x: point.x, y: point.y });
      if (this.confirmedCorners.length > this.params.maxCorners * 2) this.confirmedCorners.shift();
    }
    for (const c of this.corners) {
      if (distance(c, point) <= 0.30) c.confirmed = true;
    }
  }

  markObstacleInspected(point: Waypoint): void {
    this.revisionValue++;
    if (!this.inspectedObstacles.some(p => distance(p, point) <= 0.35)) {
      this.inspectedObstacles.push({ x: point.x, y: point.y });
      if (this.inspectedObstacles.length > this.params.maxIsolatedObstacles * 2) this.inspectedObstacles.shift();
    }
    for (const obs of this.obstacles) {
      if (distance(obs, point) <= 0.35) obs.inspected = true;
    }
  }

  get wallSegments(): readonly WallSegmentHypothesis[] {
    return this.walls;
  }

  get cornerHypotheses(): readonly CornerHypothesis[] {
    return this.corners;
  }

  get wallGaps(): readonly WallGapHypothesis[] {
    return this.gaps;
  }

  get openingHypotheses(): readonly OpeningHypothesis[] {
    return this.openings;
  }

  get isolatedObstacles(): readonly IsolatedObstacleHypothesis[] {
    return this.obstacles;
  }

  get coverageProgress(): number {
    return this.coverageProgressValue;
  }

  /**
   * Flat geometry for the HUD hypothesis layer (13B). Allocates; call only when `revision` moved.
   * Openings and gaps become threshold segments across the passage, perpendicular to it.
   */
  buildGeometry(): Phase10HypothesisGeometry {
    const walls = new Float32Array(this.walls.length * 5);
    this.walls.forEach((w, i) => walls.set([w.x0, w.y0, w.x1, w.y1, w.confidence], i * 5));
    const openings = new Float32Array(this.openings.length * 5);
    this.openings.forEach((o, i) => {
      const dx = o.throughPoint.x - o.x;
      const dy = o.throughPoint.y - o.y;
      const len = Math.hypot(dx, dy) || 1;
      // Threshold runs across the way through.
      const tx = -dy / len * o.widthM / 2;
      const ty = dx / len * o.widthM / 2;
      openings.set([o.x - tx, o.y - ty, o.x + tx, o.y + ty, o.traversed ? 1 : 0], i * 5);
    });
    const gaps = new Float32Array(this.gaps.length * 4);
    this.gaps.forEach((g, i) => {
      // Along the wall: perpendicular to its normal.
      const tx = -Math.sin(g.normalRad) * g.widthM / 2;
      const ty = Math.cos(g.normalRad) * g.widthM / 2;
      gaps.set([g.x - tx, g.y - ty, g.x + tx, g.y + ty], i * 4);
    });
    return { revision: this.revisionValue, walls, openings, gaps };
  }

  get counts(): Phase10HypothesisCounts {
    return {
      walls: this.walls.length,
      corners: this.corners.length,
      openings: this.openings.filter(o => !o.traversed).length,
      gaps: this.gaps.length,
      obstacles: this.obstacles.filter(o => !o.inspected).length,
    };
  }

  // --- Wall segments from aligned spaced contacts (weighted orthogonal PCA + robust IRLS) ---

  private inferWallsFromContacts(
    contacts: readonly ContactRecord[],
    grid: ChunkedGrid,
    memory: SessionMemory,
  ): void {
    type Cluster = {
      contacts: ContactRecord[];
      mx: number;
      my: number;
      nx: number;
      ny: number;
      tx: number;
      ty: number;
      normalRad: number;
      sMin: number;
      sMax: number;
      lastSeenMs: number;
      residualRmsM: number;
    };
    const clusters: Cluster[] = [];
    const { wallLinkMaxM, wallNormalTolRad, wallLineLateralTolM, maxWallSegments } = this.params;

    for (const contact of contacts) {
      if (!contact.consistent) continue;
      const nx = Math.cos(contact.impactDirRad);
      const ny = Math.sin(contact.impactDirRad);
      // Tangent vector t = (-ny, nx)
      let best: Cluster | undefined;
      let bestErr = Infinity;
      for (const c of clusters) {
        const angDiff = Math.abs(wrapRad(contact.impactDirRad - c.normalRad));
        if (angDiff > wallNormalTolRad) continue;
        const lateralErr = Math.abs((contact.x - c.mx) * c.nx + (contact.y - c.my) * c.ny);
        if (lateralErr > wallLineLateralTolM) continue;
        const s = (contact.x - c.mx) * c.tx + (contact.y - c.my) * c.ty;
        const gapAlong = s < c.sMin ? c.sMin - s : s > c.sMax ? s - c.sMax : 0;
        if (gapAlong > wallLinkMaxM) continue;
        if (gapAlong >= 2 * grid.res) {
          const nearS = s < c.sMin ? c.sMin : c.sMax;
          const nearPt: Waypoint = { x: c.mx + nearS * c.tx, y: c.my + nearS * c.ty };
          const projPt: Waypoint = { x: c.mx + s * c.tx, y: c.my + s * c.ty };
          if (this.hasTraversedSpaceAcrossGap(grid, nearPt, projPt, c.nx, c.ny, memory)) {
            continue;
          }
        }
        const err = lateralErr + 0.1 * gapAlong;
        if (err < bestErr) {
          bestErr = err;
          best = c;
        }
      }
      if (best) {
        best.contacts.push(contact);
        best.lastSeenMs = Math.max(best.lastSeenMs, contact.tMs);
        this.refitClusterPca(best);
      } else {
        clusters.push({
          contacts: [contact],
          mx: contact.x,
          my: contact.y,
          nx,
          ny,
          tx: -ny,
          ty: nx,
          normalRad: contact.impactDirRad,
          sMin: 0,
          sMax: 0,
          lastSeenMs: contact.tMs,
          residualRmsM: 0,
        });
      }
    }

    // Bounded collinear cluster merge pass: merges out-of-order segments on the same wall ONLY when
    // no observed free/traversed space crosses the gap between them (preserves doorway discontinuities).
    for (let pass = 0; pass < clusters.length; pass++) {
      let merged = false;
      for (let i = 0; i < clusters.length && !merged; i++) {
        const a = clusters[i]!;
        for (let j = i + 1; j < clusters.length; j++) {
          const b = clusters[j]!;
          if (Math.abs(wrapRad(a.normalRad - b.normalRad)) > wallNormalTolRad) continue;
          const latAB = Math.abs((b.mx - a.mx) * a.nx + (b.my - a.my) * a.ny);
          const latBA = Math.abs((a.mx - b.mx) * b.nx + (a.my - b.my) * b.ny);
          if (Math.max(latAB, latBA) > wallLineLateralTolM) continue;

          const b0x = b.mx + b.sMin * b.tx;
          const b0y = b.my + b.sMin * b.ty;
          const b1x = b.mx + b.sMax * b.tx;
          const b1y = b.my + b.sMax * b.ty;
          const sb0 = (b0x - a.mx) * a.tx + (b0y - a.my) * a.ty;
          const sb1 = (b1x - a.mx) * a.tx + (b1y - a.my) * a.ty;
          const bMin = Math.min(sb0, sb1);
          const bMax = Math.max(sb0, sb1);

          let gapAlong = 0;
          let pA: Waypoint | undefined;
          let pB: Waypoint | undefined;
          if (bMax < a.sMin) {
            gapAlong = a.sMin - bMax;
            pA = { x: a.mx + a.sMin * a.tx, y: a.my + a.sMin * a.ty };
            pB = { x: a.mx + bMax * a.tx, y: a.my + bMax * a.ty };
          } else if (bMin > a.sMax) {
            gapAlong = bMin - a.sMax;
            pA = { x: a.mx + a.sMax * a.tx, y: a.my + a.sMax * a.ty };
            pB = { x: a.mx + bMin * a.tx, y: a.my + bMin * a.ty };
          }
          if (gapAlong > wallLinkMaxM) continue;
          if (gapAlong >= 2 * grid.res && pA && pB &&
              this.hasTraversedSpaceAcrossGap(grid, pA, pB, a.nx, a.ny, memory)) {
            continue;
          }

          for (const contact of b.contacts) a.contacts.push(contact);
          a.lastSeenMs = Math.max(a.lastSeenMs, b.lastSeenMs);
          this.refitClusterPca(a);
          clusters.splice(j, 1);
          merged = true;
          break;
        }
      }
      if (!merged) break;
    }

    // Keep segments with >= 2 spaced contacts and length >= wallLinkMinM
    const segments: WallSegmentHypothesis[] = [];
    for (const c of clusters) {
      const lengthM = c.sMax - c.sMin;
      if (c.contacts.length < 2 || lengthM < this.params.wallLinkMinM) continue;
      const x0 = c.mx + c.sMin * c.tx;
      const y0 = c.my + c.sMin * c.ty;
      const x1 = c.mx + c.sMax * c.tx;
      const y1 = c.my + c.sMax * c.ty;
      segments.push({
        id: this.nextId++,
        x0, y0, x1, y1,
        nx: c.nx, ny: c.ny, normalRad: c.normalRad,
        lengthM,
        supportCount: c.contacts.length,
        confidence: clamp01(0.35 + 0.15 * c.contacts.length + 0.25 * Math.min(1, lengthM / 0.8)),
        lastSeenMs: c.lastSeenMs,
        residualRmsM: c.residualRmsM,
      });
    }
    segments.sort((a, b) => b.supportCount - a.supportCount || b.lengthM - a.lengthM);
    this.walls = segments.slice(0, maxWallSegments);
  }

  /**
   * Weighted orthogonal PCA on the 2x2 contact scatter matrix with robust Huber/Tukey IRLS
   * downweighting of normal outliers and inlier projection onto the tangent (no extrapolation).
   */
  private refitClusterPca(cluster: {
    contacts: ContactRecord[];
    mx: number;
    my: number;
    nx: number;
    ny: number;
    tx: number;
    ty: number;
    normalRad: number;
    sMin: number;
    sMax: number;
    residualRmsM: number;
  }): void {
    const pts = cluster.contacts;
    const n = pts.length;
    if (n === 0) return;
    if (n === 1) {
      const p = pts[0]!;
      cluster.mx = p.x;
      cluster.my = p.y;
      cluster.nx = Math.cos(p.impactDirRad);
      cluster.ny = Math.sin(p.impactDirRad);
      cluster.tx = -cluster.ny;
      cluster.ty = cluster.nx;
      cluster.normalRad = p.impactDirRad;
      cluster.sMin = 0;
      cluster.sMax = 0;
      cluster.residualRmsM = 0;
      return;
    }

    // Base weights: contact reliability + spatial redundancy damping so duplicate hits at one spot
    // do not dominate a long wall (Section 7.1).
    const baseW = new Array<number>(n);
    const robW = new Array<number>(n);
    for (let k = 0; k < n; k++) {
      const pk = pts[k]!;
      const quality = pk.known ? 1.2 : pk.soft ? 0.8 : 1.0;
      let colocated = 0;
      for (let j = 0; j < n; j++) {
        if (distance(pk, pts[j]!) <= 0.03) colocated++;
      }
      baseW[k] = quality / Math.max(1, colocated);
      robW[k] = 1;
    }

    let mx = cluster.mx;
    let my = cluster.my;
    let nx = cluster.nx;
    let ny = cluster.ny;
    let tx = cluster.tx;
    let ty = cluster.ty;

    const maxIters = n <= 2 ? 1 : 4;
    for (let iter = 0; iter < maxIters; iter++) {
      let wSum = 0;
      let sumX = 0;
      let sumY = 0;
      let mnx = 0;
      let mny = 0;
      for (let k = 0; k < n; k++) {
        const w = baseW[k]! * robW[k]!;
        if (w <= 0) continue;
        const p = pts[k]!;
        wSum += w;
        sumX += w * p.x;
        sumY += w * p.y;
        mnx += w * Math.cos(p.impactDirRad);
        mny += w * Math.sin(p.impactDirRad);
      }
      if (wSum <= 1e-12) break;
      mx = sumX / wSum;
      my = sumY / wSum;
      const meanImpactRad = Math.atan2(mny, mnx);

      // Weighted 2x2 scatter matrix
      let sxx = 0;
      let sxy = 0;
      let syy = 0;
      for (let k = 0; k < n; k++) {
        const w = baseW[k]! * robW[k]!;
        if (w <= 0) continue;
        const dx = pts[k]!.x - mx;
        const dy = pts[k]!.y - my;
        sxx += w * dx * dx;
        sxy += w * dx * dy;
        syy += w * dy * dy;
      }
      sxx /= wSum;
      sxy /= wSum;
      syy /= wSum;

      const disc = Math.hypot(sxx - syy, 2 * sxy);
      if (disc <= 1e-10) {
        nx = Math.cos(meanImpactRad);
        ny = Math.sin(meanImpactRad);
        tx = -ny;
        ty = nx;
      } else {
        // Closed-form dominant eigenvector of symmetric 2x2 scatter matrix
        const phi = 0.5 * Math.atan2(2 * sxy, sxx - syy);
        tx = Math.cos(phi);
        ty = Math.sin(phi);
        // Outward normal orthogonal to tangent with (-ny, nx) === (tx, ty)
        nx = ty;
        ny = -tx;
        if (nx * mnx + ny * mny < 0) {
          nx = -nx;
          ny = -ny;
          tx = -tx;
          ty = -ty;
        }
        if (n === 2 && Math.abs(wrapRad(Math.atan2(ny, nx) - meanImpactRad)) > this.params.wallNormalTolRad) {
          nx = Math.cos(meanImpactRad);
          ny = Math.sin(meanImpactRad);
          tx = -ny;
          ty = nx;
        }
      }

      if (iter + 1 >= maxIters) break;

      // Normal residuals & MAD-based robust Huber/Tukey downweighting
      const absRes = new Array<number>(n);
      for (let k = 0; k < n; k++) {
        const p = pts[k]!;
        absRes[k] = Math.abs((p.x - mx) * nx + (p.y - my) * ny);
      }
      const sorted = [...absRes].sort((a, b) => a - b);
      const mad = sorted[Math.floor(n / 2)]!;
      const sigma = Math.max(0.015, 1.4826 * mad);
      const huberK = Math.max(0.02, Math.min(0.04, 1.345 * sigma));
      const tukeyC = Math.max(0.06, Math.min(this.params.wallLineLateralTolM * 0.9, 4.685 * sigma));

      const nextRob = new Array<number>(n);
      let nextWeightSum = 0;
      for (let k = 0; k < n; k++) {
        const a = absRes[k]!;
        let rw: number;
        if (a >= tukeyC) {
          rw = 0;
        } else if (a <= huberK) {
          rw = 1;
        } else {
          const huber = huberK / a;
          const u = a / tukeyC;
          const tukey = (1 - u * u) * (1 - u * u);
          rw = Math.min(huber, tukey);
        }
        nextRob[k] = rw;
        nextWeightSum += baseW[k]! * rw;
      }
      if (nextWeightSum <= 1e-6) break;
      for (let k = 0; k < n; k++) robW[k] = nextRob[k]!;
    }

    // Project inliers onto tangent for endpoints without unbounded extrapolation
    let inlierCount = 0;
    for (let k = 0; k < n; k++) if (robW[k]! > 0.1) inlierCount++;
    const useInliersOnly = inlierCount >= 2;

    let sMin = Infinity;
    let sMax = -Infinity;
    let resSqSum = 0;
    let resWeightSum = 0;
    for (let k = 0; k < n; k++) {
      if (useInliersOnly && robW[k]! <= 0.1) continue;
      const p = pts[k]!;
      const s = (p.x - mx) * tx + (p.y - my) * ty;
      if (s < sMin) sMin = s;
      if (s > sMax) sMax = s;
      const r = (p.x - mx) * nx + (p.y - my) * ny;
      const w = baseW[k]! * Math.max(0.1, robW[k]!);
      resSqSum += w * r * r;
      resWeightSum += w;
    }

    cluster.mx = mx;
    cluster.my = my;
    cluster.nx = nx;
    cluster.ny = ny;
    cluster.tx = tx;
    cluster.ty = ty;
    cluster.normalRad = Math.atan2(ny, nx);
    cluster.sMin = Number.isFinite(sMin) ? sMin : 0;
    cluster.sMax = Number.isFinite(sMax) ? sMax : 0;
    cluster.residualRmsM = resWeightSum > 0 ? Math.sqrt(resSqSum / resWeightSum) : 0;
  }

  /**
   * Returns true if observed free space or a trusted trajectory crosses the gap between
   * collinear wall endpoints `p0` and `p1`, providing evidence against a continuous wall.
   */
  private hasTraversedSpaceAcrossGap(
    grid: ChunkedGrid,
    p0: Waypoint,
    p1: Waypoint,
    nx: number,
    ny: number,
    memory?: SessionMemory,
  ): boolean {
    const gapDist = distance(p0, p1);
    if (gapDist < 2 * grid.res) return false;

    if (memory) {
      const crumbs = memory.trustedBreadcrumbs;
      for (let k = 1; k < crumbs.length; k++) {
        const a = crumbs[k - 1]!;
        const b = crumbs[k]!;
        if (distance(a, b) > 0.8) continue;
        if (segmentsProperlyCross(a, b, p0, p1)) return true;
      }
    }

    const ux = (p1.x - p0.x) / gapDist;
    const uy = (p1.y - p0.y) / gapDist;
    const margin = grid.res;
    const usable = Math.max(0, gapDist - 2 * margin);
    const steps = Math.max(1, Math.ceil(usable / grid.res));
    const isFree = (x: number, y: number): boolean =>
      grid.get(Math.floor(x / grid.res), Math.floor(y / grid.res)) <= PLANNING_PARAMS.frontierFreeMaxL;
    const isOcc = (x: number, y: number): boolean =>
      grid.get(Math.floor(x / grid.res), Math.floor(y / grid.res)) > MAP_PARAMS.tauOcc;

    for (let step = 0; step <= steps; step++) {
      const s = usable <= 1e-6 ? gapDist * 0.5 : margin + (usable * step) / steps;
      const qx = p0.x + s * ux;
      const qy = p0.y + s * uy;
      if (isOcc(qx, qy) || !isFree(qx, qy)) continue;
      const beyond1Free = isFree(qx + grid.res * nx, qy + grid.res * ny);
      const beyond2Free = isFree(qx + 2 * grid.res * nx, qy + 2 * grid.res * ny);
      if (!beyond1Free && !beyond2Free) continue;
      const inside1Free = isFree(qx - grid.res * nx, qy - grid.res * ny);
      const inside2Free = isFree(qx - 2 * grid.res * nx, qy - 2 * grid.res * ny);
      if (inside1Free || inside2Free || (beyond1Free && beyond2Free)) {
        return true;
      }
    }
    return false;
  }

  // --- Corners from nearly orthogonal wall segment intersections ---

  private inferCorners(memory: SessionMemory, nowMs: number): void {
    const corners: CornerHypothesis[] = [];
    const { cornerOrthoMinRad, cornerOrthoMaxRad, cornerEndpointMaxM, cornerConfirmRadiusM, maxCorners } = this.params;
    const contacts = memory.recentContacts;

    for (let i = 0; i < this.walls.length; i++) {
      const a = this.walls[i]!;
      for (let j = i + 1; j < this.walls.length; j++) {
        const b = this.walls[j]!;
        const angle = Math.abs(wrapRad(a.normalRad - b.normalRad));
        if (angle < cornerOrthoMinRad || angle > cornerOrthoMaxRad) continue;

        // Solve line intersection: nA·p = dA, nB·p = dB
        const det = a.nx * b.ny - a.ny * b.nx;
        if (Math.abs(det) < 0.25) continue;
        const dA = a.x0 * a.nx + a.y0 * a.ny;
        const dB = b.x0 * b.nx + b.y0 * b.ny;
        const ix = (dA * b.ny - dB * a.ny) / det;
        const iy = (a.nx * dB - b.nx * dA) / det;
        const pt: Waypoint = { x: ix, y: iy };

        const distA = Math.min(distance(pt, { x: a.x0, y: a.y0 }), distance(pt, { x: a.x1, y: a.y1 }));
        const distB = Math.min(distance(pt, { x: b.x0, y: b.y0 }), distance(pt, { x: b.x1, y: b.y1 }));
        if (distA > cornerEndpointMaxM || distB > cornerEndpointMaxM) continue;
        if (corners.some(c => distance(c, pt) <= 0.22)) continue;

        // Outward normals point into walls, so interior bisector points opposite their sum
        const bisX = -(a.nx + b.nx);
        const bisY = -(a.ny + b.ny);
        const bisectorRad = Math.atan2(bisY, bisX);

        let nearA = 0;
        let nearB = 0;
        for (const c of contacts) {
          if (distance(c, pt) > cornerConfirmRadiusM) continue;
          if (Math.abs(wrapRad(c.impactDirRad - a.normalRad)) <= this.params.wallNormalTolRad) nearA++;
          else if (Math.abs(wrapRad(c.impactDirRad - b.normalRad)) <= this.params.wallNormalTolRad) nearB++;
        }
        const confirmed = (nearA >= 1 && nearB >= 1) || this.confirmedCorners.some(cc => distance(cc, pt) <= 0.25);
        const touches = nearA + nearB;
        const confidence = clamp01(0.4 * Math.min(a.confidence, b.confidence) + (confirmed ? 0.5 : 0.15));

        corners.push({
          id: this.nextId++,
          x: ix,
          y: iy,
          bisectorRad,
          confirmed,
          touches,
          confidence,
          segmentA: a.id,
          segmentB: b.id,
        });

        if (confirmed) {
          memory.upsertReference({
            kind: 'corner',
            x: ix,
            y: iy,
            normalRad: bisectorRad,
            nowMs,
            confidence,
            verifiedNow: false,
          });
        }
        if (corners.length >= maxCorners) break;
      }
      if (corners.length >= maxCorners) break;
    }

    this.corners = corners;
  }

  // --- Collinear wall gaps & openings/doorways ---

  private inferGapsAndOpenings(grid: ChunkedGrid, memory: SessionMemory): void {
    const gaps: WallGapHypothesis[] = [];
    const openings: OpeningHypothesis[] = [];
    const {
      wallNormalTolRad, wallLineLateralTolM, gapMinM, gapMaxM, openingMinM, openingMaxM,
      openingProbeDepthM, maxWallGaps, maxOpenings,
    } = this.params;

    const endpointUncertaintyM = (seg: WallSegmentHypothesis): number =>
      grid.res * 0.5 + (seg.residualRmsM ?? 0.02) + (seg.supportCount < 3 ? 0.06 : seg.supportCount < 5 ? 0.03 : 0.01);

    for (let i = 0; i < this.walls.length; i++) {
      const a = this.walls[i]!;
      for (let j = i + 1; j < this.walls.length; j++) {
        const b = this.walls[j]!;
        const normalDiff = Math.abs(wrapRad(a.normalRad - b.normalRad));
        if (normalDiff > wallNormalTolRad) continue;

        const dA = a.x0 * a.nx + a.y0 * a.ny;
        const dB = b.x0 * a.nx + b.y0 * a.ny;
        if (Math.abs(dA - dB) > wallLineLateralTolM * 1.4) continue;

        // Find closest pair of endpoints between the two collinear segments
        const endsA: [Waypoint, Waypoint] = [{ x: a.x0, y: a.y0 }, { x: a.x1, y: a.y1 }];
        const endsB: [Waypoint, Waypoint] = [{ x: b.x0, y: b.y0 }, { x: b.x1, y: b.y1 }];
        let bestP = endsA[0];
        let bestQ = endsB[0];
        let widthM = Infinity;
        for (const p of endsA) {
          for (const q of endsB) {
            const d = distance(p, q);
            if (d < widthM) {
              widthM = d;
              bestP = p;
              bestQ = q;
            }
          }
        }
        if (widthM < gapMinM || widthM > Math.max(gapMaxM, openingMaxM)) continue;
        const mx = (bestP.x + bestQ.x) / 2;
        const my = (bestP.y + bestQ.y) / 2;
        const mid: Waypoint = { x: mx, y: my };

        const [mi, mj] = [Math.floor(mx / grid.res), Math.floor(my / grid.res)];
        const midL = grid.get(mi, mj);
        // Already confirmed blocked wall -> neither gap nor opening
        if (midL > MAP_PARAMS.tauOcc) continue;

        // Check beyond the wall line (along outward normal +n) for unexplored space
        const beyond: Waypoint = {
          x: mx + openingProbeDepthM * a.nx,
          y: my + openingProbeDepthM * a.ny,
        };
        const unknownBeyond = this.countUnknownAround(grid, beyond, 2);
        const traversedGap = this.hasTraversedSpaceAcrossGap(grid, bestP, bestQ, a.nx, a.ny, memory);
        const supportingContactCount = a.supportCount + b.supportCount;
        const spanMargin = endpointUncertaintyM(a) + endpointUncertaintyM(b);
        const spanIntervalM: readonly [number, number] = [
          Math.max(0, widthM - spanMargin),
          widthM + spanMargin,
        ];

        const qualifiesOpening =
          widthM <= openingMaxM &&
          ((widthM >= openingMinM && unknownBeyond >= 3) || (traversedGap && widthM >= gapMinM));
        if (qualifiesOpening) {
          if (!openings.some(o => distance(o, mid) <= 0.35) && openings.length < maxOpenings) {
            const traversed = this.traversedOpenings.some(p => distance(p, mid) <= 0.40) ||
              grid.get(Math.floor(beyond.x / grid.res), Math.floor(beyond.y / grid.res)) < PLANNING_PARAMS.frontierFreeMaxL ||
              (traversedGap && unknownBeyond < 3);
            openings.push({
              id: this.nextId++,
              x: mx,
              y: my,
              throughPoint: beyond,
              widthM,
              traversed,
              confidence: clamp01(0.45 + 0.35 * Math.min(a.confidence, b.confidence)),
              spanIntervalM,
              supportingContactCount,
            });
          }
        }

        if (widthM >= gapMinM && widthM <= gapMaxM && !traversedGap && Math.abs(midL) <= PLANNING_PARAMS.unknownMaxAbsL) {
          if (!gaps.some(g => distance(g, mid) <= 0.30) && gaps.length < maxWallGaps) {
            gaps.push({
              id: this.nextId++,
              x: mx,
              y: my,
              normalRad: a.normalRad,
              widthM,
              segmentA: a.id,
              segmentB: b.id,
              confidence: clamp01(0.4 + 0.4 * Math.min(a.confidence, b.confidence)),
            });
          }
        }
      }
    }

    // Also detect single-wall free-edge openings (wall ends next to free space leading into unknown space)
    for (const wall of this.walls) {
      if (openings.length >= maxOpenings) break;
      if (wall.lengthM < 0.30) continue;
      const tx = -wall.ny;
      const ty = wall.nx;
      const ends: ReadonlyArray<{ p: Waypoint; dirX: number; dirY: number }> = [
        { p: { x: wall.x0, y: wall.y0 }, dirX: -tx, dirY: -ty },
        { p: { x: wall.x1, y: wall.y1 }, dirX: tx, dirY: ty },
      ];
      for (const { p, dirX, dirY } of ends) {
        if (openings.length >= maxOpenings) break;
        const past: Waypoint = { x: p.x + 0.30 * dirX, y: p.y + 0.30 * dirY };
        const through: Waypoint = {
          x: past.x + 0.35 * wall.nx,
          y: past.y + 0.35 * wall.ny,
        };
        const pastL = grid.get(Math.floor(past.x / grid.res), Math.floor(past.y / grid.res));
        if (pastL > MAP_PARAMS.tauOcc) continue;
        const unknownBeyond = this.countUnknownAround(grid, through, 2);
        if (unknownBeyond < 5) continue;
        if (openings.some(o => distance(o, past) <= 0.45)) continue;
        const traversed = this.traversedOpenings.some(t => distance(t, past) <= 0.40);
        // Conservative width interval for single-jamb opening: opposite edge is unobserved
        let clearM = 0;
        const maxSteps = Math.ceil(openingMaxM / grid.res);
        for (let step = 1; step <= maxSteps; step++) {
          const sx = p.x + step * grid.res * dirX;
          const sy = p.y + step * grid.res * dirY;
          if (grid.get(Math.floor(sx / grid.res), Math.floor(sy / grid.res)) > MAP_PARAMS.tauOcc) break;
          clearM = step * grid.res;
        }
        const unc = endpointUncertaintyM(wall);
        const nominalWidthM = 0.50;
        const spanIntervalM: readonly [number, number] = [
          Math.max(0, Math.min(nominalWidthM, clearM) - unc - 0.10),
          Math.min(openingMaxM, Math.max(nominalWidthM, clearM) + 0.25),
        ];
        openings.push({
          id: this.nextId++,
          x: past.x,
          y: past.y,
          throughPoint: through,
          widthM: nominalWidthM,
          traversed,
          confidence: clamp01(0.35 + 0.3 * wall.confidence),
          spanIntervalM,
          supportingContactCount: wall.supportCount,
        });
      }
    }

    this.gaps = gaps;
    this.openings = openings;
  }

  // --- Isolated interior obstacles (chair legs / boxes / islands) ---

  private inferIsolatedObstacles(grid: ChunkedGrid, memory: SessionMemory): void {
    const occupied = new Map<string, readonly [number, number]>();
    let freeCells = 0;
    let occCells = 0;

    grid.forEachChunk((cx, cy, _rev, data) => {
      for (let k = 0; k < data.length; k++) {
        const l = data[k]! / LOG_ODDS_SCALE;
        if (l > MAP_PARAMS.tauOcc) {
          occCells++;
          const i = cx * CHUNK_SIZE + (k % CHUNK_SIZE);
          const j = cy * CHUNK_SIZE + Math.floor(k / CHUNK_SIZE);
          if (occupied.size < 2400) occupied.set(`${i},${j}`, [i, j]);
        } else if (l < PLANNING_PARAMS.frontierFreeMaxL) {
          freeCells++;
        }
      }
    });
    this.freeCellCount = freeCells;
    this.occupiedCellCount = occCells;

    const visited = new Set<string>();
    const results: IsolatedObstacleHypothesis[] = [];
    const { isolatedObstacleMinCells, isolatedObstacleMaxCells, isolatedObstacleMaxDiameterM, maxIsolatedObstacles } = this.params;
    const contacts = memory.recentContacts;

    for (const [startKey, startCell] of occupied) {
      if (visited.has(startKey)) continue;
      const queue: (readonly [number, number])[] = [startCell];
      visited.add(startKey);
      let sumI = 0;
      let sumJ = 0;
      let minI = startCell[0];
      let maxI = startCell[0];
      let minJ = startCell[1];
      let maxJ = startCell[1];
      let count = 0;
      let unknownAdj = 0;
      let freeAdj = 0;

      for (let head = 0; head < queue.length; head++) {
        const [ci, cj] = queue[head]!;
        count++;
        sumI += ci;
        sumJ += cj;
        if (ci < minI) minI = ci;
        if (ci > maxI) maxI = ci;
        if (cj < minJ) minJ = cj;
        if (cj > maxJ) maxJ = cj;

        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            if (di === 0 && dj === 0) continue;
            const ni = ci + di;
            const nj = cj + dj;
            const nKey = `${ni},${nj}`;
            if (occupied.has(nKey)) {
              if (!visited.has(nKey)) {
                visited.add(nKey);
                queue.push([ni, nj]);
              }
            } else if (di === 0 || dj === 0) {
              const nl = grid.get(ni, nj);
              if (Math.abs(nl) <= PLANNING_PARAMS.unknownMaxAbsL) unknownAdj++;
              else if (nl < PLANNING_PARAMS.frontierFreeMaxL) freeAdj++;
            }
          }
        }
      }

      if (count < isolatedObstacleMinCells || count > isolatedObstacleMaxCells) continue;
      const diamM = Math.hypot((maxI - minI + 1) * grid.res, (maxJ - minJ + 1) * grid.res);
      if (diamM > isolatedObstacleMaxDiameterM) continue;
      // Must be surrounded mostly by free/unknown space (at least some free cells seen next to it)
      if (freeAdj < 2 || unknownAdj < 2) continue;

      const cxWorld = (sumI / count + 0.5) * grid.res;
      const cyWorld = (sumJ / count + 0.5) * grid.res;
      const center: Waypoint = { x: cxWorld, y: cyWorld };
      // Skip if right on top of a long perimeter wall segment
      const onLongWall = this.walls.some(w => w.lengthM >= 0.9 && this.pointToSegmentDist(center, w) <= 0.16);
      if (onLongWall) continue;

      const radiusM = Math.max(grid.res, diamM / 2);

      // Radial RMS spread around the compact obstacle center
      let sqDistSum = 0;
      for (const [ci, cj] of queue) {
        const dx = (ci + 0.5) * grid.res - cxWorld;
        const dy = (cj + 0.5) * grid.res - cyWorld;
        sqDistSum += dx * dx + dy * dy;
      }
      const spreadM = Math.max(grid.res * 0.5, Math.sqrt(sqDistSum / count));

      // Verify passable directions strictly from observed free cells (never declare unknown space between legs free)
      const passableDirectionsRad: number[] = [];
      const probeR = radiusM + MAP_PARAMS.rRobot + grid.res;
      const sideOffset = grid.res;
      for (let dIdx = 0; dIdx < 8; dIdx++) {
        const angle = (dIdx * Math.PI) / 4;
        const ca = Math.cos(angle);
        const sa = Math.sin(angle);
        const px = cxWorld + probeR * ca;
        const py = cyWorld + probeR * sa;
        const cL = grid.get(Math.floor(px / grid.res), Math.floor(py / grid.res));
        if (cL > PLANNING_PARAMS.frontierFreeMaxL) continue;
        // Check lateral volume clearance perpendicular to the bearing (must be verified free, not unknown/occ)
        const leftL = grid.get(
          Math.floor((px - sideOffset * sa) / grid.res),
          Math.floor((py + sideOffset * ca) / grid.res),
        );
        const rightL = grid.get(
          Math.floor((px + sideOffset * sa) / grid.res),
          Math.floor((py - sideOffset * ca) / grid.res),
        );
        if (leftL <= PLANNING_PARAMS.frontierFreeMaxL && rightL <= PLANNING_PARAMS.frontierFreeMaxL) {
          passableDirectionsRad.push(angle);
        }
      }

      let supportingContactCount = 0;
      for (const contact of contacts) {
        if (contact.consistent && distance(contact, center) <= radiusM + 0.12) {
          supportingContactCount++;
        }
      }

      // Do not force full 360-degree orbits around compact legs once multiple verified passable sides
      // are known and remaining unknown border is small (Section 7.4).
      const inspected =
        this.inspectedObstacles.some(p => distance(p, center) <= 0.35) ||
        (passableDirectionsRad.length >= 3 && unknownAdj <= 3);

      results.push({
        id: this.nextId++,
        x: cxWorld,
        y: cyWorld,
        radiusM,
        cellCount: count,
        unknownNeighborCount: unknownAdj,
        inspected,
        spreadM,
        passableDirectionsRad,
        supportingContactCount,
      });
      if (results.length >= maxIsolatedObstacles) break;
    }

    results.sort((a, b) => b.unknownNeighborCount - a.unknownNeighborCount || a.id - b.id);
    this.obstacles = results;
  }

  private promoteReliableWallReferences(memory: SessionMemory, nowMs: number): void {
    for (const wall of this.walls) {
      if (wall.supportCount < 3 || wall.lengthM < 0.25) continue;
      memory.upsertReference({
        kind: 'wall',
        x: (wall.x0 + wall.x1) / 2,
        y: (wall.y0 + wall.y1) / 2,
        normalRad: wall.normalRad,
        nowMs,
        confidence: wall.confidence,
        verifiedNow: false,
      });
    }
  }

  private updateCoverageProgress(grid: ChunkedGrid, frontiers: readonly Waypoint[], memory: SessionMemory): void {
    // Estimate completion progress from explored cells, remaining frontiers, pending openings/zones, and perimeter closure
    const knownAreaCells = this.freeCellCount + this.occupiedCellCount;
    if (knownAreaCells === 0) {
      this.coverageProgressValue = 0;
      return;
    }
    const frontierPenalty = frontiers.length * 14;
    const openingPenalty = this.openings.filter(o => !o.traversed).length * 25;
    const pendingZonePenalty = memory.pendingZones.length * 40;
    const denom = knownAreaCells + frontierPenalty + openingPenalty + pendingZonePenalty;
    const base = denom > 0 ? knownAreaCells / denom : 0;
    const perimeterBonus = memory.perimeterClosed ? 0.1 : 0;
    const minAreaFactor = Math.min(1, knownAreaCells / 120); // avoid claiming 100% after 2 cells
    this.coverageProgressValue = clamp01((base + perimeterBonus) * minAreaFactor);
    void grid;
  }

  private countUnknownAround(grid: ChunkedGrid, point: Waypoint, radiusCells: number): number {
    const ci = Math.floor(point.x / grid.res);
    const cj = Math.floor(point.y / grid.res);
    let count = 0;
    for (let dj = -radiusCells; dj <= radiusCells; dj++) {
      for (let di = -radiusCells; di <= radiusCells; di++) {
        if (Math.abs(grid.get(ci + di, cj + dj)) <= PLANNING_PARAMS.unknownMaxAbsL) count++;
      }
    }
    return count;
  }

  private pointToSegmentDist(p: Waypoint, seg: WallSegmentHypothesis): number {
    const dx = seg.x1 - seg.x0;
    const dy = seg.y1 - seg.y0;
    const len2 = dx * dx + dy * dy;
    if (len2 <= 1e-9) return distance(p, { x: seg.x0, y: seg.y0 });
    const t = Math.max(0, Math.min(1, ((p.x - seg.x0) * dx + (p.y - seg.y0) * dy) / len2));
    return Math.hypot(p.x - (seg.x0 + t * dx), p.y - (seg.y0 + t * dy));
  }
}

/** True when trajectory segment (a, b) crosses the interior of gap segment (p0, p1). */
function segmentsProperlyCross(a: Waypoint, b: Waypoint, p0: Waypoint, p1: Waypoint): boolean {
  const rx = b.x - a.x;
  const ry = b.y - a.y;
  const sx = p1.x - p0.x;
  const sy = p1.y - p0.y;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) <= 1e-9) return false;
  const qpx = p0.x - a.x;
  const qpy = p0.y - a.y;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  return t >= 0 && t <= 1 && u > 0.05 && u < 0.95;
}
