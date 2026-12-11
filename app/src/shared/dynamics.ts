// Drive dynamics of a rolling BB-8 (doc 20 §2). One model, two users: the simulator's opt-in realistic
// plant (sim/Simulator.ts) and the assisted-driving rollouts (brain/assist). Ported from
// tools/ml/runs/research-c/plant.py (`realistic` mode). Pure: no clocks, no I/O.
import type { Rng } from './rng';
import { MPS_PER_SPEED_UNIT } from './speed';

/** Per-robot drive parameters. Times in s, speeds in m/s, angles in rad. */
export type DriveDynamics = {
  /** Command → firmware latency (BLE, 60 ms write spacing, firmware). */
  readonly actuationLatency: number;
  /** Sensor sample → brain latency. */
  readonly observationLatency: number;
  /** Real speed per nominal speed (MPS_PER_SPEED_UNIT × speed units). */
  readonly speedGain: number;
  /** Forward acceleration limit, m/s². */
  readonly accel: number;
  /** Braking limit (STOP or a lower speed), m/s². */
  readonly brake: number;
  /** Decay of the velocity component perpendicular to the heading, m/s² (sideways momentum in turns). */
  readonly lateralDecay: number;
  /** Heading rate limit, rad/s. */
  readonly turnRateMax: number;
  /** Second-order heading loop: natural frequency (rad/s) and damping. */
  readonly headingWn: number;
  readonly headingZeta: number;
  /** Second-order speed loop: natural frequency (rad/s) and damping. */
  readonly speedWn: number;
  readonly speedZeta: number;
};

export type DynamicsKey = keyof DriveDynamics;
export const DYNAMICS_KEYS: readonly DynamicsKey[] = [
  'actuationLatency', 'observationLatency', 'speedGain', 'accel', 'brake', 'lateralDecay',
  'turnRateMax', 'headingWn', 'headingZeta', 'speedWn', 'speedZeta',
];

const DEG = Math.PI / 180;

/**
 * Uniform per-robot ranges (doc 20 §2.2). Anchors (BB-533B, 2026-12-10, docs 03/06): speed 70 → median
 * 0.37 m/s (MPS_PER_SPEED_UNIT is that median), p90 0.58, max 0.78; BB-8 rolls 0.2–0.5 m after STOP from
 * 0.3–0.5 m/s; locator course − heading median |8.4°| while driving. Every other bound is a guess.
 */
export const DYNAMICS_RANGES: Readonly<Record<DynamicsKey, readonly [number, number]>> = {
  actuationLatency: [0.08, 0.25],
  observationLatency: [0.03, 0.10],
  speedGain: [0.85, 1.45],
  accel: [0.6, 1.4],
  brake: [0.2, 0.7],
  lateralDecay: [0.4, 1.2],
  turnRateMax: [250 * DEG, 450 * DEG],
  headingWn: [10, 18],
  headingZeta: [0.45, 0.8],
  speedWn: [5, 9],
  speedZeta: [0.45, 0.8],
};

/** Range centres: what the assist assumes before it knows the robot. */
export const NOMINAL_DYNAMICS: Readonly<DriveDynamics> = Object.fromEntries(
  DYNAMICS_KEYS.map(key => [key, (DYNAMICS_RANGES[key][0] + DYNAMICS_RANGES[key][1]) / 2]),
) as unknown as DriveDynamics;

/**
 * Seeded draw, uniform inside the ranges. `scale` widens (> 1, out-of-range tests) or narrows (< 1) each
 * range around its centre; braking never drops below 0.08 m/s² and latencies never below 0.
 */
export function randomDynamics(rng: Rng, scale = 1): DriveDynamics {
  const out = {} as Record<DynamicsKey, number>;
  for (const key of DYNAMICS_KEYS) {
    const [lo, hi] = DYNAMICS_RANGES[key];
    const mid = (lo + hi) / 2;
    const half = (hi - lo) / 2 * scale;
    out[key] = mid - half + 2 * half * rng();
  }
  out.brake = Math.max(out.brake, 0.08);
  out.actuationLatency = Math.max(out.actuationLatency, 0);
  out.observationLatency = Math.max(out.observationLatency, 0);
  out.speedGain = Math.max(out.speedGain, 0.1);
  out.headingZeta = Math.max(out.headingZeta, 0.05);
  out.speedZeta = Math.max(out.speedZeta, 0.05);
  return out;
}

/** Mutable physical state: heading, heading rate, world velocity and the speed-loop rate. */
export type DriveState = { theta: number; omega: number; vx: number; vy: number; speedRate: number };

/**
 * One explicit step of the drive model (semi-implicit Euler, dt ≤ 0.02 s). `targetTheta` and
 * `speedUnits` are the command the firmware is executing; with go false the robot brakes and holds its
 * heading. Position is integrated by the caller (the simulator resolves contacts there).
 */
export function stepDrive(state: DriveState, p: DriveDynamics, targetTheta: number, speedUnits: number, go: boolean, dt: number): void {
  const target = go ? targetTheta : state.theta;
  const vDesired = go ? speedUnits * MPS_PER_SPEED_UNIT * p.speedGain : 0;
  const err = wrap(target - state.theta);
  const alpha = p.headingWn * p.headingWn * err - 2 * p.headingZeta * p.headingWn * state.omega;
  state.omega = clamp(state.omega + alpha * dt, -p.turnRateMax, p.turnRateMax);
  state.theta = wrap(state.theta + state.omega * dt);
  const hx = Math.cos(state.theta);
  const hy = Math.sin(state.theta);
  const forward = state.vx * hx + state.vy * hy;
  const lateral = -state.vx * hy + state.vy * hx;
  const a = p.speedWn * p.speedWn * (vDesired - forward) - 2 * p.speedZeta * p.speedWn * state.speedRate;
  state.speedRate = clamp(state.speedRate + a * dt, -p.brake, p.accel);
  let nextForward = forward + state.speedRate * dt;
  // Braking never reverses the roll by itself.
  if (vDesired <= 1e-9 && forward > 0) nextForward = Math.max(nextForward, 0);
  const nextLateral = lateral - Math.sign(lateral) * Math.min(Math.abs(lateral), p.lateralDecay * dt);
  state.vx = hx * nextForward - hy * nextLateral;
  state.vy = hy * nextForward + hx * nextLateral;
}

function wrap(a: number): number {
  const r = (a + Math.PI) % (2 * Math.PI);
  return (r < 0 ? r + 2 * Math.PI : r) - Math.PI;
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}
