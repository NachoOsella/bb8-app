import { MAP_PARAMS } from '../map/params';
import type { CostMap } from '../planning/CostMap';
import { planRoute } from '../planning/astar';
import { NEIGHBORS, stepLength } from '../planning/gridCells';
import type { GridCell } from '../planning/params';
import {
  PassageTracker,
  type CrossingDirection,
  type CrossingEvent,
  type ObservePoseResult,
  type Passage,
  type PassageMatchInput,
  type PassageTrackerOptions,
  type PassageUpsertResult,
  type Point2D,
} from './PassageTracker';

export type ZoneState = 'tentative' | 'active' | 'pending' | 'exhausted' | 'uncertain';

export type ZoneWorkDone = Readonly<{
  distinctSectors: number;
  confirmedAreaM2: number;
  visitSamples: number;
}>;

export type ZoneNode = {
  readonly id: number;
  readonly epoch: number;
  anchors: Point2D[];
  visitedBins: number;
  pendingFrontiers: number;
  pendingPassages: number;
  lastProgressMs: number;
  state: ZoneState;
  workDone: ZoneWorkDone;
  readonly isHome: boolean;
  readonly discoveredAtMs: number;
  entered: boolean;
  zeroObjectiveEvals: number;
  cooldownTaskCount: number;
  protected: boolean;
};

export type ZoneRouteStep = Readonly<{
  passageId: number;
  fromZone: number;
  toZone: number;
  direction: CrossingDirection;
  entryPoint: Point2D;
  center: Point2D;
  exitPoint: Point2D;
  physicalDistanceM: number;
  edgeCost: number;
}>;

export type ZoneRoute = Readonly<{
  fromZone: number;
  toZone: number;
  epoch: number;
  zoneIds: readonly number[];
  passageIds: readonly number[];
  steps: readonly ZoneRouteStep[];
  physicalDistanceM: number;
  weightedCost: number;
}>;

export type ZoneGraphOptions = Partial<{
  maxZones: number;
  maxAnchorsPerZone: number;
  anchorSpacingM: number;
  fallbackAnchorMergeRadiusM: number;
  sectorSizeM: number;
  maxGeodesicExpansionCells: number;
  boundaryHalfThicknessM: number;
  ambiguityDeltaCells: number;
  minDetourGeodesicM: number;
  maxDetourRatio: number;
  exhaustionEvalThreshold: number;
  exhaustionMinSectors: number;
  exhaustionQuietMs: number;
  nominalTransitSpeedMps: number;
  passageUncertaintyWeight: number;
  passageFailureWeight: number;
  passageNarrowPenaltyWeight: number;
  turnCostWeight: number;
  homeAnchor: Point2D;
  passageTrackerOptions: PassageTrackerOptions;
}>;

type ResolvedZoneGraphOptions = Readonly<{
  maxZones: number;
  maxAnchorsPerZone: number;
  anchorSpacingM: number;
  fallbackAnchorMergeRadiusM: number;
  sectorSizeM: number;
  maxGeodesicExpansionCells: number;
  boundaryHalfThicknessM: number;
  ambiguityDeltaCells: number;
  minDetourGeodesicM: number;
  maxDetourRatio: number;
  exhaustionEvalThreshold: number;
  exhaustionMinSectors: number;
  exhaustionQuietMs: number;
  nominalTransitSpeedMps: number;
  passageUncertaintyWeight: number;
  passageFailureWeight: number;
  passageNarrowPenaltyWeight: number;
  turnCostWeight: number;
  homeAnchor: Point2D;
}>;

export const DEFAULT_ZONE_GRAPH_OPTIONS: ResolvedZoneGraphOptions = {
  maxZones: 16,
  maxAnchorsPerZone: 8,
  anchorSpacingM: 1.2,
  fallbackAnchorMergeRadiusM: 0.5,
  sectorSizeM: 0.35,
  maxGeodesicExpansionCells: 20_000,
  boundaryHalfThicknessM: 0.08,
  ambiguityDeltaCells: 2,
  minDetourGeodesicM: 1.5,
  maxDetourRatio: 2.2,
  exhaustionEvalThreshold: 3,
  exhaustionMinSectors: 3,
  exhaustionQuietMs: 4_000,
  nominalTransitSpeedMps: 0.25,
  passageUncertaintyWeight: 1.5,
  passageFailureWeight: 6.0,
  passageNarrowPenaltyWeight: 2.0,
  turnCostWeight: 0.5,
  homeAnchor: { x: 0, y: 0 },
};

export type RegisterZoneOptions = Readonly<{
  costMap?: CostMap;
  entered?: boolean;
  tentative?: boolean;
  protected?: boolean;
  throughPassageId?: number;
}>;

export type RegisterZoneResult = Readonly<{
  zone: ZoneNode | null;
  created: boolean;
  saturated: boolean;
}>;

export type ZoneAssignmentResult = Readonly<{
  zoneId: number | null;
  ambiguous: boolean;
  distanceM: number;
}>;

export type ZoneEvaluationInput = Readonly<{
  nowMs: number;
  frontiers: readonly Point2D[];
  costMap?: CostMap;
  cooldownTargets?: readonly Point2D[];
  newOpenings?: readonly Point2D[];
}>;

export type PlanZoneRouteOptions = Readonly<{
  nowMs?: number;
  maxAlternatives?: number;
  excludePassageIds?: ReadonlySet<number>;
  startPose?: Point2D;
  costMap?: CostMap;
  includeBlockedAsFallback?: boolean;
}>;

export type ZoneObservePoseResult = Readonly<{
  crossings: readonly CrossingEvent[];
  ambiguous: readonly CrossingEvent[];
  activeZoneId: number;
  saturated: boolean;
}>;

type ZoneInternal = {
  node: ZoneNode;
  visitedSectors: Set<string>;
};

// Packed integer cell key for zero-allocation geodesic search (valid for |i|,|j| < 32768).
const PACK_OFFSET = 1 << 15;
const PACK_SPAN = 1 << 16;

function packCell(i: number, j: number): number {
  return (i + PACK_OFFSET) * PACK_SPAN + (j + PACK_OFFSET);
}

function dist2(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function octileCells(i: number, j: number, ti: number, tj: number): number {
  const dx = Math.abs(i - ti);
  const dy = Math.abs(j - tj);
  return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
}

type HeapItem<T> = { priority: number; tie: number; value: T };

class MinHeap<T> {
  private readonly items: HeapItem<T>[] = [];

  get size(): number {
    return this.items.length;
  }

  push(priority: number, tie: number, value: T): void {
    const items = this.items;
    let idx = items.length;
    const entry: HeapItem<T> = { priority, tie, value };
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      const other = items[parent]!;
      if (priority > other.priority || (priority === other.priority && tie >= other.tie)) break;
      items[idx] = other;
      idx = parent;
    }
    items[idx] = entry;
  }

  pop(): HeapItem<T> | undefined {
    const items = this.items;
    const first = items[0];
    const last = items.pop();
    if (!last || items.length === 0) return first;
    let idx = 0;
    const len = items.length;
    while (true) {
      const left = idx * 2 + 1;
      if (left >= len) break;
      const right = left + 1;
      let child = left;
      if (right < len) {
        const l = items[left]!;
        const r = items[right]!;
        if (r.priority < l.priority || (r.priority === l.priority && r.tie < l.tie)) {
          child = right;
        }
      }
      const c = items[child]!;
      if (last.priority < c.priority || (last.priority === c.priority && last.tie <= c.tie)) break;
      items[idx] = c;
      idx = child;
    }
    items[idx] = last;
    return first;
  }
}

