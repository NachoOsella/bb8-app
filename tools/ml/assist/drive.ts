// Joystick-driving episodes for assisted driving (doc 20 §§4–5): the TypeScript simulator (optionally with
// realistic dynamics), the live BaselineMapper fed from the simulated samples and collisions (as the app does),
// a scripted joystick user (port of tools/ml/runs/research-c/joystick.py `User`) and one of the assists.
import { ClearanceField } from '../../../app/src/brain/assist/clearance';
import { DriveHistory, denormalizeDynamics, ESTIMATOR_OUTPUT, normalizeDynamics } from '../../../app/src/brain/assist/estimator';
import { PredictiveAssist, type AssistObservation } from '../../../app/src/brain/assist/PredictiveAssist';
import { BaselineMapper } from '../../../app/src/brain/map/BaselineMapper';
import { ChunkedGrid } from '../../../app/src/brain/map/ChunkedGrid';
import { MAP_PARAMS } from '../../../app/src/brain/map/params';
import type { DynamicsEstimatorModel } from '../../../app/src/brain/ml';
import type { SensorSample } from '../../../app/src/protocol';
import { thetaRadToHeading, wrapRad, yawDegToThetaRad } from '../../../app/src/shared/angles';
import { NOMINAL_DYNAMICS, type DriveDynamics } from '../../../app/src/shared/dynamics';
import { createRng, type Rng } from '../../../app/src/shared/rng';
import { RoomGeometry, roomInMapFrame } from '../../../app/src/sim/geometry';
import { Simulator } from '../../../app/src/sim/Simulator';
import type { Room, SimNoiseParams } from '../../../app/src/sim/types';
import { exploreEpisode } from '../common/episode';

export const TICK_MS = 100;
const RADIUS = MAP_PARAMS.rRobot;
const RES = 0.05;
export const MAX_SPEED = 85; // Med preset (doc 06)
const DEG = Math.PI / 180;

export type AssistKind = 'raw' | 'reactive' | 'nominal' | 'learned' | 'oracle';
export type MapKind = 'premapped' | 'live' | 'truth';

/** doc 06 joystick curve: dead zone 0.1, then linear from min(max, 24) to max at 0.8 of the radius. */
export function joystickSpeed(mag: number, maxSpeed = MAX_SPEED): number {
  const lo = Math.min(maxSpeed, 24);
  return mag < 0.1 ? 0 : Math.round(lo + (maxSpeed - lo) * Math.max(0, Math.min(1, (mag - 0.1) / 0.7)));
}

// ------------------------------------------------------------------ layout: free grid, goals, distance fields
export type Layout = {
  room: Room;
  geometry: RoomGeometry;
  minI: number; minJ: number; width: number; height: number;
  goals: [number, number][];
  fields: Float64Array[];
};

export function buildLayout(room: Room, seed: number, pool = 12): Layout {
  const mapRoom = roomInMapFrame(room);
  const geometry = new RoomGeometry(mapRoom);
  const truth = geometry.rasterize(RES);
  const { minI, minJ, width, height } = truth;
  const free = new Uint8Array(width * height);
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const x = (minI + i + 0.5) * RES;
      const y = (minJ + j + 0.5) * RES;
      // The user plans around a 0.12 m margin from the robot's surface (joystick.py).
      free[j * width + i] = truth.cells[j * width + i] === 0 && !geometry.surface(x, y, RADIUS + 0.12) ? 1 : 0;
    }
  }
  const home = cellOf(0, 0, minI, minJ);
  const fromHome = dijkstra(free, width, height, home[0], home[1]);
  const rng = createRng(seed);
  const goals: [number, number][] = [];
  const xs = mapRoom.bounds.map(([x]) => x), ys = mapRoom.bounds.map(([, y]) => y);
  for (let tries = 0; goals.length < pool && tries < 20000; tries++) {
    const x = Math.min(...xs) + 0.3 + rng() * (Math.max(...xs) - Math.min(...xs) - 0.6);
    const y = Math.min(...ys) + 0.3 + rng() * (Math.max(...ys) - Math.min(...ys) - 0.6);
    if (geometry.surface(x, y, RADIUS + 0.3)) continue;
    const [i, j] = cellOf(x, y, minI, minJ);
    if (i < 0 || j < 0 || i >= width || j >= height || !Number.isFinite(fromHome[j * width + i]!)) continue;
    if (Math.hypot(x, y) < 0.4 && goals.length === 0) continue;
    goals.push([x, y]);
  }
  if (goals.length < 2) throw new Error(`${room.name}: fewer than 2 reachable goals`);
  const fields = goals.map(([x, y]) => {
    const [i, j] = cellOf(x, y, minI, minJ);
    return dijkstra(free, width, height, i, j);
  });
  return { room, geometry, minI, minJ, width, height, goals, fields };
}

