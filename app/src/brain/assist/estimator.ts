// Inputs and outputs of the learned drive-dynamics estimator (doc 20 §4). The model itself is pure inference
// in brain/ml/dynamicsEstimator.ts; this file owns the feature window (what the app already has at 10 Hz)
// and the mapping from normalized outputs back to DriveDynamics. Training (tools/ml/assist) uses the same code.
import { wrapRad } from '../../shared/angles';
import { DYNAMICS_KEYS, DYNAMICS_RANGES, NOMINAL_DYNAMICS, type DriveDynamics } from '../../shared/dynamics';
import { MPS_PER_SPEED_UNIT } from '../../shared/speed';
import type { AssistObservation } from './PredictiveAssist';

/** Ticks in the window (3 s at 10 Hz) and features per tick. */
export const ESTIMATOR_WINDOW = 30;
export const ESTIMATOR_TICK_FEATURES = 7;
export const ESTIMATOR_INPUT = ESTIMATOR_WINDOW * ESTIMATOR_TICK_FEATURES;
export const ESTIMATOR_OUTPUT = DYNAMICS_KEYS.length;
/** Normalized outputs are clipped to ±this before mapping back to a range (a little outside the training ranges). */
const OUTPUT_CLIP = 1.2;

/**
 * Rolling 3 s window, one row per 10 Hz tick: command speed (m/s / 0.5), sin and cos of the command heading
 * relative to the observed heading, go, robot-frame forward and sideways velocity (m/s / 0.5), heading rate
 * (rad/s / 5). Oldest row first.
 */
export class DriveHistory {
  private readonly rows = new Float32Array(ESTIMATOR_INPUT);
  private count = 0;
  private lastTheta: number | null = null;
  private lastMs = 0;

  reset(): void {
    this.count = 0;
    this.lastTheta = null;
  }

  get ready(): boolean {
    return this.count >= ESTIMATOR_WINDOW;
  }

  /** One tick: the observation the decision used and the command that was then sent. */
  push(nowMs: number, obs: AssistObservation, speed: number, theta: number, go: boolean): void {
    const yawRate = this.lastTheta === null || nowMs <= this.lastMs ? 0 : wrapRad(obs.theta - this.lastTheta) / ((nowMs - this.lastMs) / 1000);
    this.lastTheta = obs.theta;
    this.lastMs = nowMs;
    const rel = go ? wrapRad(theta - obs.theta) : 0;
    const c = Math.cos(obs.theta);
    const s = Math.sin(obs.theta);
    const forward = obs.vx * c + obs.vy * s;
    const lateral = -obs.vx * s + obs.vy * c;
    const rows = this.rows;
    rows.copyWithin(0, ESTIMATOR_TICK_FEATURES);
    const o = ESTIMATOR_INPUT - ESTIMATOR_TICK_FEATURES;
    rows[o] = (go ? speed : 0) * MPS_PER_SPEED_UNIT / 0.5;
    rows[o + 1] = Math.sin(rel);
    rows[o + 2] = Math.cos(rel);
    rows[o + 3] = go ? 1 : 0;
    rows[o + 4] = forward / 0.5;
    rows[o + 5] = lateral / 0.5;
    rows[o + 6] = yawRate / 5;
    this.count = Math.min(ESTIMATOR_WINDOW, this.count + 1);
  }

  /** The model input (a view, valid until the next push). */
  get input(): Float32Array {
    return this.rows;
  }
}

/** Range-normalized target in [-1, 1] for one parameter set (training). */
export function normalizeDynamics(p: Readonly<DriveDynamics>, out: Float32Array | number[] = new Float32Array(ESTIMATOR_OUTPUT)): Float32Array | number[] {
  DYNAMICS_KEYS.forEach((key, k) => {
    const [lo, hi] = DYNAMICS_RANGES[key];
    out[k] = (p[key] - lo) / (hi - lo) * 2 - 1;
  });
  return out;
}

/** Model output back to physical parameters, each clipped to its range widened by 10% per side. */
export function denormalizeDynamics(y: ArrayLike<number>): DriveDynamics {
  const out = { ...NOMINAL_DYNAMICS } as Record<keyof DriveDynamics, number>;
  DYNAMICS_KEYS.forEach((key, k) => {
    const [lo, hi] = DYNAMICS_RANGES[key];
    const v = Number.isFinite(y[k]) ? Math.max(-OUTPUT_CLIP, Math.min(OUTPUT_CLIP, y[k]!)) : 0;
    out[key] = lo + (v + 1) / 2 * (hi - lo);
  });
  out.brake = Math.max(out.brake, 0.08);
  out.actuationLatency = Math.max(out.actuationLatency, 0);
  out.observationLatency = Math.max(out.observationLatency, 0);
  return out;
}