type CellOwnerEntry = {
  bestZone: number;
  bestDist: number;
  secondZone: number | null;
  secondDist: number;
};

type DijkstraEdgeCandidate = {
  passage: Passage;
  toZone: number;
  direction: CrossingDirection;
  entryPoint: Point2D;
  exitPoint: Point2D;
  physicalDistanceM: number;
  edgeCost: number;
};

/**
 * Pure, deterministic, bounded topological zone graph with geodesic connectivity
 * over read-only CostMap free space, multi-passage Dijkstra routing, exhaustion
 * tracking, protected compaction, and epoch invalidation.
 */
export class ZoneGraph {
  readonly options: ResolvedZoneGraphOptions;
  readonly passages: PassageTracker;

  private readonly zones = new Map<number, ZoneInternal>();
  private readonly cellOwners = new Map<number, CellOwnerEntry>();
  private readonly barrierCells = new Set<number>();

  private currentEpoch: number;
  private activeZoneIdValue = 0;
  private nextZoneId = 1;
  private saturatedFlag = false;
  private connectivityDirty = true;
  private lastCostMapRes = MAP_PARAMS.res;

  constructor(options: ZoneGraphOptions = {}, passageTracker?: PassageTracker, initialEpoch = 0) {
    const { passageTrackerOptions, ...graphOpts } = options;
    this.options = {
      ...DEFAULT_ZONE_GRAPH_OPTIONS,
      ...graphOpts,
      homeAnchor: graphOpts.homeAnchor
        ? { x: graphOpts.homeAnchor.x, y: graphOpts.homeAnchor.y }
        : DEFAULT_ZONE_GRAPH_OPTIONS.homeAnchor,
    };
    this.currentEpoch = passageTracker ? passageTracker.epoch : initialEpoch;
    this.passages = passageTracker ?? new PassageTracker(passageTrackerOptions, this.currentEpoch);
    this.initHomeZone(0);
  }

  get epoch(): number {
    return this.currentEpoch;
  }

  get activeZoneId(): number {
    return this.activeZoneIdValue;
  }

  get saturated(): boolean {
    return this.saturatedFlag;
  }

  get allZones(): readonly ZoneNode[] {
    const list: ZoneNode[] = [];
    for (const internal of this.zones.values()) list.push(internal.node);
    return list;
  }

  get pendingZones(): readonly ZoneNode[] {
    const list: ZoneNode[] = [];
    for (const internal of this.zones.values()) {
      const s = internal.node.state;
      if (s === 'pending' || s === 'tentative' || s === 'uncertain') list.push(internal.node);
    }
    return list;
  }

  getZone(zoneId: number): ZoneNode | undefined {
    return this.zones.get(zoneId)?.node;
  }

  reset(nowMs = 0, epoch = 0): void {
    this.zones.clear();
    this.cellOwners.clear();
    this.barrierCells.clear();
    this.currentEpoch = epoch;
    this.passages.reset(epoch);
    this.activeZoneIdValue = 0;
    this.nextZoneId = 1;
    this.saturatedFlag = false;
    this.connectivityDirty = true;
    this.initHomeZone(nowMs);
  }

  /**
   * Invalidates all stale epoch zones, routes, auxiliary geodesic maps, and
   * passage tracking without carrying old coordinates into the new frame.
   */
  onEpochChange(newEpoch: number, nowMs = 0): void {
    if (newEpoch === this.currentEpoch) return;
    this.currentEpoch = newEpoch;
    this.passages.onEpochChange(newEpoch);
    this.zones.clear();
    this.cellOwners.clear();
    this.barrierCells.clear();
    this.activeZoneIdValue = 0;
    this.nextZoneId = 1;
    this.saturatedFlag = false;
    this.connectivityDirty = true;
    this.initHomeZone(nowMs);
  }

  /** Marks a zone as protected (e.g. contains a critical landmark/reference) so compaction preserves it. */
  markZoneProtected(zoneId: number, isProtected = true): boolean {
    const internal = this.zones.get(zoneId);
    if (!internal) return false;
    internal.node.protected = isProtected;
    return true;
  }

  /** Sets the active zone explicitly (e.g. from external adapter). */
  setActiveZone(zoneId: number, nowMs?: number): boolean {
    const target = this.zones.get(zoneId);
    if (!target) return false;
    const prev = this.zones.get(this.activeZoneIdValue);
    if (prev && prev.node.id !== zoneId && prev.node.state === 'active') {
      prev.node.state =
        prev.node.cooldownTaskCount > 0 &&
        prev.node.pendingFrontiers === 0 &&
        prev.node.pendingPassages === 0
          ? 'uncertain'
          : 'pending';
    }
    this.activeZoneIdValue = zoneId;
    target.node.entered = true;
    if (target.node.state === 'tentative' || target.node.state === 'pending') {
      target.node.state = 'active';
    }
    if (nowMs !== undefined) target.node.lastProgressMs = Math.max(target.node.lastProgressMs, nowMs);
    return true;
  }

  /**
   * Registers or matches a physical passage in the current epoch.
   * Immediately reactivates any exhausted zone attached to a newly discovered opening.
   */
  upsertPassage(input: PassageMatchInput): PassageUpsertResult {
    if (input.epoch !== undefined && input.epoch !== this.currentEpoch) {
      this.onEpochChange(input.epoch, input.nowMs);
    }
    const result = this.passages.upsertPassage({ ...input, epoch: this.currentEpoch });
    this.connectivityDirty = true;

    if (result.created || input.positiveEvidence) {
      if (result.passage.a !== null) this.reactivateZoneIfExhausted(result.passage.a, input.nowMs);
      if (result.passage.b !== null) this.reactivateZoneIfExhausted(result.passage.b, input.nowMs);
    }
    return result;
  }

  markPassageBlocked(passageId: number, nowMs: number, cooldownMs?: number): boolean {
    return this.passages.markTemporarilyBlocked(passageId, nowMs, cooldownMs);
  }

  reactivatePassage(passageId: number, nowMs: number): boolean {
    const ok = this.passages.reactivatePassage(passageId, nowMs);
    if (ok) {
      const p = this.passages.getPassage(passageId);
      if (p) {
        if (p.a !== null) this.reactivateZoneIfExhausted(p.a, nowMs);
        if (p.b !== null) this.reactivateZoneIfExhausted(p.b, nowMs);
      }
      this.connectivityDirty = true;
    }
    return ok;
  }

  notifyNewOpening(zoneId: number, nowMs: number): boolean {
    return this.reactivateZoneIfExhausted(zoneId, nowMs);
  }

