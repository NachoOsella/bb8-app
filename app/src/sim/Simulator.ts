import {
  ACCEL_SCALE, BYTE_MASK, DEFAULT_COLLISION, DEFAULT_STREAMING, fieldsForMasks,
  type CollisionConfig, type CollisionData, type SensorSample, type StreamingConfig,
} from '../protocol';
import { headingToThetaRad, norm360, wrapRad, YAW_SIGN } from '../shared/angles';
import { stepDrive, type DriveDynamics, type DriveState } from '../shared/dynamics';
import { createRng, type Rng } from '../shared/rng';
import { MPS_PER_SPEED_UNIT } from '../shared/speed';
import { RoomGeometry, roomInMapFrame } from './geometry';
import { encodeCollision, encodeSample, signed16 } from './packets';
import { DEFAULT_SIM_NOISE, type Room, type SimNoiseParams, type SimPose, type TruthData, type TruthGrid } from './types';

const RADIUS_M = 0.035; // doc 07 §5.1
const STEP_MS = 10;
const MAX_ACCEL = 1.1; // m/s²
const TURN_RATE = 420 * Math.PI / 180; // rad/s
const MAX_STREAM_HZ = 400; // doc 04 §6.1
const BOUNCE_MS = 65;
const BOUNCE_SPEED = 0.06; // m/s
const COLLISION_DEAD_UNIT_MS = 10; // doc 04 §8.2
const HOME: Readonly<SimPose> = { x: 0, y: 0, theta: Math.PI / 2 };
/** Realistic dynamics only: inward speed below this is sliding contact, not an impact (doc 20 §2). */
const DYN_IMPACT_SPEED = 0.02; // m/s
const DYN_RESTITUTION = 0.2;

type PendingCommand = { at: number; theta: number; speed: number; go: boolean };
type ObservedState = { t: number; yaw: number; locatorX: number; locatorY: number; vx: number; vy: number };

export type SimEvent = { t: number; rx?: Uint8Array } & (
  | { kind: 'sample'; sample: SensorSample }
  | { kind: 'collision'; collision: CollisionData }
);

export class Simulator {
  private readonly room: Room;
  private geometry: RoomGeometry;
  private readonly rng: Rng;
  private readonly noise: Readonly<SimNoiseParams>;
  private readonly trajectory: (SimPose & { t: number })[] = [{ ...HOME, t: 0 }];
  private truthGrid?: TruthGrid;
  private now = 0;
  private x = 0;
  private y = 0;
  private theta = HOME.theta;
  private target = HOME.theta;
  private headingOffset = 0;
  private targetVelocity = 0;
  private velocity = 0;
  private locatorX = 0;
  private locatorY = 0;
  private vx = 0;
  private vy = 0;
  private yawBias = 0;
  private bounceUntil = 0;
  private bounceX = 0;
  private bounceY = 0;
  private nextCollisionAt = 0;
  private nextSampleAt = 0;
  private sampleInterval = 0;
  private samplesLeft = 0;
  private fields = fieldsForMasks(DEFAULT_STREAMING.mask, DEFAULT_STREAMING.mask2);
  private collisionConfig: CollisionConfig = DEFAULT_COLLISION;
  private impacts = 0;
  // Realistic dynamics (opt-in, doc 20 §2). Absent: the original ideal kinematics, bit for bit.
  private readonly dynamics?: Readonly<DriveDynamics>;
  private readonly drive: DriveState = { theta: HOME.theta, omega: 0, vx: 0, vy: 0, speedRate: 0 };
  private readonly pending: PendingCommand[] = [];
  private active: Omit<PendingCommand, 'at'> = { theta: HOME.theta, speed: 0, go: false };
  private readonly observed: ObservedState[] = [];

  /**
   * `dynamics` turns on the realistic plant (shared/dynamics.ts, e.g. from randomDynamics(rng)): commands
   * land after actuationLatency, sensor samples describe the state observationLatency ago, speed and heading
   * follow second-order loops with accel/brake limits, and sideways momentum carries through turns.
   */
  constructor(room: Room, readonly seed: number, noise: Partial<SimNoiseParams> = {}, dynamics?: Readonly<DriveDynamics>) {
    this.room = roomInMapFrame(room);
    this.geometry = new RoomGeometry(this.room);
    this.rng = createRng(seed);
    this.noise = { ...DEFAULT_SIM_NOISE, ...noise };
    if (dynamics) this.dynamics = { ...dynamics };
    this.configureStreaming();
  }

