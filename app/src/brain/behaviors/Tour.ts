import { planRoute, type PlanSuccess, type Waypoint } from '../planning';
import { GoTo } from './GoTo';
import { ReturnHome } from './ReturnHome';
import type { Behavior, BehaviorContext, BehaviorResult } from './types';

/**
 * Tour: drives around on floor the robot has already explored, without mapping anything new.
 * It picks a target on known free floor, preferring places it has visited least, drives there on a
 * route that stays on known floor (safeRoute), and repeats. When its time runs out, or on request,
 * it goes home and docks. Walls the explorer assumed are part of the map, so routes keep off them.
 */
export type TourOptions = {
  /** How long to tour before going home (ms). */
  durationMs?: number;
  /** Seed for the choice among equally good targets, so each tour takes a different path. */
  seed?: number;
};

export const TOUR_PARAMS = {
  durationMs: 90_000,
  /** Targets are sampled on this lattice (m). */
  latticeM: 0.15,
  /** Area scanned around home for targets (m, half side). */
  scanHalfM: 4,
  /** A target needs no wall or assumed wall within this distance (m). */
  clearanceM: 0.16,
  /** Known free floor: log-odds below this. */
  freeBelow: -0.2,
  /** Visit memory bins (m). */
  binM: 0.4,
  /** Nearest and farthest target from the robot (m). */
  minHopM: 0.6,
  maxHopM: 2.6,
  /** Routes tried per pick, best scored first. */
  maxPlans: 10,
  /** Targets within this distance of a failed one are skipped (m). */
  failRadiusM: 0.2,
  /** When no route stays fully on known floor, accept one with at most this much unexplored floor (m). */
  maxUnknownM: 0.35,
  /** Extra route cost for cells this close to a mapped obstacle (m), so tours keep a margin from chair and table legs. */
  marginM: 0.14,
  marginPenalty: 4,
  /** Route straightening: clearance from mapped obstacles and unexplored floor allowed on a straight stretch (m). */
  lineClearM: 0.14,
  lineUnknownM: 0.05,
};

const P_FREE = -0.05;

export class Tour implements Behavior {
  readonly name = 'Tour' as const;
  private readonly durationMs: number;
  private rng: number;
  private startedAt?: number;
  private goTo?: GoTo;
  private home?: ReturnHome;
  private returnRequested = false;
  private readonly visits = new Map<string, number>();
  private readonly failed: Waypoint[] = [];
  private lastPose?: Waypoint;
  private emptyPicks = 0;
  /** Targets reached and failed, for the HUD and tests. */
  readonly stats = { reached: 0, failed: 0, contacts: 0 };

