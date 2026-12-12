import { AutonomyController, type BehaviorCommand, type BrainEvent } from '../../app/src/brain/behaviors';
import { BaselineMapper, type BaselineEvent } from '../../app/src/brain/map/BaselineMapper';
import type { Point } from '../../app/src/brain/map/params';
import { contactPoint } from '../../app/src/brain/map/raster';
import { CostMap } from '../../app/src/brain/planning';
import type { SensorSample } from '../../app/src/protocol';
import { wrapRad, yawDegToThetaRad } from '../../app/src/shared/angles';
import { MPS_PER_SPEED_UNIT } from '../../app/src/shared/speed';
import type { SimEvent } from '../../app/src/sim/Simulator';
import type { NavigationBrainLine } from '../replay/framesSchema';

const BRAIN_INTERVAL_MS = 500;

export type AutonomyIntent = { behavior: 'explore' } | { behavior: 'goto'; target: Point };
type SimBrainEvent = BaselineEvent | BrainEvent | { kind: 'SimContact'; t: number; known: boolean };
export type SimBrainLine = Omit<NavigationBrainLine, 'events'> & { events: SimBrainEvent[] };

export class SimAutonomy {
  private readonly controller = new AutonomyController();
  private readonly costMap = new CostMap();
  private lastSample?: SensorSample;
  private lastSampleAtMs = 0;
  private lastOdometry?: { x: number; y: number; theta: number };
  private initialYaw?: number;
  private impactDirRad?: number;
  private commandedSpeedMps = 0;
  private newObstacle = false;
  private nextBrainAt = 0;
  private readonly events: SimBrainEvent[] = [];

  constructor(intent: AutonomyIntent, private readonly maxSpeed: number, private readonly batteryState: number,
    private readonly mapper = new BaselineMapper()) {
    if (intent.behavior === 'explore') this.controller.startExplore();
    else this.controller.startGoTo(intent.target);
  }

  get name(): string {
    const { mode, wallFollowSide } = this.controller;
    return mode === 'idle' ? 'manual' : wallFollowSide ? `WallFollow:${wallFollowSide}` : mode;
  }

  observe(event: SimEvent): void {
    if (event.kind === 'sample') {
      this.lastSampleAtMs = event.t;
      const { locatorX, locatorY, yaw } = this.lastSample = event.sample;
      if (locatorX == null || locatorY == null) return;
      if (yaw != null) this.initialYaw ??= yaw;
      const previous = this.lastOdometry;
      const theta = yaw == null ? (previous?.theta ?? this.mapper.pose.theta) : yawDegToThetaRad(yaw, this.initialYaw ?? yaw);
      const current = this.lastOdometry = { x: locatorX / 100, y: locatorY / 100, theta };
      this.mapper.step({ nowMs: event.t, odometry: previous && {
        dx: current.x - previous.x, dy: current.y - previous.y, dTheta: wrapRad(current.theta - previous.theta),
      } });
    } else {
      const { ax, ay } = event.collision;
      // The simulator reports the outward normal: +X to the robot's right, +Y forward.
      const relativeImpact = Math.atan2(ax, -ay);
      this.impactDirRad = wrapRad(this.mapper.pose.theta + relativeImpact);
      const { grid, params } = this.mapper;
      const point = contactPoint(this.mapper.pose, relativeImpact, params);
      const i = Math.floor(point.x / grid.res);
      const j = Math.floor(point.y / grid.res);
      // Count only occupancy that predates this contact.
      this.events.push({ kind: 'SimContact', t: event.t, known: grid.get(i, j) > params.tauOcc });
      this.mapContact(event.t, this.controller.wallFollowSide !== undefined);
    }
  }

  step(t: number): { command: BehaviorCommand; brain?: SimBrainLine; reanchor: boolean } {
    const { vx, vy, ax, ay, az } = this.lastSample ?? {};
    const fromWallFollow = this.controller.wallFollowSide !== undefined;
    const result = this.controller.step({
      nowMs: t, pose: this.mapper.pose, grid: this.mapper.grid, costMap: this.costMap, telemetryAgeMs: t - this.lastSampleAtMs,
      confidence: 1, lost: false, collision: this.impactDirRad !== undefined,
      impactDirRad: this.impactDirRad ?? this.mapper.pose.theta,
      measuredSpeedMps: Math.hypot(vx ?? 0, vy ?? 0) / 1000, commandedSpeedMps: this.commandedSpeedMps,
      accel: ax != null && ay != null && az != null ? { ax, ay, az } : undefined,
      batteryState: this.batteryState, maxSpeed: this.maxSpeed, newObstacle: this.newObstacle,
    });
    this.impactDirRad = undefined;
    this.newObstacle = false;
    this.events.push(...(result.events ?? []));
    const softCollision = !!result.events?.some(event => event.kind === 'SoftCollision');
    if (softCollision) this.mapContact(t, fromWallFollow);
    const reanchor = !!result.events?.some(event => event.kind === 'ReanchorRequested');
    if (reanchor) this.events.push(this.mapper.reanchor(t));

    const { command } = result;
    if (command.kind !== 'none') this.commandedSpeedMps = command.kind === 'roll' ? command.speed * MPS_PER_SPEED_UNIT : 0;
    return { command, brain: this.snapshot(t, softCollision), reanchor };
  }

  snapshot(t: number, softCollision = false): SimBrainLine | undefined {
    if (t < this.nextBrainAt && !this.events.length) return;
    this.nextBrainAt = t + BRAIN_INTERVAL_MS;
    return {
      t, k: 'brain', pose: this.mapper.pose, spread: 0, mode: this.name, events: this.events.splice(0),
      plannedRoute: points(this.controller.plannedRoute), frontiers: points(this.controller.frontiers),
      ...(softCollision && { softCollision }),
    };
  }

  private mapContact(t: number, fromWallFollow: boolean): void {
    const events: BaselineEvent[] = this.mapper.step({ nowMs: t, collisions: [{ fromWallFollow }] });
    this.events.push(...events);
    this.newObstacle ||= events.some(event => event.kind === 'NewObstacle');
  }
}

function points(points: readonly Point[] = []): [number, number][] {
  return points.map(({ x, y }) => [x, y]);
}