  /** Scenario change in map coordinates. Reject placements touching the robot. */
  placeCircle(x: number, y: number, r: number): boolean {
    if (![x, y, r].every(Number.isFinite) || r <= 0 || Math.hypot(this.x - x, this.y - y) <= r + RADIUS_M) return false;
    this.room.obstacles = [...this.room.obstacles, { type: 'circle', x, y, r }];
    this.geometry = new RoomGeometry(this.room);
    this.truthGrid = undefined;
    return true;
  }

  get nowMs(): number {
    return this.now;
  }

  /** Current true pose in the map frame, without copying the trajectory (training rewards, doc 18 §4). */
  get truePose(): Readonly<SimPose> {
    return { x: this.x, y: this.y, theta: this.theta };
  }

  /** True ground speed in m/s (evaluation only). */
  get trueSpeed(): number {
    return this.dynamics ? Math.hypot(this.drive.vx, this.drive.vy) : Math.abs(this.now < this.bounceUntil ? BOUNCE_SPEED : this.velocity);
  }

  /** Physical impacts so far (inward contact outside a bounce), whether or not the firmware reported them. */
  get impactCount(): number {
    return this.impacts;
  }

  /** True clearance between the robot surface and the nearest surface, capped at `max` (evaluation only). */
  clearance(max = 0.3): number {
    const hit = this.geometry.surface(this.x, this.y, RADIUS_M + max);
    return hit ? max - hit.depth : max;
  }

  roll(speed: number, headingDeg: number, go = true): void {
    if (this.dynamics) {
      this.pending.push({
        at: this.now + this.dynamics.actuationLatency * 1000,
        theta: wrapRad(headingToThetaRad(headingDeg) + this.headingOffset),
        speed: Math.max(-BYTE_MASK, Math.min(BYTE_MASK, speed)),
        go,
      });
      return;
    }
    this.target = go ? wrapRad(headingToThetaRad(headingDeg) + this.headingOffset) : this.theta;
    this.targetVelocity = go ? Math.max(-BYTE_MASK, Math.min(BYTE_MASK, speed)) * MPS_PER_SPEED_UNIT : 0;
  }

  setHeading(headingDeg: number): void {
    this.headingOffset = wrapRad(this.theta - headingToThetaRad(headingDeg));
  }

  resetLocator(xCm = 0, yCm = 0): void {
    this.locatorX = xCm / 100;
    this.locatorY = yCm / 100;
  }

  configureStreaming(config: StreamingConfig = DEFAULT_STREAMING): boolean {
    // The app parser supports a single sample per packet (doc 04 §6.5).
    if (config.m !== 1 || config.n === 0) return false;
    this.fields = fieldsForMasks(config.mask, config.mask2);
    this.sampleInterval = this.fields.length === 0 ? 0 : config.n * 1000 / MAX_STREAM_HZ;
    this.nextSampleAt = this.now + this.sampleInterval;
    this.samplesLeft = config.pcnt || Infinity;
    return true;
  }

  configureCollision(config: CollisionConfig = DEFAULT_COLLISION): void {
    this.collisionConfig = { ...config };
  }

  sample(): SensorSample {
    const state = this.dynamics ? this.delayedState() : this.currentState();
    // IMU yaw convention: doc 07 §2.1.
    const measuredYaw = norm360(Math.round((state.yaw - HOME.theta) * 180 / Math.PI / YAW_SIGN));
    return {
      yaw: measuredYaw > 180 ? measuredYaw - 360 : measuredYaw,
      ax: 0, ay: 0, az: 0,
      locatorX: signed16(state.locatorX * 100), locatorY: signed16(state.locatorY * 100),
      vx: signed16(state.vx * 1000), vy: signed16(state.vy * 1000),
    };
  }