  constructor(options: TourOptions = {}) {
    this.durationMs = options.durationMs ?? TOUR_PARAMS.durationMs;
    this.rng = ((options.seed ?? 1) * 2654435761) >>> 0 || 1;
  }

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.home ? this.home.plannedRoute : this.goTo?.plannedRoute;
  }

  get target(): Waypoint | undefined {
    return this.home ? undefined : this.goTo?.target;
  }

  get returning(): boolean {
    return this.home !== undefined;
  }

  requestReturn(): void {
    this.returnRequested = true;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    this.startedAt ??= ctx.nowMs;
    this.remember(ctx.pose);
    if (ctx.collision && !ctx.duringAnimation) this.stats.contacts++;

    if (!this.home && (this.returnRequested || ctx.nowMs - this.startedAt >= this.durationMs)) {
      this.goTo = undefined;
      this.home = new ReturnHome();
    }
    if (this.home) return this.home.step(ctx);

    if (this.goTo) {
      const result = this.goTo.step(ctx);
      if (result.status === 'running') return result;
      if (result.status === 'succeeded') this.stats.reached++;
      else { this.stats.failed++; this.failed.push(this.goTo.target); }
      this.goTo = undefined;
    }

    const route = this.pick(ctx);
    if (!route && ++this.emptyPicks < 3) return { command: { kind: 'stop' }, status: 'running' };
    if (!route) {
      // Nothing left that can be reached on known floor: go home.
      this.home = new ReturnHome();
      return this.home.step(ctx);
    }
    this.emptyPicks = 0;
    this.goTo = new GoTo(route.target, { safeRoute: true, initialRoute: { ...route.plan, waypoints: this.shortcut(ctx, route.plan.waypoints) } });
    return this.goTo.step(ctx);
  }

  private random(): number {
    this.rng = (Math.imul(this.rng ^ (this.rng >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return this.rng / 2 ** 32;
  }

  private binKey(p: Waypoint): string {
    return `${Math.floor(p.x / TOUR_PARAMS.binM)},${Math.floor(p.y / TOUR_PARAMS.binM)}`;
  }

  private remember(pose: Waypoint): void {
    if (this.lastPose && Math.hypot(pose.x - this.lastPose.x, pose.y - this.lastPose.y) < 0.05) return;
    this.lastPose = { x: pose.x, y: pose.y };
    const key = this.binKey(pose);
    this.visits.set(key, (this.visits.get(key) ?? 0) + 1);
  }

  /** Known free floor with no wall within the clearance. */
  private safeSpot(ctx: BehaviorContext, x: number, y: number): boolean {
    const res = ctx.grid.res;
    const ci = Math.floor(x / res), cj = Math.floor(y / res);
    if (ctx.grid.get(ci, cj) >= TOUR_PARAMS.freeBelow) return false;
    const n = Math.ceil(TOUR_PARAMS.clearanceM / res);
    for (let dj = -n; dj <= n; dj++) {
      for (let di = -n; di <= n; di++) {
        if (Math.hypot(di, dj) * res > TOUR_PARAMS.clearanceM) continue;
        if (ctx.grid.get(ci + di, cj + dj) > 0.3) return false;
      }
    }
    return true;
  }

  private pick(ctx: BehaviorContext): { target: Waypoint; plan: PlanSuccess } | undefined {
    const P = TOUR_PARAMS;
    const scored: { p: Waypoint; score: number }[] = [];
    for (let y = -P.scanHalfM; y <= P.scanHalfM; y += P.latticeM) {
      for (let x = -P.scanHalfM; x <= P.scanHalfM; x += P.latticeM) {
        const d = Math.hypot(x - ctx.pose.x, y - ctx.pose.y);
        if (d < P.minHopM || d > P.maxHopM) continue;
        if (this.failed.some(f => Math.hypot(f.x - x, f.y - y) < P.failRadiusM)) continue;
        if (!this.safeSpot(ctx, x, y)) continue;
        const visits = this.visits.get(this.binKey({ x, y })) ?? 0;
        // Fewest visits first, a little reward for going farther, and noise so tours differ.
        scored.push({ p: { x, y }, score: -visits + 0.4 * d + 1.5 * this.random() });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    ctx.costMap.sync(ctx.grid);
    const top = scored.slice(0, P.maxPlans);
    const margin = this.marginPenalty(ctx);
    for (const { p } of top) {
      const plan = planRoute(ctx.costMap, ctx.pose, p, { safeRoute: true, predictedPenalty: margin });
      if (plan.ok) return { target: p, plan };
    }
    // Known floor is often a set of thin trails; allow short hops over floor it has not driven on.
    for (const { p } of top) {
      const plan = planRoute(ctx.costMap, ctx.pose, p, { predictedPenalty: margin });
      if (plan.ok && this.unknownLength(ctx, plan.waypoints) <= P.maxUnknownM) return { target: p, plan };
      this.failed.push(p);
    }
    return undefined;
  }

  private marginPenalty(ctx: BehaviorContext): (i: number, j: number) => number {
    const n = Math.ceil(TOUR_PARAMS.marginM / ctx.grid.res);
    const cache = new Map<number, number>();
    return (i, j) => {
      const key = i * 100_003 + j;
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
      let near = 0;
      for (let dj = -n; dj <= n && !near; dj++) {
        for (let di = -n; di <= n; di++) {
          if (Math.hypot(di, dj) * ctx.grid.res > TOUR_PARAMS.marginM) continue;
          if (ctx.grid.get(i + di, j + dj) > 0.5) { near = TOUR_PARAMS.marginPenalty; break; }
        }
      }
      cache.set(key, near);
      return near;
    };
  }

  /** Straightens a route that follows old zigzag trails: skips waypoints while the straight line stays clear. */
  private shortcut(ctx: BehaviorContext, route: readonly Waypoint[]): Waypoint[] {
    if (route.length < 3) return [...route];
    const out: Waypoint[] = [route[0]!];
    let k = 0;
    while (k < route.length - 1) {
      let next = k + 1;
      for (let m = route.length - 1; m > k + 1; m--) {
        if (this.clearLine(ctx, route[k]!, route[m]!)) { next = m; break; }
      }
      out.push(route[next]!);
      k = next;
    }
    return out;
  }

  private clearLine(ctx: BehaviorContext, a: Waypoint, b: Waypoint): boolean {
    const res = ctx.grid.res;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(1, Math.ceil(len / (res / 2)));
    const r = Math.ceil(TOUR_PARAMS.lineClearM / res);
    let unknown = 0;
    for (let s = 0; s <= n; s++) {
      const x = a.x + (b.x - a.x) * s / n, y = a.y + (b.y - a.y) * s / n;
      const ci = Math.floor(x / res), cj = Math.floor(y / res);
      if (ctx.grid.get(ci, cj) >= P_FREE) unknown += len / n;
      if (unknown > TOUR_PARAMS.lineUnknownM) return false;
      for (let dj = -r; dj <= r; dj++) {
        for (let di = -r; di <= r; di++) {
          if (Math.hypot(di, dj) * res <= TOUR_PARAMS.lineClearM && ctx.grid.get(ci + di, cj + dj) > 0.3) return false;
        }
      }
    }
    return true;
  }

  private unknownLength(ctx: BehaviorContext, route: readonly Waypoint[]): number {
    const res = ctx.grid.res;
    let unknown = 0;
    for (let k = 1; k < route.length; k++) {
      const a = route[k - 1]!, b = route[k]!;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const n = Math.max(1, Math.ceil(len / (res / 2)));
      for (let s = 0; s < n; s++) {
        const x = a.x + (b.x - a.x) * (s + 0.5) / n, y = a.y + (b.y - a.y) * (s + 0.5) / n;
        if (ctx.grid.get(Math.floor(x / res), Math.floor(y / res)) >= P_FREE) unknown += len / n;
      }
    }
    return unknown;
  }
}