  /**
   * Incremental zone registration using geodesic connectivity over observed free
   * cells in `CostMap` (treating passages as semantic boundaries in an auxiliary
   * view without mutating `CostMap`).
   *
   * - Does NOT merge across walls (e.g. opposite arms of a U-shaped corridor).
   * - Does NOT fragment a large open room merely for exceeding a fixed Euclidean radius.
   * - Runs protected compaction at `maxZones`, recording `saturated: true` instead of
   *   inventing fake connections when full.
   */
  registerZone(anchor: Point2D, nowMs: number, options: RegisterZoneOptions = {}): RegisterZoneResult {
    const entered = options.entered ?? false;
    const costMap = options.costMap;

    if (costMap) {
      this.rebuildBarrierCells(costMap);
      const match = this.findGeodesicallyConnectedZone(anchor, costMap);
      if (match) {
        this.mergeAnchorIntoZone(match, anchor, nowMs, entered, options.protected);
        this.connectivityDirty = true;
        return { zone: match.node, created: false, saturated: false };
      }
    } else if (options.throughPassageId === undefined) {
      const match = this.findNearestFallbackZone(anchor, this.options.fallbackAnchorMergeRadiusM);
      if (match) {
        this.mergeAnchorIntoZone(match, anchor, nowMs, entered, options.protected);
        return { zone: match.node, created: false, saturated: false };
      }
    }

    if (this.zones.size >= this.options.maxZones) {
      const freed = this.compactForSlot(nowMs, costMap);
      if (!freed) {
        this.saturatedFlag = true;
        return { zone: null, created: false, saturated: true };
      }
    }

    const id = this.nextZoneId++;
    const initialSectors = new Set<string>();
    if (entered) {
      initialSectors.add(this.sectorKey(anchor));
    }
    const state: ZoneState = options.tentative
      ? 'tentative'
      : entered
        ? 'active'
        : 'pending';

    const node: ZoneNode = {
      id,
      epoch: this.currentEpoch,
      anchors: [{ x: anchor.x, y: anchor.y }],
      visitedBins: initialSectors.size,
      pendingFrontiers: 0,
      pendingPassages: 0,
      lastProgressMs: nowMs,
      state,
      workDone: {
        distinctSectors: initialSectors.size,
        confirmedAreaM2: 0,
        visitSamples: entered ? 1 : 0,
      },
      isHome: false,
      discoveredAtMs: nowMs,
      entered,
      zeroObjectiveEvals: 0,
      cooldownTaskCount: 0,
      protected: options.protected ?? false,
    };

    this.zones.set(id, { node, visitedSectors: initialSectors });
    this.connectivityDirty = true;
    return { zone: node, created: true, saturated: false };
  }

  /**
   * Observes a robot pose sample: runs geometric passage crossing detection,
   * updates active zone and passage zone links on confirmed crossings, and records
   * spatial sector work done in the active zone.
   */
  observePose(
    pose: Point2D,
    nowMs: number,
    costMap?: CostMap,
    epoch = this.currentEpoch,
  ): ZoneObservePoseResult {
    let obsResult: ObservePoseResult;
    if (epoch !== this.currentEpoch) {
      obsResult = this.passages.observePose(pose, nowMs, epoch);
      this.onEpochChange(epoch, nowMs);
      return {
        crossings: [],
        ambiguous: obsResult.ambiguous,
        activeZoneId: this.activeZoneIdValue,
        saturated: this.saturatedFlag,
      };
    }

    obsResult = this.passages.observePose(pose, nowMs, this.currentEpoch);

    for (const crossing of obsResult.crossings) {
      const passage = this.passages.getPassage(crossing.passageId);
      if (!passage) continue;

      if (crossing.toZone !== null && this.zones.has(crossing.toZone)) {
        this.setActiveZone(crossing.toZone, nowMs);
      } else {
        const reg = this.registerZone(pose, nowMs, {
          costMap,
          entered: true,
          throughPassageId: passage.id,
        });
        if (reg.zone) {
          const newZoneId = reg.zone.id;
          if (crossing.direction === 'AtoB') {
            this.passages.linkPassageZones(passage.id, passage.a ?? this.activeZoneIdValue, newZoneId);
          } else {
            this.passages.linkPassageZones(passage.id, newZoneId, passage.b ?? this.activeZoneIdValue);
          }
          this.setActiveZone(newZoneId, nowMs);
        }
      }
    }

    // Record visit sample and spatial sector progress in the current zone.
    this.recordVisit(pose, nowMs, costMap);

    return {
      crossings: obsResult.crossings,
      ambiguous: obsResult.ambiguous,
      activeZoneId: this.activeZoneIdValue,
      saturated: this.saturatedFlag,
    };
  }

  /**
   * Records a physical visit sample in the resolved (or active) zone, updating
   * explicit `workDone` (distinct visited spatial sectors & visit sample count).
   */
  recordVisit(pose: Point2D, nowMs: number, costMap?: CostMap, explicitZoneId?: number): ZoneNode | undefined {
    let zoneId = explicitZoneId;
    if (zoneId === undefined && costMap) {
      const assigned = this.assignPoint(pose, costMap);
      if (assigned.zoneId !== null && !assigned.ambiguous) {
        zoneId = assigned.zoneId;
      }
    }
    const internal = this.zones.get(zoneId ?? this.activeZoneIdValue) ?? this.zones.get(this.activeZoneIdValue);
    if (!internal) return undefined;

    const key = this.sectorKey(pose);
    const addedSector = !internal.visitedSectors.has(key);
    if (addedSector) {
      internal.visitedSectors.add(key);
      internal.node.lastProgressMs = Math.max(internal.node.lastProgressMs, nowMs);
      internal.node.zeroObjectiveEvals = 0;
    }
    internal.node.entered = true;
    internal.node.visitedBins = internal.visitedSectors.size;
    internal.node.workDone = {
      distinctSectors: internal.visitedSectors.size,
      confirmedAreaM2: internal.node.workDone.confirmedAreaM2,
      visitSamples: internal.node.workDone.visitSamples + 1,
    };
    return internal.node;
  }

  /**
   * Distinguishes crossing in and immediately turning back from meaningful
   * interior exploration of a zone.
   */
  hasMeaningfulWork(zoneId: number): boolean {
    const internal = this.zones.get(zoneId);
    if (!internal) return false;
    return internal.node.entered && internal.node.workDone.distinctSectors >= this.options.exhaustionMinSectors;
  }