  step(dtMs: number, withRx = false): SimEvent[] {
    if (!Number.isFinite(dtMs) || dtMs <= 0) throw new RangeError('Simulation step must be positive and finite');
    const end = this.now + dtMs;
    const events: SimEvent[] = [];
    while (this.now < end) {
      const streaming = this.sampleInterval > 0 && this.samplesLeft > 0;
      const next = Math.min(end, this.now + STEP_MS, streaming ? this.nextSampleAt : Infinity);
      const dt = (next - this.now) / 1000;
      this.now = next;
      const collision = this.advance(dt);
      if (streaming && this.now === this.nextSampleAt) {
        const sample = this.sample();
        this.samplesLeft--;
        this.nextSampleAt += this.sampleInterval;
        events.push({ kind: 'sample', t: this.now, sample, rx: withRx ? encodeSample(sample, this.fields) : undefined });
      }
      if (collision) {
        events.push({ kind: 'collision', t: this.now, collision, rx: withRx ? encodeCollision(collision) : undefined });
      }
    }
    this.trajectory.push({ x: this.x, y: this.y, theta: this.theta, t: this.now });
    return events;
  }

  truth(): TruthData {
    return {
      version: 1, world: this.room.name, seed: this.seed, home: HOME,
      bounds: this.room.bounds, obstacles: this.room.obstacles,
      grid: this.truthGrid ??= this.geometry.rasterize(), trajectory: this.trajectory.slice(),
    };
  }

  private advance(dt: number): CollisionData | undefined {
    const dynamics = this.dynamics;
    const drive = this.drive;
    if (dynamics) {
      this.applyDueCommands();
      const before = drive.theta;
      stepDrive(drive, dynamics, this.active.theta, this.active.speed, this.active.go, dt);
      this.theta = drive.theta;
      this.yawBias += wrapRad(drive.theta - before) * this.noise.turnBias;
    } else {
      const turn = limit(wrapRad(this.target - this.theta), TURN_RATE * dt);
      this.theta = wrapRad(this.theta + turn);
      this.yawBias += turn * this.noise.turnBias;
      this.velocity += limit(this.targetVelocity - this.velocity, MAX_ACCEL * dt);
    }
    const c = Math.cos(this.theta);
    const s = Math.sin(this.theta);
    const bouncing = this.now < this.bounceUntil;
    const motionX = (dynamics ? drive.vx : bouncing ? this.bounceX : this.velocity * c) * dt;
    const motionY = (dynamics ? drive.vy : bouncing ? this.bounceY : this.velocity * s) * dt;
    let x = this.x + motionX;
    let y = this.y + motionY;
    let collision: CollisionData | undefined;

    const hit = this.geometry.surface(x, y, RADIUS_M);
    if (hit) {
      // Resolve overlaps at corners, without emitting several collision packets for one impact.
      for (let adjustment = 0, surface = hit; adjustment < 4; adjustment++) {
        x += surface.nx * (surface.depth + 1e-8);
        y += surface.ny * (surface.depth + 1e-8);
        const next = this.geometry.surface(x, y, RADIUS_M);
        if (!next) break;
        surface = next;
      }
      const inwardSpeed = -(motionX * hit.nx + motionY * hit.ny) / dt;
      const speedBefore = dynamics ? Math.hypot(drive.vx, drive.vy) : Math.abs(this.velocity);
      if (dynamics) {
        // The contact removes the inward velocity (small rebound); the tangential part keeps sliding.
        const vn = drive.vx * hit.nx + drive.vy * hit.ny;
        if (vn < 0) {
          drive.vx -= hit.nx * vn * (1 + DYN_RESTITUTION);
          drive.vy -= hit.ny * vn * (1 + DYN_RESTITUTION);
        }
      }
      if (!bouncing && inwardSpeed > (dynamics ? DYN_IMPACT_SPEED : 0)) {
        this.impacts++;
        const strength = Math.max(0.06, inwardSpeed * 2);
        collision = this.impact(hit.nx, hit.ny, strength, speedBefore);
        this.bounceUntil = this.now + BOUNCE_MS;
        if (dynamics) {
          drive.speedRate = 0;
        } else {
          this.bounceX = hit.nx * BOUNCE_SPEED;
          this.bounceY = hit.ny * BOUNCE_SPEED;
          this.velocity = 0;
        }
      }
    } else if (this.noise.headCollisionRate > 0 && this.rng() < -Math.expm1(-this.noise.headCollisionRate * dt)) {
      collision = this.impact(-c, -s, 0.08, Math.abs(this.velocity));
    }

    const slip = hit && !bouncing ? this.noise.wallSlip : 0;
    const dx = x - this.x + slip * (motionX - (x - this.x));
    const dy = y - this.y + slip * (motionY - (y - this.y));
    this.x = x;
    this.y = y;
    const scale = 1 + this.noise.scaleError;
    const bc = Math.cos(this.yawBias);
    const bs = Math.sin(this.yawBias);
    this.vx = scale * (dx * bc - dy * bs) / dt;
    this.vy = scale * (dx * bs + dy * bc) / dt;
    const sigma = this.noise.locatorNoise * Math.sqrt(dt);
    const r = sigma * Math.sqrt(-2 * Math.log(1 - this.rng()));
    const angle = 2 * Math.PI * this.rng();
    this.locatorX += this.vx * dt + r * Math.cos(angle);
    this.locatorY += this.vy * dt + r * Math.sin(angle);
    if (dynamics) this.recordObservation(dynamics.observationLatency * 1000);
    return collision;
  }