function cellOf(x: number, y: number, minI: number, minJ: number): [number, number] {
  return [Math.floor(x / RES) - minI, Math.floor(y / RES) - minJ];
}

function dijkstra(free: Uint8Array, w: number, h: number, gi: number, gj: number): Float64Array {
  const D = new Float64Array(w * h).fill(Infinity);
  if (gi < 0 || gj < 0 || gi >= w || gj >= h) return D;
  // Binary heap of [dist, index].
  const heapD: number[] = [], heapI: number[] = [];
  const push = (d: number, k: number) => {
    heapD.push(d); heapI.push(k);
    let c = heapD.length - 1;
    while (c > 0) {
      const p = (c - 1) >> 1;
      if (heapD[p]! <= heapD[c]!) break;
      [heapD[p], heapD[c]] = [heapD[c]!, heapD[p]!];
      [heapI[p], heapI[c]] = [heapI[c]!, heapI[p]!];
      c = p;
    }
  };
  const pop = (): [number, number] => {
    const top: [number, number] = [heapD[0]!, heapI[0]!];
    const lastD = heapD.pop()!, lastI = heapI.pop()!;
    if (heapD.length) {
      heapD[0] = lastD; heapI[0] = lastI;
      let p = 0;
      for (;;) {
        const l = 2 * p + 1, r = l + 1;
        let m = p;
        if (l < heapD.length && heapD[l]! < heapD[m]!) m = l;
        if (r < heapD.length && heapD[r]! < heapD[m]!) m = r;
        if (m === p) break;
        [heapD[p], heapD[m]] = [heapD[m]!, heapD[p]!];
        [heapI[p], heapI[m]] = [heapI[m]!, heapI[p]!];
        p = m;
      }
    }
    return top;
  };
  const g = gj * w + gi;
  D[g] = 0;
  push(0, g);
  const nb = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]] as const;
  while (heapD.length) {
    const [d, k] = pop();
    if (d > D[k]!) continue;
    const i = k % w, j = (k - i) / w;
    for (const [di, dj, c] of nb) {
      const a = i + di, b = j + dj;
      if (a < 0 || b < 0 || a >= w || b >= h) continue;
      const n = b * w + a;
      if (!free[n] || d + c >= D[n]!) continue;
      D[n] = d + c;
      push(d + c, n);
    }
  }
  return D;
}

// ------------------------------------------------------------------ scripted user (joystick.py User)
class User {
  private gid: number;
  private wait = 0;
  private aimErr = 0;
  reached = 0;
  private readonly buf: [number, number][] = [];

  constructor(private readonly layout: Layout, private readonly rng: Rng) {
    this.gid = Math.floor(rng() * layout.goals.length);
  }

  step(x: number, y: number): { pushed: boolean; mag: number; theta: number } {
    this.buf.push([x, y]);
    const [px, py] = this.buf.length >= 4 ? this.buf[this.buf.length - 4]! : this.buf[0]!; // ~0.3 s reaction
    if (this.buf.length > 6) this.buf.shift();
    const goals = this.layout.goals;
    const [gx, gy] = goals[this.gid]!;
    const d = Math.hypot(gx - px, gy - py);
    if (d < 0.18 && this.wait <= 0) {
      this.reached++;
      this.wait = 0.6;
      this.gid = (this.gid + 1 + Math.floor(this.rng() * (goals.length - 1))) % goals.length;
    }
    const waiting = this.wait > 0;
    this.wait -= TICK_MS / 1000;
    this.aimErr = 0.9 * this.aimErr + gaussian(this.rng) * 5.5 * DEG;
    const theta = this.direction(px, py) + this.aimErr;
    return { pushed: !waiting, mag: d < 0.5 ? 0.45 : 0.75, theta };
  }

  private direction(x: number, y: number): number {
    const { fields, minI, minJ, width, height, goals } = this.layout;
    const D = fields[this.gid]!;
    const [gx, gy] = goals[this.gid]!;
    const i = Math.max(0, Math.min(width - 1, Math.floor(x / RES) - minI));
    const j = Math.max(0, Math.min(height - 1, Math.floor(y / RES) - minJ));
    const here = D[j * width + i]!;
    if (!Number.isFinite(here)) return Math.atan2(gy - y, gx - x);
    let best: [number, number] | undefined;
    let bestSlope = here;
    for (let di = -2; di <= 2; di++) {
      for (let dj = -2; dj <= 2; dj++) {
        const a = i + di, b = j + dj;
        if ((di || dj) && a >= 0 && b >= 0 && a < width && b < height) {
          const v = D[b * width + a]!;
          if (!Number.isFinite(v)) continue;
          const slope = (v - here) / Math.hypot(di, dj);
          if (best === undefined || slope < bestSlope) {
            best = [di, dj];
            bestSlope = slope;
          }
        }
      }
    }
    return best ? Math.atan2(best[1], best[0]) : Math.atan2(gy - y, gx - x);
  }
}