  /**
   * Recomputes the auxiliary multi-source geodesic cell ownership map over
   * observed free cells in `CostMap` without mutating `CostMap`.
   * Passages act as semantic boundaries in this auxiliary view only.
   */
  syncConnectivity(costMap: CostMap): void {
    this.lastCostMapRes = costMap.res;
    this.rebuildBarrierCells(costMap);
    this.cellOwners.clear();

    const heap = new MinHeap<{ i: number; j: number; zoneId: number }>();
    let seq = 0;

    const pushSeed = (point: Point2D, zoneId: number): void => {
      const cell = this.findNearestPassableCell(costMap, point, this.barrierCells);
      if (!cell) return;
      heap.push(0, seq++, { i: cell[0], j: cell[1], zoneId });
    };

    // Seed from zone anchors (deterministic order by zone ID).
    const sortedZones = [...this.zones.values()].sort((a, b) => a.node.id - b.node.id);
    for (const internal of sortedZones) {
      for (const anchor of internal.node.anchors) {
        pushSeed(anchor, internal.node.id);
      }
    }
    // Seed from passage approaches for linked sides.
    const sortedPassages = [...this.passages.getPassages(this.currentEpoch)].sort((a, b) => a.id - b.id);
    for (const passage of sortedPassages) {
      if (passage.state === 'rejected') continue;
      if (passage.a !== null && this.zones.has(passage.a)) {
        pushSeed(passage.approachA, passage.a);
      }
      if (passage.b !== null && this.zones.has(passage.b)) {
        pushSeed(passage.approachB, passage.b);
      }
    }

    let expanded = 0;
    const maxExpansions = this.options.maxGeodesicExpansionCells;

    while (heap.size > 0 && expanded < maxExpansions) {
      const item = heap.pop()!;
      const { i, j, zoneId } = item.value;
      const dist = item.priority;
      const key = packCell(i, j);

      const existing = this.cellOwners.get(key);
      if (!existing) {
        this.cellOwners.set(key, {
          bestZone: zoneId,
          bestDist: dist,
          secondZone: null,
          secondDist: Infinity,
        });
      } else if (existing.bestZone === zoneId) {
        if (dist >= existing.bestDist) continue;
        existing.bestDist = dist;
      } else if (existing.secondZone === null) {
        existing.secondZone = zoneId;
        existing.secondDist = dist;
      } else if (existing.secondZone === zoneId) {
        if (dist >= existing.secondDist) continue;
        existing.secondDist = dist;
      } else if (dist < existing.secondDist) {
        existing.secondZone = zoneId;
        existing.secondDist = dist;
      } else {
        continue;
      }

      expanded += 1;
      for (const [di, dj] of NEIGHBORS) {
        const ni = i + di;
        const nj = j + dj;
        if (!this.isAuxiliaryPassable(costMap, ni, nj, this.barrierCells)) continue;
        if (
          di !== 0 &&
          dj !== 0 &&
          (!this.isAuxiliaryPassable(costMap, i + di, j, this.barrierCells) ||
            !this.isAuxiliaryPassable(costMap, i, j + dj, this.barrierCells))
        ) {
          continue;
        }
        const nKey = packCell(ni, nj);
        const nDist = dist + stepLength(di, dj);
        const nEntry = this.cellOwners.get(nKey);
        if (nEntry) {
          if (nEntry.bestZone === zoneId && nDist >= nEntry.bestDist) continue;
          if (nEntry.bestZone !== zoneId && nEntry.secondZone !== null && nDist >= nEntry.secondDist) continue;
        }
        heap.push(nDist, seq++, { i: ni, j: nj, zoneId });
      }
    }

    // Recompute confirmed owned free area per zone.
    const cellAreaM2 = costMap.res * costMap.res;
    const areaCounts = new Map<number, number>();
    for (const entry of this.cellOwners.values()) {
      const isAmbiguous =
        entry.secondZone !== null && entry.secondDist - entry.bestDist <= this.options.ambiguityDeltaCells;
      if (isAmbiguous) continue;
      areaCounts.set(entry.bestZone, (areaCounts.get(entry.bestZone) ?? 0) + 1);
    }
    for (const internal of this.zones.values()) {
      const cells = areaCounts.get(internal.node.id) ?? 0;
      const measuredAreaM2 = cells * cellAreaM2;
      internal.node.workDone = {
        distinctSectors: internal.node.workDone.distinctSectors,
        confirmedAreaM2: Math.max(internal.node.workDone.confirmedAreaM2, measuredAreaM2),
        visitSamples: internal.node.workDone.visitSamples,
      };
    }

    this.connectivityDirty = false;
  }

  /**
   * Assigns an arbitrary world point to its geodesically owning zone (or marks
   * it ambiguous where two zones compete within `ambiguityDeltaCells`).
   */
  assignPoint(point: Point2D, costMap?: CostMap): ZoneAssignmentResult {
    if (costMap) {
      if (this.connectivityDirty || this.cellOwners.size === 0) {
        this.syncConnectivity(costMap);
      }
      const cell = this.findNearestPassableCell(costMap, point, this.barrierCells);
      if (cell) {
        const entry = this.cellOwners.get(packCell(cell[0], cell[1]));
        if (entry) {
          const ambiguous =
            entry.secondZone !== null &&
            entry.secondDist - entry.bestDist <= this.options.ambiguityDeltaCells;
          return {
            zoneId: ambiguous ? null : entry.bestZone,
            ambiguous,
            distanceM: entry.bestDist * this.lastCostMapRes,
          };
        }
      }
      return { zoneId: null, ambiguous: false, distanceM: Infinity };
    }

    const nearest = this.findNearestFallbackZone(point, Infinity);
    if (!nearest) return { zoneId: null, ambiguous: false, distanceM: Infinity };
    let bestD = Infinity;
    for (const a of nearest.node.anchors) bestD = Math.min(bestD, dist2(a, point));
    return { zoneId: nearest.node.id, ambiguous: false, distanceM: bestD };
  }

  /**
   * Geodesic distance in meters between two world points over observed free cells
   * in `CostMap`, treating active passages as semantic barriers without mutating `CostMap`.
   */
  geodesicDistance(costMap: CostMap, from: Point2D, to: Point2D): number {
    this.rebuildBarrierCells(costMap);
    return this.astarGeodesicM(costMap, from, to, this.barrierCells);
  }

