import { wrapRad } from '../../../../app/src/shared/angles';
import { LOG_ODDS_SCALE } from '../../../../app/src/shared/mapPalette';
import { CHUNK_SIZE, type ChunkedGrid } from '../../../../app/src/brain/map/ChunkedGrid';
import { MAP_PARAMS } from '../../../../app/src/brain/map/params';
import { PLANNING_PARAMS, type Waypoint } from '../../../../app/src/brain/planning';
import { distance } from '../../../../app/src/brain/behaviors/motion';
import type { ContactRecord, SessionMemory } from './SessionMemory';
import { clamp01, PHASE10_PARAMS, type Phase10HypothesisCounts, type Phase10Params } from './types';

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
};

export type IsolatedObstacleHypothesis = {
  readonly id: number;
  x: number;
  y: number;
  radiusM: number;
  cellCount: number;
  unknownNeighborCount: number;
  inspected: boolean;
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
  }

  /** Re-infers structural hypotheses deterministically from contacts and read-only grid. */
  sync(grid: ChunkedGrid, memory: SessionMemory, frontiers: readonly Waypoint[], nowMs: number): void {
    this.inferWallsFromContacts(memory.recentContacts);
    this.inferCorners(memory, nowMs);
    this.inferGapsAndOpenings(grid);
    this.inferIsolatedObstacles(grid);
    this.updateCoverageProgress(grid, frontiers, memory);
    this.promoteReliableWallReferences(memory, nowMs);
  }

  markOpeningTraversed(point: Waypoint): void {
    if (!this.traversedOpenings.some(p => distance(p, point) <= 0.35)) {
      this.traversedOpenings.push({ x: point.x, y: point.y });
      if (this.traversedOpenings.length > this.params.maxOpenings * 2) this.traversedOpenings.shift();
    }
    for (const o of this.openings) {
      if (distance(o, point) <= 0.40) o.traversed = true;
    }
  }

  markCornerConfirmed(point: Waypoint): void {
    if (!this.confirmedCorners.some(p => distance(p, point) <= 0.30)) {
      this.confirmedCorners.push({ x: point.x, y: point.y });
      if (this.confirmedCorners.length > this.params.maxCorners * 2) this.confirmedCorners.shift();
    }
    for (const c of this.corners) {
      if (distance(c, point) <= 0.30) c.confirmed = true;
    }
  }

  markObstacleInspected(point: Waypoint): void {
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

  get counts(): Phase10HypothesisCounts {
    return {
      walls: this.walls.length,
      corners: this.corners.length,
      openings: this.openings.filter(o => !o.traversed).length,
      gaps: this.gaps.length,
      obstacles: this.obstacles.filter(o => !o.inspected).length,
    };
  }

  // --- Wall segments from aligned spaced contacts ---

  private inferWallsFromContacts(contacts: readonly ContactRecord[]): void {
    type Cluster = {
      nx: number;
      ny: number;
      normalRad: number;
      d: number; // line offset along normal: x*nx + y*ny
      sMin: number;
      sMax: number;
      count: number;
      lastSeenMs: number;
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
        const d = contact.x * c.nx + contact.y * c.ny;
        const lateralErr = Math.abs(d - c.d);
        if (lateralErr > wallLineLateralTolM) continue;
        const s = -contact.x * c.ny + contact.y * c.nx;
        const gapAlong = s < c.sMin ? c.sMin - s : s > c.sMax ? s - c.sMax : 0;
        if (gapAlong > wallLinkMaxM) continue;
        const err = lateralErr + 0.1 * gapAlong;
        if (err < bestErr) {
          bestErr = err;
          best = c;
        }
      }
      if (best) {
        const w = best.count;
        const d = contact.x * best.nx + contact.y * best.ny;
        const s = -contact.x * best.ny + contact.y * best.nx;
        best.d = (best.d * w + d) / (w + 1);
        best.sMin = Math.min(best.sMin, s);
        best.sMax = Math.max(best.sMax, s);
        // Smooth normal slightly toward new contact
        const avgNx = best.nx * w + nx;
        const avgNy = best.ny * w + ny;
        const norm = Math.hypot(avgNx, avgNy) || 1;
        best.nx = avgNx / norm;
        best.ny = avgNy / norm;
        best.normalRad = Math.atan2(best.ny, best.nx);
        best.count++;
        best.lastSeenMs = Math.max(best.lastSeenMs, contact.tMs);
      } else {
        const d = contact.x * nx + contact.y * ny;
        const s = -contact.x * ny + contact.y * nx;
        clusters.push({
          nx, ny, normalRad: contact.impactDirRad, d, sMin: s, sMax: s, count: 1, lastSeenMs: contact.tMs,
        });
      }
    }

    // Keep segments with >= 2 spaced contacts and length >= wallLinkMinM
    const segments: WallSegmentHypothesis[] = [];
    for (const c of clusters) {
      const lengthM = c.sMax - c.sMin;
      if (c.count < 2 || lengthM < this.params.wallLinkMinM) continue;
      const x0 = c.d * c.nx - c.sMin * c.ny;
      const y0 = c.d * c.ny + c.sMin * c.nx;
      const x1 = c.d * c.nx - c.sMax * c.ny;
      const y1 = c.d * c.ny + c.sMax * c.nx;
      segments.push({
        id: this.nextId++,
        x0, y0, x1, y1,
        nx: c.nx, ny: c.ny, normalRad: c.normalRad,
        lengthM,
        supportCount: c.count,
        confidence: clamp01(0.35 + 0.15 * c.count + 0.25 * Math.min(1, lengthM / 0.8)),
        lastSeenMs: c.lastSeenMs,
      });
    }
    segments.sort((a, b) => b.supportCount - a.supportCount || b.lengthM - a.lengthM);
    this.walls = segments.slice(0, maxWallSegments);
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

  private inferGapsAndOpenings(grid: ChunkedGrid): void {
    const gaps: WallGapHypothesis[] = [];
    const openings: OpeningHypothesis[] = [];
    const {
      wallNormalTolRad, wallLineLateralTolM, gapMinM, gapMaxM, openingMinM, openingMaxM,
      openingProbeDepthM, maxWallGaps, maxOpenings,
    } = this.params;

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

        if (widthM >= openingMinM && widthM <= openingMaxM && unknownBeyond >= 3) {
          if (!openings.some(o => distance(o, mid) <= 0.35) && openings.length < maxOpenings) {
            const traversed = this.traversedOpenings.some(p => distance(p, mid) <= 0.40) ||
              grid.get(Math.floor(beyond.x / grid.res), Math.floor(beyond.y / grid.res)) < PLANNING_PARAMS.frontierFreeMaxL;
            openings.push({
              id: this.nextId++,
              x: mx,
              y: my,
              throughPoint: beyond,
              widthM,
              traversed,
              confidence: clamp01(0.45 + 0.35 * Math.min(a.confidence, b.confidence)),
            });
          }
        }

        if (widthM >= gapMinM && widthM <= gapMaxM && Math.abs(midL) <= PLANNING_PARAMS.unknownMaxAbsL) {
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
        openings.push({
          id: this.nextId++,
          x: past.x,
          y: past.y,
          throughPoint: through,
          widthM: 0.50,
          traversed,
          confidence: clamp01(0.35 + 0.3 * wall.confidence),
        });
      }
    }

    this.gaps = gaps;
    this.openings = openings;
  }

  // --- Isolated interior obstacles (chair legs / boxes / islands) ---

  private inferIsolatedObstacles(grid: ChunkedGrid): void {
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

      const inspected = this.inspectedObstacles.some(p => distance(p, center) <= 0.35);
      results.push({
        id: this.nextId++,
        x: cxWorld,
        y: cyWorld,
        radiusM: Math.max(grid.res, diamM / 2),
        cellCount: count,
        unknownNeighborCount: unknownAdj,
        inspected,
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
