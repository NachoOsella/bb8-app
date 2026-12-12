import { wrapRad } from '../../shared/angles';
import { ChunkedGrid } from './ChunkedGrid';
import { MAP_PARAMS, type MapParams, type Point, type Pose } from './params';
import { contactPoint, discCells, hasOccupiedWithin, markHitAheadOfTangent, markWallSegment, newDiscCells } from './raster';

const HOME: Readonly<Pose> = { x: 0, y: 0, theta: Math.PI / 2 };
const SET_POSE_SEGMENT_BREAK_M = 0.1;

export type OdometryDelta = { dx: number; dy: number; dTheta: number };
export type BaselineCollision = { duringAnimation?: boolean; fromWallFollow?: boolean };
export type BaselineEvent =
  | { kind: 'NewObstacle' | 'KnownObstacleHit'; x: number; y: number; t: number }
  | { kind: 'Reanchored'; t: number };

export class BaselineMapper {
  readonly grid: ChunkedGrid;
  private current: Readonly<Pose> = HOME;
  private previousContact?: Point;
  private readonly recent: (OdometryDelta & { start: number; end: number })[] = [];
  private nowMs = 0;
  private lastOdometryAt = 0;

  /** A loaded room map (doc 07 §10) is shared copy-on-write; this session starts at home on it. */
  constructor(readonly params: MapParams = MAP_PARAMS, initialGrid?: ChunkedGrid) {
    this.grid = initialGrid?.cloneForOwner(0) ?? new ChunkedGrid(0, params.res, params.lMin, params.lMax);
  }

  get pose(): Readonly<Pose> {
    return this.current;
  }

  step(input: { nowMs: number; odometry?: OdometryDelta; collisions?: readonly BaselineCollision[] }): BaselineEvent[] {
    const { nowMs, odometry, collisions } = input;
    const { res, rRobot, lFree, knownHitRadius, tauOcc, recentMotionWindowMs } = this.params;
    const oldest = nowMs - recentMotionWindowMs;
    const prev = this.current;
    if (odometry) {
      const { dx, dy, dTheta } = odometry;
      this.current = { x: prev.x + dx, y: prev.y + dy, theta: wrapRad(prev.theta + dTheta) };
      if (dx !== 0 || dy !== 0) this.recent.push({ ...odometry, start: this.lastOdometryAt, end: nowMs });
      this.lastOdometryAt = nowMs;
    }
    this.nowMs = nowMs;
    while (this.recent[0] && this.recent[0].end <= oldest) this.recent.shift();

    const hits = collisions?.filter(collision => !collision.duringAnimation) ?? [];
    const phi = hits.length ? this.impactDirection(oldest) : 0;
    const point = hits.length ? contactPoint(this.current, phi, this.params) : undefined;
    const known = point && hasOccupiedWithin(this.grid, point.x, point.y, knownHitRadius, tauOcc);
    for (const [i, j] of newDiscCells(prev, this.current, rRobot, res)) this.grid.add(i, j, lFree);
    if (!point) return [];
    const events: BaselineEvent[] = [];
    for (const collision of hits) {
      events.push({ kind: known ? 'KnownObstacleHit' : 'NewObstacle', ...point, t: nowMs });
      for (const [i, j] of discCells(this.current.x, this.current.y, rRobot, res)) this.grid.add(i, j, lFree);
      markHitAheadOfTangent(this.grid, this.current, phi, this.params);
      if (collision.fromWallFollow && this.previousContact) {
        markWallSegment(this.grid, this.previousContact, point, this.params);
      }
      this.previousContact = collision.fromWallFollow ? point : undefined;
    }
    return events;
  }

  /**
   * Moves the pose without painting free space: a localization correction re-estimated where BB-8 has
   * been (doc 21). A large move also ends the wall-follow segment, so no wall joins the two frames.
   */
  setPose(pose: Readonly<Pose>, nowMs = this.nowMs): void {
    if (![pose.x, pose.y, pose.theta].every(Number.isFinite)) return;
    if (Math.hypot(pose.x - this.current.x, pose.y - this.current.y) > SET_POSE_SEGMENT_BREAK_M) this.previousContact = undefined;
    this.current = { x: pose.x, y: pose.y, theta: wrapRad(pose.theta) };
    this.nowMs = nowMs;
    this.lastOdometryAt = nowMs;
  }

  reanchor(nowMs = this.nowMs): BaselineEvent {
    this.nowMs = nowMs;
    this.lastOdometryAt = nowMs;
    this.current = HOME;
    this.recent.length = 0;
    this.previousContact = undefined;
    return { kind: 'Reanchored', t: nowMs };
  }

  private impactDirection(oldest: number): number {
    let dx = 0;
    let dy = 0;
    for (const motion of this.recent) {
      const fraction = motion.start < oldest ? (motion.end - oldest) / (motion.end - motion.start) : 1;
      dx += motion.dx * fraction;
      dy += motion.dy * fraction;
    }
    return dx === 0 && dy === 0 ? 0 : wrapRad(Math.atan2(dy, dx) - this.current.theta);
  }
}
