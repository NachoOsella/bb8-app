import { LOG_ODDS_SCALE } from '../../shared/mapPalette';
import { CHUNK_SIZE } from '../map/ChunkedGrid';
import { MAP_PARAMS } from '../map/params';
import { PLANNING_PARAMS, planRoute, type GridCell, type Waypoint } from '../planning';
import { GoTo } from './GoTo';
import { direction, distance, driveToward } from './motion';
import type { Behavior, BehaviorContext, BehaviorResult } from './types';

const RELOCALIZE_TIMEOUT_MS = 30_000;
const SCAN_INTERVAL_MS = 2_000;

export class Relocalize implements Behavior {
  readonly name = 'Relocalize' as const;
  private startedAt?: number;
  private nextScan = -Infinity;
  private obstacle?: Waypoint;
  private approach?: GoTo;
  private touching = false;

  get plannedRoute(): readonly Waypoint[] | undefined {
    return this.approach?.plannedRoute;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    this.startedAt ??= ctx.nowMs;
    if (!ctx.lost) return { command: { kind: 'stop' }, status: 'succeeded' };
    if (ctx.nowMs - this.startedAt >= RELOCALIZE_TIMEOUT_MS) return { command: { kind: 'stop' }, status: 'failed' };

    if (!this.obstacle && ctx.nowMs >= this.nextScan) {
      this.nextScan = ctx.nowMs + SCAN_INTERVAL_MS;
      this.findObstacle(ctx);
    }
    if (!this.obstacle || this.touching) return { command: { kind: 'stop' }, status: 'running' };

    if (this.approach) {
      const result = this.approach.step(ctx);
      if (result.status === 'running') return result;
      this.approach = undefined;
    }
    if (ctx.collision && !ctx.duringAnimation) {
      this.touching = true;
      return { command: { kind: 'stop' }, status: 'running' };
    }
    return {
      command: driveToward(PLANNING_PARAMS.vMapping, direction(ctx.pose, this.obstacle), ctx.pose.theta),
      status: 'running',
    };
  }

  private findObstacle(ctx: BehaviorContext): void {
    ctx.costMap.sync(ctx.grid);
    let nearest: GridCell | undefined;
    let minDistance = Infinity;
    ctx.grid.forEachChunk((cx, cy, _revision, data) => {
      for (let k = 0; k < data.length; k++) {
        if (data[k]! / LOG_ODDS_SCALE <= MAP_PARAMS.tauOcc) continue;
        const i = cx * CHUNK_SIZE + k % CHUNK_SIZE;
        const j = cy * CHUNK_SIZE + Math.floor(k / CHUNK_SIZE);
        const point = ctx.costMap.cellToWorld(i, j);
        const d = distance(ctx.pose, point);
        if (d < minDistance) {
          minDistance = d;
          nearest = [i, j];
          this.obstacle = point;
        }
      }
    });
    const obstacle = this.obstacle;
    if (!nearest || !obstacle) return;
    const [i, j] = nearest;
    const radius = ctx.costMap.params.hardInflationCells + 1;
    const neighbors: Waypoint[] = [];
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if ((dx !== 0 || dy !== 0) && Number.isFinite(ctx.costMap.traversalCost(i + dx, j + dy))) {
          neighbors.push(ctx.costMap.cellToWorld(i + dx, j + dy));
        }
      }
    }
    neighbors.sort((a, b) => distance(a, obstacle) - distance(b, obstacle) ||
      distance(a, ctx.pose) - distance(b, ctx.pose));
    for (const target of neighbors) {
      const route = planRoute(ctx.costMap, ctx.pose, target);
      if (route.ok) {
        this.approach = new GoTo(target, {
          initialRoute: route, arrivalRadiusM: ctx.costMap.res / 2, speed: PLANNING_PARAMS.vMapping,
        });
        return;
      }
    }
  }
}