  private applyDueCommands(): void {
    while (this.pending.length > 0 && this.pending[0]!.at <= this.now + 1e-9) {
      const { theta, speed, go } = this.pending.shift()!;
      this.active = { theta: go ? theta : this.active.theta, speed, go };
    }
  }

  private currentState(): Omit<ObservedState, 't'> {
    return { yaw: this.theta + this.yawBias, locatorX: this.locatorX, locatorY: this.locatorY, vx: this.vx, vy: this.vy };
  }

  private recordObservation(latencyMs: number): void {
    this.observed.push({ t: this.now, ...this.currentState() });
    // Keep one entry at or before now − latency.
    while (this.observed.length > 1 && this.observed[1]!.t <= this.now - latencyMs + 1e-9) this.observed.shift();
  }

  /** Newest recorded state at or before now − observationLatency (the oldest one early on). */
  private delayedState(): Omit<ObservedState, 't'> {
    const cutoff = this.now - this.dynamics!.observationLatency * 1000 + 1e-9;
    let found: ObservedState | undefined;
    for (const entry of this.observed) {
      if (entry.t > cutoff) break;
      found = entry;
    }
    return found ?? this.observed[0] ?? this.currentState();
  }

  private impact(nx: number, ny: number, strength: number, impactSpeed: number): CollisionData | undefined {
    const { meth, xt, xspd, yt, yspd, dead } = this.collisionConfig;
    if (meth === 0 || this.now < this.nextCollisionAt) return;
    const speed = Math.min(BYTE_MASK, Math.round(impactSpeed / MPS_PER_SPEED_UNIT));
    const noiseDeg = this.noise.impactDirectionNoiseDeg ?? 0;
    if (noiseDeg > 0) {
      // Impact-direction error of the firmware's report (doc 21); drawn only when enabled.
      const e = noiseDeg * Math.PI / 180 * Math.sqrt(-2 * Math.log(1 - this.rng())) * Math.cos(2 * Math.PI * this.rng());
      [nx, ny] = [nx * Math.cos(e) - ny * Math.sin(e), nx * Math.sin(e) + ny * Math.cos(e)];
    }
    const ax = signed16(strength * (nx * Math.sin(this.theta) - ny * Math.cos(this.theta)) * ACCEL_SCALE);
    const ay = signed16(strength * (nx * Math.cos(this.theta) + ny * Math.sin(this.theta)) * ACCEL_SCALE);
    const magX = signed16(Math.abs(ax));
    const magY = signed16(Math.abs(ay));
    // doc 04 §8.2–8.3: threshold 0 disables that axis; axes bits are X then Y.
    const axes = (xt > 0 && magX >= xt + xspd * speed / BYTE_MASK ? 1 : 0)
      | (yt > 0 && magY >= yt + yspd * speed / BYTE_MASK ? 2 : 0);
    if (axes === 0) return;
    this.nextCollisionAt = this.now + dead * COLLISION_DEAD_UNIT_MS;
    return { ax: ax / ACCEL_SCALE, ay: ay / ACCEL_SCALE, az: 0, axes, magX, magY, speed, robotTs: Math.round(this.now) >>> 0 };
  }
}

function limit(value: number, max: number): number {
  return Math.max(-max, Math.min(max, value));
}