  /**
   * Evaluates zone frontiers, unresolved passages, cooldown tasks, exhaustion,
   * and immediate reactivation when new openings appear.
   */
  evaluateZones(input: ZoneEvaluationInput): void {
    const { nowMs, frontiers, costMap, cooldownTargets = [], newOpenings = [] } = input;
    if (costMap) {
      this.syncConnectivity(costMap);
    }

    for (const internal of this.zones.values()) {
      internal.node.pendingFrontiers = 0;
      internal.node.pendingPassages = 0;
      internal.node.cooldownTaskCount = 0;
    }

    // Assign reachable frontiers geodesically (when CostMap is provided).
    for (const f of frontiers) {
      const assigned = this.assignPoint(f, costMap);
      if (assigned.zoneId !== null) {
        const z = this.zones.get(assigned.zoneId);
        if (z) z.node.pendingFrontiers += 1;
      }
    }

    // Assign cooldown-suppressed targets so cooldowns never trigger false exhaustion.
    for (const ct of cooldownTargets) {
      const assigned = this.assignPoint(ct, costMap);
      if (assigned.zoneId !== null) {
        const z = this.zones.get(assigned.zoneId);
        if (z) z.node.cooldownTaskCount += 1;
      }
    }

    // Count unresolved & temporarily-blocked passages per zone.
    for (const passage of this.passages.getPassages(this.currentEpoch)) {
      if (passage.state === 'rejected') continue;
      const isBlocked = this.passages.isTemporarilyBlocked(passage, nowMs);
      const isUnresolved =
        !isBlocked && (passage.state === 'candidate' || passage.a === null || passage.b === null);

      const incidentIds: number[] = [];
      if (passage.a !== null) incidentIds.push(passage.a);
      if (passage.b !== null && passage.b !== passage.a) incidentIds.push(passage.b);

      for (const zid of incidentIds) {
        const z = this.zones.get(zid);
        if (!z) continue;
        if (isBlocked) z.node.cooldownTaskCount += 1;
        else if (isUnresolved) z.node.pendingPassages += 1;
      }
    }

    // Immediate reactivation on newly discovered openings.
    for (const opening of newOpenings) {
      const assigned = this.assignPoint(opening, costMap);
      if (assigned.zoneId !== null) {
        this.reactivateZoneIfExhausted(assigned.zoneId, nowMs);
        const z = this.zones.get(assigned.zoneId);
        if (z) z.node.pendingPassages += 1;
      }
    }

    // Transition each zone's state cleanly.
    for (const internal of this.zones.values()) {
      const node = internal.node;
      const reachableObjectives = node.pendingFrontiers + node.pendingPassages;
      const hasCooldownTasks = node.cooldownTaskCount > 0;
      const marginalWorkLow = nowMs - node.lastProgressMs >= this.options.exhaustionQuietMs;
      const hasEnoughWork =
        node.entered && node.workDone.distinctSectors >= this.options.exhaustionMinSectors;

      if (reachableObjectives > 0) {
        node.zeroObjectiveEvals = 0;
        if (!node.entered) {
          node.state = node.state === 'tentative' ? 'tentative' : 'pending';
        } else {
          node.state = node.id === this.activeZoneIdValue ? 'active' : 'pending';
        }
        continue;
      }

      if (hasCooldownTasks) {
        node.zeroObjectiveEvals = 0;
        node.state = node.entered ? 'uncertain' : 'pending';
        continue;
      }

      if (!node.entered) {
        node.zeroObjectiveEvals = 0;
        node.state = node.state === 'tentative' ? 'tentative' : 'pending';
        continue;
      }

      if (!hasEnoughWork) {
        // Crossed in and left without meaningful exploration: never mark exhausted.
        node.zeroObjectiveEvals = 0;
        node.state = node.id === this.activeZoneIdValue ? 'active' : 'pending';
        continue;
      }

      if (marginalWorkLow) {
        node.zeroObjectiveEvals += 1;
        if (node.zeroObjectiveEvals >= this.options.exhaustionEvalThreshold) {
          node.state = 'exhausted';
        } else {
          node.state = node.id === this.activeZoneIdValue ? 'active' : 'pending';
        }
      } else {
        node.state = node.id === this.activeZoneIdValue ? 'active' : 'pending';
      }
    }
  }

  /**
   * Weighted Dijkstra over physical passages (with Yen's K-shortest loopless paths)
   * returning up to `maxAlternatives` (default 2) distinct passage routes.
   *
   * Maintains physical distance and weighted cost separately. All edge costs are
   * strictly positive, incorporating transit time, entry turn, passage state
   * uncertainty, width narrowness, and recent failures.
   */
  planZoneRoute(
    fromZone: number,
    toZone: number,
    options: PlanZoneRouteOptions = {},
  ): readonly ZoneRoute[] {
    if (!this.zones.has(fromZone) || !this.zones.has(toZone)) return [];
    const maxAlternatives = Math.max(1, Math.min(4, Math.floor(options.maxAlternatives ?? 2)));
    const nowMs = options.nowMs ?? 0;

    if (fromZone === toZone) {
      return [
        {
          fromZone,
          toZone,
          epoch: this.currentEpoch,
          zoneIds: [fromZone],
          passageIds: [],
          steps: [],
          physicalDistanceM: 0,
          weightedCost: 0,
        },
      ];
    }

    const baseExcluded = options.excludePassageIds ?? new Set<number>();
    const first = this.runSingleDijkstra(
      fromZone,
      toZone,
      nowMs,
      baseExcluded,
      new Set<number>(),
      options.startPose,
      options.costMap,
      options.includeBlockedAsFallback ?? false,
    );
    if (!first) return [];

    const accepted: ZoneRoute[] = [first];
    if (maxAlternatives === 1) return accepted;

    const candidates: ZoneRoute[] = [];
    const seenKeys = new Set<string>([routeKey(first)]);

    for (let k = 1; k < maxAlternatives; k++) {
      const prevRoute = accepted[k - 1]!;
      for (let spurIdx = 0; spurIdx < prevRoute.steps.length; spurIdx++) {
        const spurZone = prevRoute.zoneIds[spurIdx]!;
        const rootSteps = prevRoute.steps.slice(0, spurIdx);
        const rootZones = prevRoute.zoneIds.slice(0, spurIdx + 1);
        const rootPassages = prevRoute.passageIds.slice(0, spurIdx);

        const excludedPassages = new Set<number>(baseExcluded);
        for (const pId of rootPassages) excludedPassages.add(pId);
        for (const route of accepted) {
          if (
            route.passageIds.length > spurIdx &&
            prefixMatches(route.passageIds, rootPassages)
          ) {
            excludedPassages.add(route.passageIds[spurIdx]!);
          }
        }

        const excludedZones = new Set<number>(rootZones.slice(0, spurIdx));
        const spurStartPose =
          spurIdx === 0
            ? options.startPose
            : rootSteps[spurIdx - 1]!.exitPoint;

        const spurRoute = this.runSingleDijkstra(
          spurZone,
          toZone,
          nowMs,
          excludedPassages,
          excludedZones,
          spurStartPose,
          options.costMap,
          options.includeBlockedAsFallback ?? false,
        );
        if (!spurRoute) continue;

        const combinedSteps = [...rootSteps, ...spurRoute.steps];
        const combinedZones = [...rootZones, ...spurRoute.zoneIds.slice(1)];
        const combinedPassages = [...rootPassages, ...spurRoute.passageIds];
        let physicalDistanceM = 0;
        let weightedCost = 0;
        for (const step of combinedSteps) {
          physicalDistanceM += step.physicalDistanceM;
          weightedCost += step.edgeCost;
        }
        const combined: ZoneRoute = {
          fromZone,
          toZone,
          epoch: this.currentEpoch,
          zoneIds: combinedZones,
          passageIds: combinedPassages,
          steps: combinedSteps,
          physicalDistanceM,
          weightedCost,
        };
        const key = routeKey(combined);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          candidates.push(combined);
        }
      }

      if (candidates.length === 0) break;
      candidates.sort(compareRoutes);
      accepted.push(candidates.shift()!);
    }