export function gaussian(rng: Rng): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

// ------------------------------------------------------------------ maps
export function truthGrid(layout: Layout): ChunkedGrid {
  const grid = new ChunkedGrid(0, RES, MAP_PARAMS.lMin, MAP_PARAMS.lMax);
  const raster = layout.geometry.rasterize(RES);
  for (let j = 0; j < raster.height; j++) {
    for (let i = 0; i < raster.width; i++) {
      if (raster.cells[j * raster.width + i]) grid.add(raster.minI + i, raster.minJ + j, MAP_PARAMS.lMax);
    }
  }
  return grid;
}

/** A saved-room map (doc 07 §10): what 4 minutes of classic Explore mapped (default simulator, seed). */
export function premappedGrid(room: Room, seed: number, durationMs = 240_000): ChunkedGrid {
  return exploreEpisode(room, seed, durationMs).mapper.grid;
}

// ------------------------------------------------------------------ reactive rule (no dynamics)
function reactive(pushed: boolean, speed: number, theta: number, obs: AssistObservation, field: ClearanceField): { speed: number; theta: number } {
  if (!pushed || speed <= 0) return { speed: 0, theta };
  const freeDist = (t: number) => {
    for (let k = 1; k <= 10; k++) {
      const r = 0.05 * k;
      if (field.at(obs.x + r * Math.cos(t), obs.y + r * Math.sin(t)) < 0.02) return r;
    }
    return 0.6;
  };
  const fd0 = freeDist(theta);
  let best = theta;
  for (const o of [20, -20, 40, -40, 60, -60]) {
    const fd = freeDist(theta + o * DEG);
    if (fd0 < 0.25 && fd > fd0 + 0.1 && fd > 0.3 && best === theta) best = theta + o * DEG;
  }
  const scale = Math.max(0, Math.min(1, (freeDist(best) - 0.08) / 0.4));
  return { speed: Math.round(speed * scale), theta: best };
}

// ------------------------------------------------------------------ one episode
export type DriveOptions = {
  layout: Layout;
  simSeed: number;
  userSeed: number;
  dynamics?: Readonly<DriveDynamics>;
  noise?: Partial<SimNoiseParams>;
  assist: AssistKind;
  map: MapKind;
  /** Saved-room grid for map 'premapped' (cloned per episode). */
  savedGrid?: ChunkedGrid;
  estimator?: DynamicsEstimatorModel;
  durationS?: number;
  /** Data generation: random stick jiggles and push strength, and windows every `sampleEvery` ticks. */
  jiggle?: boolean;
  sampleEvery?: number;
  /** Diagnostics only: the assist sees the simulator's true pose and velocity instead of the mapper's. */
  truePoseObs?: boolean;
  /** Predictive assist clearance margin, m (default DEFAULT_ASSIST_OPTIONS.margin). */
  margin?: number;
};

export type DriveMetrics = {
  minutes: number;
  bumps: number;
  goals: number;
  /** Moving ticks (true speed > 0.05 m/s) and how many had true clearance < 5 cm / < 10 cm. */
  movingTicks: number;
  near5: number;
  near10: number;
  /** Sum over pushed ticks of sent speed / stick speed, and how many pushed ticks. */
  speedRatioSum: number;
  pushedTicks: number;
  interventions: number;
  /** Ticks where the sent speed exceeded the stick's (must stay 0) or the robot was told to move with the stick released. */
  fasterThanStick: number;
  movedReleased: number;
  /** Mean |course − stick| while moving and pushed, degrees. */
  headingErrSum: number;
  headingErrTicks: number;
  decideMs: number[];
};

export type DriveSamples = { x: Float32Array[]; y: Float32Array[] };