    return accepted;
  }

  /** Convenience adapter returning passage centers along the best route from `activeZoneId` to `toZone`. */
  passagesTo(toZone: number, nowMs = 0, costMap?: CostMap): Point2D[] {
    const routes = this.planZoneRoute(this.activeZoneIdValue, toZone, { nowMs, maxAlternatives: 1, costMap });
    const best = routes[0];
    return best ? best.steps.map(s => s.center) : [];
  }

  // --- Internal helpers ---

  private initHomeZone(nowMs: number): void {
    const home = { x: this.options.homeAnchor.x, y: this.options.homeAnchor.y };
    const visitedSectors = new Set<string>([this.sectorKey(home)]);
    const node: ZoneNode = {
      id: 0,
      epoch: this.currentEpoch,
      anchors: [home],
      visitedBins: visitedSectors.size,
      pendingFrontiers: 0,
      pendingPassages: 0,
      lastProgressMs: nowMs,
      state: 'active',
      workDone: {
        distinctSectors: visitedSectors.size,
        confirmedAreaM2: 0,
        visitSamples: 1,
      },
      isHome: true,
      discoveredAtMs: nowMs,
      entered: true,
      zeroObjectiveEvals: 0,
      cooldownTaskCount: 0,
      protected: true,
    };
    this.zones.set(0, { node, visitedSectors });
    this.activeZoneIdValue = 0;
  }

  private sectorKey(point: Point2D): string {
    const sx = Math.floor(point.x / this.options.sectorSizeM);
    const sy = Math.floor(point.y / this.options.sectorSizeM);
    return `${sx},${sy}`;
  }

  private reactivateZoneIfExhausted(zoneId: number, nowMs: number): boolean {
    const internal = this.zones.get(zoneId);
    if (!internal) return false;
    if (internal.node.state === 'exhausted') {
      internal.node.state = zoneId === this.activeZoneIdValue ? 'active' : 'pending';
      internal.node.zeroObjectiveEvals = 0;
      internal.node.lastProgressMs = Math.max(internal.node.lastProgressMs, nowMs);
      return true;
    }
    return false;
  }

  private mergeAnchorIntoZone(
    target: ZoneInternal,
    anchor: Point2D,
    nowMs: number,
    entered: boolean,
    isProtected?: boolean,
  ): void {
    let minAnchorDist = Infinity;
    for (const existing of target.node.anchors) {
      minAnchorDist = Math.min(minAnchorDist, dist2(existing, anchor));
    }
    if (
      minAnchorDist >= this.options.anchorSpacingM &&
      target.node.anchors.length < this.options.maxAnchorsPerZone
    ) {
      target.node.anchors.push({ x: anchor.x, y: anchor.y });
    }
    if (entered) {
      target.node.entered = true;
      const key = this.sectorKey(anchor);
      if (!target.visitedSectors.has(key)) {
        target.visitedSectors.add(key);
        target.node.visitedBins = target.visitedSectors.size;
        target.node.lastProgressMs = Math.max(target.node.lastProgressMs, nowMs);
      }
      target.node.workDone = {
        distinctSectors: target.visitedSectors.size,
        confirmedAreaM2: target.node.workDone.confirmedAreaM2,
        visitSamples: target.node.workDone.visitSamples + 1,
      };
      if (target.node.state === 'tentative') target.node.state = 'pending';
    }
    if (isProtected) target.node.protected = true;
  }

  private findNearestFallbackZone(point: Point2D, maxRadiusM: number): ZoneInternal | undefined {
    let best: ZoneInternal | undefined;
    let bestD = maxRadiusM;
    for (const internal of this.zones.values()) {
      for (const anchor of internal.node.anchors) {
        const d = dist2(anchor, point);
        if (d < bestD || (d === bestD && best && internal.node.id < best.node.id)) {
          bestD = d;
          best = internal;
        }
      }
    }
    return best;
  }

  private findGeodesicallyConnectedZone(point: Point2D, costMap: CostMap): ZoneInternal | undefined {
    let best: { internal: ZoneInternal; geodesicM: number } | undefined;

    for (const internal of this.zones.values()) {
      // Pick the closest anchor of this zone in Euclidean terms to test first.
      let nearestAnchor = internal.node.anchors[0];
      let minEuclid = Infinity;
      for (const anchor of internal.node.anchors) {
        const d = dist2(anchor, point);
        if (d < minEuclid) {
          minEuclid = d;
          nearestAnchor = anchor;
        }
      }
      if (!nearestAnchor) continue;

      const geodesicM = this.astarGeodesicM(costMap, nearestAnchor, point, this.barrierCells);
      if (!Number.isFinite(geodesicM)) continue;

      // Guard against merging opposite arms of a U-shaped corridor separated by a wall.
      const isWallDetour =
        geodesicM > this.options.minDetourGeodesicM &&
        minEuclid > 1e-3 &&
        geodesicM / minEuclid > this.options.maxDetourRatio;
      if (isWallDetour) continue;

      if (
        !best ||
        geodesicM < best.geodesicM ||
        (geodesicM === best.geodesicM && internal.node.id < best.internal.node.id)
      ) {
        best = { internal, geodesicM };
      }
    }

    return best?.internal;
  }

  private rebuildBarrierCells(costMap: CostMap): void {
    this.barrierCells.clear();
    const res = costMap.res;
    const halfN = Math.max(res * 0.85, this.options.boundaryHalfThicknessM);

    for (const passage of this.passages.getPassages(this.currentEpoch)) {
      if (passage.state === 'rejected') continue;
      const halfT = passage.spanM / 2 + res;
      const { center, normal, tangent } = passage;

      const corners: Point2D[] = [
        { x: center.x + normal.x * halfN + tangent.x * halfT, y: center.y + normal.y * halfN + tangent.y * halfT },
        { x: center.x + normal.x * halfN - tangent.x * halfT, y: center.y + normal.y * halfN - tangent.y * halfT },
        { x: center.x - normal.x * halfN + tangent.x * halfT, y: center.y - normal.y * halfN + tangent.y * halfT },
        { x: center.x - normal.x * halfN - tangent.x * halfT, y: center.y - normal.y * halfN - tangent.y * halfT },
      ];

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const c of corners) {
        if (c.x < minX) minX = c.x;
        if (c.x > maxX) maxX = c.x;
        if (c.y < minY) minY = c.y;
        if (c.y > maxY) maxY = c.y;
      }

      const [minI, minJ] = costMap.worldToCell(minX, minY);
      const [maxI, maxJ] = costMap.worldToCell(maxX, maxY);

      for (let j = minJ; j <= maxJ; j++) {
        for (let i = minI; i <= maxI; i++) {
          const w = costMap.cellToWorld(i, j);
          const dx = w.x - center.x;
          const dy = w.y - center.y;
          const d = dx * normal.x + dy * normal.y;
          const u = dx * tangent.x + dy * tangent.y;
          if (Math.abs(d) <= halfN && Math.abs(u) <= halfT) {
            this.barrierCells.add(packCell(i, j));
          }
        }
      }
    }
  }

  private isAuxiliaryPassable(
    costMap: CostMap,
    i: number,
    j: number,
    barriers: ReadonlySet<number>,
  ): boolean {
    if (barriers.has(packCell(i, j))) return false;
    return Number.isFinite(costMap.traversalCost(i, j, true));
  }

  private findNearestPassableCell(
    costMap: CostMap,
    point: Point2D,
    barriers: ReadonlySet<number>,
  ): GridCell | undefined {
    const [ci, cj] = costMap.worldToCell(point.x, point.y);
    if (!Number.isSafeInteger(ci) || !Number.isSafeInteger(cj)) return undefined;
    if (this.isAuxiliaryPassable(costMap, ci, cj, barriers)) return [ci, cj];

    for (let r = 1; r <= 3; r++) {
      let best: GridCell | undefined;
      let bestDistSq = Infinity;
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
          const ni = ci + di;
          const nj = cj + dj;
          if (!this.isAuxiliaryPassable(costMap, ni, nj, barriers)) continue;
          const dSq = di * di + dj * dj;
          if (dSq < bestDistSq || (dSq === bestDistSq && best && (ni < best[0] || (ni === best[0] && nj < best[1])))) {
            bestDistSq = dSq;
            best = [ni, nj];
          }
        }
      }
      if (best) return best;
    }
    return undefined;
  }

  private astarGeodesicM(
    costMap: CostMap,
    from: Point2D,
    to: Point2D,
    barriers: ReadonlySet<number>,
  ): number {
    const start = this.findNearestPassableCell(costMap, from, barriers);
    const goal = this.findNearestPassableCell(costMap, to, barriers);
    if (!start || !goal) return Infinity;
    if (start[0] === goal[0] && start[1] === goal[1]) return 0;

    const goalKey = packCell(goal[0], goal[1]);
    const open = new MinHeap<{ i: number; j: number; g: number }>();
    const bestG = new Map<number, number>();
    let seq = 0;
    let expanded = 0;
    const maxExpansions = this.options.maxGeodesicExpansionCells;

    const startKey = packCell(start[0], start[1]);
    bestG.set(startKey, 0);
    open.push(octileCells(start[0], start[1], goal[0], goal[1]), seq++, {
      i: start[0],
      j: start[1],
      g: 0,
    });

    while (open.size > 0 && expanded < maxExpansions) {
      const top = open.pop()!;
      const { i, j, g } = top.value;
      const key = packCell(i, j);
      if (g > (bestG.get(key) ?? Infinity)) continue;
      if (key === goalKey) return g * costMap.res;

      expanded += 1;
      for (const [di, dj] of NEIGHBORS) {
        const ni = i + di;
        const nj = j + dj;
        if (!this.isAuxiliaryPassable(costMap, ni, nj, barriers)) continue;
        if (
          di !== 0 &&
          dj !== 0 &&
          (!this.isAuxiliaryPassable(costMap, i + di, j, barriers) ||
            !this.isAuxiliaryPassable(costMap, i, j + dj, barriers))
        ) {
          continue;
        }
        const nKey = packCell(ni, nj);
        const ng = g + stepLength(di, dj);
        if (ng >= (bestG.get(nKey) ?? Infinity)) continue;
        bestG.set(nKey, ng);
        open.push(ng + octileCells(ni, nj, goal[0], goal[1]), seq++, { i: ni, j: nj, g: ng });
      }
    }

    return Infinity;
  }

  /**
   * Bounded compaction when `zones.size >= maxZones`.
   * Protects home zone, active zone, return-route zones/passages, and critical
   * protected zones. Never invents fake connections.
   */
  private compactForSlot(nowMs: number, costMap?: CostMap): boolean {
    const protectedIds = this.computeProtectedZoneIds(nowMs);

    // Pass 1: Evict an unconfirmed tentative hypothesis with no traversed/verified passages.
    let tentativeVictim: ZoneInternal | undefined;
    for (const internal of this.zones.values()) {
      const node = internal.node;
      if (protectedIds.has(node.id)) continue;
      if (node.state !== 'tentative' || node.entered) continue;
      const incident = this.passages.getPassagesForZone(node.id, this.currentEpoch);
      const hasConfirmedPassage = incident.some(
        p => p.traversalsAB + p.traversalsBA > 0 || p.state === 'traversed' || p.state === 'verified',
      );
      if (hasConfirmedPassage) continue;

      if (
        !tentativeVictim ||
        node.discoveredAtMs < tentativeVictim.node.discoveredAtMs ||
        (node.discoveredAtMs === tentativeVictim.node.discoveredAtMs && node.id < tentativeVictim.node.id)
      ) {
        tentativeVictim = internal;
      }
    }
    if (tentativeVictim) {
      this.passages.removeCandidatePassagesForZone(tentativeVictim.node.id);
      this.zones.delete(tentativeVictim.node.id);
      this.connectivityDirty = true;
      return true;
    }

    // Pass 2: Merge a non-protected redundant zone that has a demonstrated direct
    // free-space geodesic connection to another zone (without wall detour or crossing a passage).
    if (costMap) {
      this.rebuildBarrierCells(costMap);
      let bestPair: { victim: ZoneInternal; host: ZoneInternal; dist: number } | undefined;

      for (const victim of this.zones.values()) {
        if (protectedIds.has(victim.node.id)) continue;
        const vAnchor = victim.node.anchors[0];
        if (!vAnchor) continue;

        for (const host of this.zones.values()) {
          if (host.node.id === victim.node.id) continue;
          const hAnchor = host.node.anchors[0];
          if (!hAnchor) continue;

          const euclid = dist2(vAnchor, hAnchor);
          const geo = this.astarGeodesicM(costMap, vAnchor, hAnchor, this.barrierCells);
          if (!Number.isFinite(geo)) continue;
          const isWallDetour =
            geo > this.options.minDetourGeodesicM &&
            euclid > 1e-3 &&
            geo / euclid > this.options.maxDetourRatio;
          if (isWallDetour) continue;

          if (
            !bestPair ||
            geo < bestPair.dist ||
            (geo === bestPair.dist && victim.node.id < bestPair.victim.node.id)
          ) {
            bestPair = { victim, host, dist: geo };
          }
        }
      }

      if (bestPair) {
        const { victim, host } = bestPair;
        for (const anchor of victim.node.anchors) {
          this.mergeAnchorIntoZone(host, anchor, nowMs, victim.node.entered, victim.node.protected);
        }
        for (const sector of victim.visitedSectors) host.visitedSectors.add(sector);
        host.node.visitedBins = host.visitedSectors.size;
        host.node.workDone = {
          distinctSectors: host.visitedSectors.size,
          confirmedAreaM2: host.node.workDone.confirmedAreaM2 + victim.node.workDone.confirmedAreaM2,
          visitSamples: host.node.workDone.visitSamples + victim.node.workDone.visitSamples,
        };
        this.passages.remapZoneId(victim.node.id, host.node.id);
        this.zones.delete(victim.node.id);
        this.connectivityDirty = true;
        return true;
      }
    }

    return false;
  }

  private computeProtectedZoneIds(nowMs: number): Set<number> {
    const protectedIds = new Set<number>();
    protectedIds.add(this.activeZoneIdValue);

    let homeId = 0;
    for (const internal of this.zones.values()) {
      if (internal.node.isHome || internal.node.protected) {
        protectedIds.add(internal.node.id);
      }
      if (internal.node.isHome) homeId = internal.node.id;
    }

    // Protect all zones along the return route from active zone to home.
    if (this.activeZoneIdValue !== homeId && this.zones.has(homeId)) {
      const returnRoutes = this.planZoneRoute(this.activeZoneIdValue, homeId, {
        nowMs,
        maxAlternatives: 1,
        includeBlockedAsFallback: true,
      });
      const bestReturn = returnRoutes[0];
      if (bestReturn) {
        for (const zid of bestReturn.zoneIds) protectedIds.add(zid);
      }
    }

    return protectedIds;
  }

  private runSingleDijkstra(
    fromZone: number,
    toZone: number,
    nowMs: number,
    excludedPassages: ReadonlySet<number>,
    excludedZones: ReadonlySet<number>,
    startPose: Point2D | undefined,
    costMap: CostMap | undefined,
    includeBlockedAsFallback: boolean,
  ): ZoneRoute | undefined {
    type State = {
      zoneId: number;
      pose: Point2D;
      incomingDir?: Point2D;
      steps: ZoneRouteStep[];
      zoneIds: number[];
      passageIds: number[];
      physicalDistanceM: number;
      weightedCost: number;
    };

    const startAnchor = startPose ?? this.zones.get(fromZone)?.node.anchors[0];
    if (!startAnchor) return undefined;

    const open = new MinHeap<State>();
    const bestCost = new Map<number, number>();
    let seq = 0;

    bestCost.set(fromZone, 0);
    open.push(0, seq++, {
      zoneId: fromZone,
      pose: startAnchor,
      steps: [],
      zoneIds: [fromZone],
      passageIds: [],
      physicalDistanceM: 0,
      weightedCost: 0,
    });

    while (open.size > 0) {
      const current = open.pop()!.value;
      if (current.weightedCost > (bestCost.get(current.zoneId) ?? Infinity)) continue;

      if (current.zoneId === toZone) {
        return {
          fromZone,
          toZone,
          epoch: this.currentEpoch,
          zoneIds: current.zoneIds,
          passageIds: current.passageIds,
          steps: current.steps,
          physicalDistanceM: current.physicalDistanceM,
          weightedCost: current.weightedCost,
        };
      }

      const edges = this.outgoingEdges(
        current.zoneId,
        current.pose,
        current.incomingDir,
        nowMs,
        excludedPassages,
        excludedZones,
        costMap,
        includeBlockedAsFallback,
      );

      for (const edge of edges) {
        const nextCost = current.weightedCost + edge.edgeCost;
        if (nextCost >= (bestCost.get(edge.toZone) ?? Infinity)) continue;
        bestCost.set(edge.toZone, nextCost);

        const dirVec: Point2D =
          edge.direction === 'AtoB'
            ? edge.passage.normal
            : { x: -edge.passage.normal.x, y: -edge.passage.normal.y };

        const step: ZoneRouteStep = {
          passageId: edge.passage.id,
          fromZone: current.zoneId,
          toZone: edge.toZone,
          direction: edge.direction,
          entryPoint: edge.entryPoint,
          center: edge.passage.center,
          exitPoint: edge.exitPoint,
          physicalDistanceM: edge.physicalDistanceM,
          edgeCost: edge.edgeCost,
        };

        open.push(nextCost, seq++, {
          zoneId: edge.toZone,
          pose: edge.exitPoint,
          incomingDir: dirVec,
          steps: [...current.steps, step],
          zoneIds: [...current.zoneIds, edge.toZone],
          passageIds: [...current.passageIds, edge.passage.id],
          physicalDistanceM: current.physicalDistanceM + edge.physicalDistanceM,
          weightedCost: nextCost,
        });
      }
    }

    return undefined;
  }

  private outgoingEdges(
    zoneId: number,
    fromPose: Point2D,
    incomingDir: Point2D | undefined,
    nowMs: number,
    excludedPassages: ReadonlySet<number>,
    excludedZones: ReadonlySet<number>,
    costMap: CostMap | undefined,
    includeBlockedAsFallback: boolean,
  ): DijkstraEdgeCandidate[] {
    const result: DijkstraEdgeCandidate[] = [];
    const passages = [...this.passages.getPassagesForZone(zoneId, this.currentEpoch)].sort(
      (a, b) => a.id - b.id,
    );

    for (const passage of passages) {
      if (passage.state === 'rejected') continue;
      if (excludedPassages.has(passage.id)) continue;
      if (passage.a === null || passage.b === null || passage.a === passage.b) continue;

      const blocked = this.passages.isTemporarilyBlocked(passage, nowMs);
      if (blocked && !includeBlockedAsFallback) continue;

      const isAtoB = passage.a === zoneId;
      const toZone = isAtoB ? passage.b : passage.a;
      if (!this.zones.has(toZone) || excludedZones.has(toZone)) continue;

      const direction: CrossingDirection = isAtoB ? 'AtoB' : 'BtoA';
      const entryPoint = isAtoB ? passage.approachA : passage.approachB;
      const exitPoint = isAtoB ? passage.approachB : passage.approachA;

      let physicalDistanceM =
        dist2(fromPose, entryPoint) +
        dist2(entryPoint, passage.center) +
        dist2(passage.center, exitPoint);

      if (costMap) {
        const legPlan = planRoute(costMap, fromPose, exitPoint);
        if (!legPlan.ok) continue;
        physicalDistanceM = Math.max(physicalDistanceM, legPlan.cost * costMap.res);
      }

      const transitTimeS = Math.max(0.1, physicalDistanceM / this.options.nominalTransitSpeedMps);

      // Entry turn penalty relative to incoming travel direction.
      const passageDir: Point2D = isAtoB
        ? passage.normal
        : { x: -passage.normal.x, y: -passage.normal.y };
      let turnCost = 0;
      if (incomingDir) {
        const cosAngle = Math.max(
          -1,
          Math.min(1, incomingDir.x * passageDir.x + incomingDir.y * passageDir.y),
        );
        turnCost = this.options.turnCostWeight * (Math.acos(cosAngle) / Math.PI);
      }

      // Uncertainty cost by passage verification state.
      let uncertaintyCost = 0;
      if (passage.state === 'traversed') {
        uncertaintyCost = 0.35 * this.options.passageUncertaintyWeight;
      } else if (passage.state === 'candidate') {
        uncertaintyCost = this.options.passageUncertaintyWeight;
      } else if (passage.state === 'temporarilyBlocked') {
        uncertaintyCost = 2.0 * this.options.passageUncertaintyWeight;
      }

      // Narrow passage penalty (wider doors are preferred when costs are comparable).
      const effectiveClearance = Math.max(0.02, passage.spanM - 2 * MAP_PARAMS.rRobot);
      const narrowPenalty =
        effectiveClearance < 0.45
          ? this.options.passageNarrowPenaltyWeight * ((0.45 - effectiveClearance) / 0.45)
          : 0;

      // Failure & active block penalty (always >= 0).
      const failureCost =
        passage.recentFailures * this.options.passageFailureWeight + (blocked ? 50 : 0);

      const edgeCost = transitTimeS + turnCost + uncertaintyCost + narrowPenalty + failureCost;

      result.push({
        passage,
        toZone,
        direction,
        entryPoint,
        exitPoint,
        physicalDistanceM,
        edgeCost,
      });
    }

    return result;
  }
}

function routeKey(route: ZoneRoute): string {
  return route.passageIds.join(',');
}

function prefixMatches(full: readonly number[], prefix: readonly number[]): boolean {
  for (let i = 0; i < prefix.length; i++) {
    if (full[i] !== prefix[i]) return false;
  }
  return true;
}

function compareRoutes(a: ZoneRoute, b: ZoneRoute): number {
  if (a.weightedCost !== b.weightedCost) return a.weightedCost - b.weightedCost;
  if (a.physicalDistanceM !== b.physicalDistanceM) return a.physicalDistanceM - b.physicalDistanceM;
  const len = Math.min(a.passageIds.length, b.passageIds.length);
  for (let i = 0; i < len; i++) {
    if (a.passageIds[i] !== b.passageIds[i]) return a.passageIds[i]! - b.passageIds[i]!;
  }
  return a.passageIds.length - b.passageIds.length;
}