export function runDrive(o: DriveOptions, samples?: DriveSamples): DriveMetrics {
  const { layout, dynamics } = o;
  const durationMs = (o.durationS ?? 60) * 1000;
  const sim = new Simulator(layout.room, o.simSeed, o.noise, dynamics);
  const mapper = o.map === 'live' ? new BaselineMapper()
    : new BaselineMapper(undefined, o.map === 'truth' ? truthGrid(layout) : o.savedGrid);
  const userRng = createRng(o.userSeed);
  const user = new User(layout, userRng);
  const assist = new PredictiveAssist(o.margin === undefined ? {} : { margin: o.margin });
  const history = new DriveHistory();
  const estimateOut = new Float32Array(ESTIMATOR_OUTPUT);
  let lastSample: SensorSample | undefined = sim.sample();
  let yaw0: number | undefined;
  let lastOdometry: { x: number; y: number; theta: number } | undefined;
  const m: DriveMetrics = {
    minutes: durationMs / 60000, bumps: 0, goals: 0, movingTicks: 0, near5: 0, near10: 0, speedRatioSum: 0,
    pushedTicks: 0, interventions: 0, fasterThanStick: 0, movedReleased: 0, headingErrSum: 0, headingErrTicks: 0, decideMs: [],
  };
  const feed = (sample: SensorSample, t: number) => {
    const { locatorX, locatorY, yaw } = sample;
    if (locatorX == null || locatorY == null) return;
    if (yaw != null) yaw0 ??= yaw;
    const theta = yaw == null ? (lastOdometry?.theta ?? mapper.pose.theta) : yawDegToThetaRad(yaw, yaw0 ?? yaw);
    const current = { x: locatorX / 100, y: locatorY / 100, theta };
    const prev = lastOdometry;
    lastOdometry = current;
    mapper.step({ nowMs: t, odometry: prev && { dx: current.x - prev.x, dy: current.y - prev.y, dTheta: wrapRad(current.theta - prev.theta) } });
  };
  feed(lastSample, 0);

  for (let t = 0; t < durationMs; t += TICK_MS) {
    const truePose = sim.truePose;
    let { pushed, mag, theta: stickTheta } = user.step(truePose.x, truePose.y);
    if (o.jiggle) {
      if (userRng() < 0.05) stickTheta += gaussian(userRng);
      mag *= 0.6 + 0.7 * userRng();
    }
    const stickSpeed = pushed ? joystickSpeed(mag) : 0;
    pushed &&= stickSpeed > 0;
    const pose = o.truePoseObs ? sim.truePose : mapper.pose;
    const obs: AssistObservation = {
      x: pose.x, y: pose.y, theta: pose.theta,
      vx: (lastSample?.vx ?? 0) / 1000, vy: (lastSample?.vy ?? 0) / 1000,
    };
    assist.observe(t, obs);
    let speed = stickSpeed;
    let theta = stickTheta;
    let intervened = false;
    if (o.assist !== 'raw') {
      const t0 = performance.now();
      const field = ClearanceField.fromGrid(mapper.grid, pose.x, pose.y);
      if (o.assist === 'reactive') {
        ({ speed, theta } = reactive(pushed, stickSpeed, stickTheta, obs, field));
      } else {
        let params: Readonly<DriveDynamics> = NOMINAL_DYNAMICS;
        if (o.assist === 'oracle' && dynamics) params = dynamics;
        if (o.assist === 'learned' && o.estimator && history.ready) {
          o.estimator.forward(history.input, estimateOut);
          params = denormalizeDynamics(estimateOut);
        }
        const d = assist.decide(t, pushed, stickSpeed, stickTheta, obs, field, params);
        speed = d.speed;
        theta = d.theta;
      }
      m.decideMs.push(performance.now() - t0);
      intervened = pushed && (speed !== stickSpeed || Math.abs(wrapRad(theta - stickTheta)) > 1e-9);
    }
    const go = pushed && speed > 0;
    if (!pushed) speed = 0;
    if (speed > stickSpeed) m.fasterThanStick++;
    if (!pushed && go) m.movedReleased++;
    const heading = Math.round(thetaRadToHeading(theta)) % 360;
    sim.roll(go ? speed : 0, heading, go);
    // The sent heading is rounded to whole degrees, like the app's.
    const sentTheta = go ? wrapRad((90 - heading) * DEG) : obs.theta;
    assist.noteSent(t, speed, sentTheta, go);
    history.push(t, obs, speed, sentTheta, go);
    if (samples && history.ready && dynamics && (t / TICK_MS) % (o.sampleEvery ?? 5) === 0) {
      samples.x.push(Float32Array.from(history.input));
      const y = new Float32Array(ESTIMATOR_OUTPUT);
      normalizeDynamics(dynamics, y);
      samples.y.push(y);
    }
    if (pushed) {
      m.pushedTicks++;
      m.speedRatioSum += speed / stickSpeed;
      if (intervened) m.interventions++;
    }
    const before = sim.truePose;
    for (const event of sim.step(TICK_MS)) {
      if (event.kind === 'sample') {
        lastSample = event.sample;
        feed(event.sample, event.t);
      } else {
        mapper.step({ nowMs: event.t, collisions: [{}] });
      }
    }
    const v = sim.trueSpeed;
    if (v > 0.05) {
      m.movingTicks++;
      const c = sim.clearance(0.3);
      if (c < 0.05) m.near5++;
      if (c < 0.10) m.near10++;
      if (pushed) {
        const a = sim.truePose;
        if (Math.hypot(a.x - before.x, a.y - before.y) > 1e-4) {
          m.headingErrSum += Math.abs(wrapRad(Math.atan2(a.y - before.y, a.x - before.x) - stickTheta)) / DEG;
          m.headingErrTicks++;
        }
      }
    }
  }
  m.bumps = sim.impactCount;
  m.goals = user.reached;
  return m;
}
