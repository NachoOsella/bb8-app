// Predictive, map-aware joystick assist (doc 20 §3). Each decision rolls out a fixed candidate set through the
// drive model (shared/dynamics.ts: latency, braking, sideways momentum) and keeps the candidate closest to the
// stick whose predicted path keeps clearance from what the live map knows. It may only slow the command down or
// bend it by at most MAX_BEND; it never speeds up and never moves when the stick is released.
// Port of tools/ml/runs/research-c/joystick.py (`Assist._predictive`). Pure: time comes in as nowMs.
import { wrapRad } from '../../shared/angles';
import { NOMINAL_DYNAMICS, stepDrive, type DriveDynamics, type DriveState } from '../../shared/dynamics';
import type { ClearanceField } from './clearance';

const DEG = Math.PI / 180;
export const BEND_OFFSETS_DEG: readonly number[] = [0, -15, 15, -30, 30, -50, 50, -75, 75];
export const SPEED_FACTORS: readonly number[] = [1, 0.6, 0.3];
/** The largest bend the assist may apply to the stick direction. */
export const MAX_BEND_RAD = 75 * DEG;

export type AssistOptions = {
  /** Required predicted clearance, m. */
  margin: number;
  /** Rollout length from the observation time, s. */
  horizon: number;
  /** Rollout step, s. */
  dt: number;
  /** Lowest moving speed the joystick path can send (doc 06). */
  minSpeed: number;
};

export const DEFAULT_ASSIST_OPTIONS: Readonly<AssistOptions> = { margin: 0.03, horizon: 1.0, dt: 0.02, minSpeed: 24 };

/** One observation, in the map frame: pose from the mapper, velocity from the latest sample, m/s. */
export type AssistObservation = { x: number; y: number; theta: number; vx: number; vy: number };

export type AssistIntervention = 'none' | 'slow' | 'bend' | 'slow+bend' | 'stop' | 'blocked';

export type AssistDecision = {
  speed: number;
  theta: number;
  go: boolean;
  intervention: AssistIntervention;
  /** Predicted minimum clearance of the chosen and of the unchanged command, m (Infinity: nothing known). */
  chosenClearance: number;
  stickClearance: number;
  bendRad: number;
  factor: number;
};

type Sent = { t: number; speed: number; theta: number; go: boolean };
type Candidate = { offset: number; factor: number };

const CANDIDATES: readonly Candidate[] = [
  ...SPEED_FACTORS.flatMap(factor => BEND_OFFSETS_DEG.map(offset => ({ offset: offset * DEG, factor }))),
  { offset: 0, factor: 0 },
];
export const CANDIDATE_COUNT = CANDIDATES.length;
const COST_DEVIATION = CANDIDATES.map(({ offset, factor }) => Math.abs(offset) / (30 * DEG) + 2 * (1 - factor));

export class PredictiveAssist {
  private readonly sent: Sent[] = [];
  private lastTheta: number | null = null;
  private lastObservedMs = 0;
  private omega = 0;
  private readonly state: DriveState = { theta: 0, omega: 0, vx: 0, vy: 0, speedRate: 0 };
  private readonly options: AssistOptions;

  constructor(options: Partial<AssistOptions> = {}) {
    this.options = { ...DEFAULT_ASSIST_OPTIONS, ...options };
  }

  /** Forgets the command history (new connection, STOP, aim). */
  reset(): void {
    this.sent.length = 0;
    this.lastTheta = null;
    this.omega = 0;
  }

  /**
   * Feeds the latest observation (call once per tick, before `decide`) so the heading rate can be estimated.
   */
  observe(nowMs: number, obs: AssistObservation): void {
    if (this.lastTheta !== null && nowMs > this.lastObservedMs) {
      this.omega = wrapRad(obs.theta - this.lastTheta) / ((nowMs - this.lastObservedMs) / 1000);
    }
    this.lastTheta = obs.theta;
    this.lastObservedMs = nowMs;
  }

  /** Records the command actually sent at nowMs (after every cap), for the rollouts of the next decisions. */
  noteSent(nowMs: number, speed: number, theta: number, go: boolean): void {
    this.sent.push({ t: nowMs, speed: go ? speed : 0, theta, go: go && speed > 0 });
    // Commands older than 1 s have landed whatever the latency.
    while (this.sent.length > 1 && this.sent[1]!.t < nowMs - 1000) this.sent.shift();
  }

  /**
   * Chooses what to send for a stick command (`speed` in roll units after the speed caps, `theta` the stick
   * direction in the map frame). `pushed` false always returns a stop. `params` are the robot's drive
   * dynamics: nominal, or a learned estimate.
   */
  decide(
    nowMs: number, pushed: boolean, speed: number, theta: number, obs: AssistObservation, field: ClearanceField,
    params: Readonly<DriveDynamics> = NOMINAL_DYNAMICS,
  ): AssistDecision {
    if (!pushed || speed <= 0) {
      return { speed: 0, theta, go: false, intervention: 'none', chosenClearance: Infinity, stickClearance: Infinity, bendRad: 0, factor: 0 };
    }
    let best = -1;
    let bestCost = Infinity;
    let bestClearance = Infinity;
    let stickClearance = Infinity;
    const { margin } = this.options;
    for (let k = 0; k < CANDIDATES.length; k++) {
      const { offset, factor } = CANDIDATES[k]!;
      const candSpeed = this.candidateSpeed(speed, factor);
      const clearance = this.rollout(nowMs, obs, field, params, candSpeed, wrapRad(theta + offset));
      if (k === 0) stickClearance = clearance;
      const cost = COST_DEVIATION[k]! + (clearance < margin ? 100 + 50 * (margin - clearance) : 0);
      if (cost < bestCost) {
        best = k;
        bestCost = cost;
        bestClearance = clearance;
      }
    }
    const { offset, factor } = CANDIDATES[best]!;
    const out = this.candidateSpeed(speed, factor);
    const intervention: AssistIntervention = bestCost >= 100 ? 'blocked'
      : out === 0 ? 'stop'
        : offset !== 0 && factor < 1 ? 'slow+bend' : offset !== 0 ? 'bend' : factor < 1 ? 'slow' : 'none';
    return {
      speed: out, theta: wrapRad(theta + offset), go: out > 0, intervention,
      chosenClearance: bestClearance, stickClearance, bendRad: offset, factor,
    };
  }

  /** Never faster than the stick: a scaled speed below the joystick minimum rounds up to it, capped by the stick. */
  private candidateSpeed(speed: number, factor: number): number {
    if (factor <= 0) return 0;
    if (factor >= 1) return speed;
    return Math.min(speed, Math.max(this.options.minSpeed, Math.round(speed * factor)));
  }

  /** Minimum predicted clearance of one candidate over the horizon (checked every other step). */
  private rollout(
    nowMs: number, obs: AssistObservation, field: ClearanceField, p: Readonly<DriveDynamics>, speed: number, theta: number,
  ): number {
    const { dt, horizon } = this.options;
    const s = this.state;
    s.theta = obs.theta;
    s.omega = Math.max(-p.turnRateMax, Math.min(p.turnRateMax, this.omega));
    s.vx = obs.vx;
    s.vy = obs.vy;
    s.speedRate = 0;
    let x = obs.x;
    let y = obs.y;
    // The observation describes the robot observationLatency ago; a command sent at t lands at t + actuationLatency.
    const startMs = nowMs - p.observationLatency * 1000;
    const latencyMs = p.actuationLatency * 1000;
    const sent = this.sent;
    let next = 0;
    let activeSpeed = 0;
    let activeTheta = obs.theta;
    let activeGo = false;
    while (next < sent.length && sent[next]!.t + latencyMs <= startMs) {
      const c = sent[next++]!;
      activeSpeed = c.speed;
      activeGo = c.go;
      if (c.go) activeTheta = c.theta;
    }
    const candidateAt = nowMs + latencyMs;
    let candidateApplied = false;
    let min = Infinity;
    const steps = Math.round(horizon / dt);
    for (let step = 0; step < steps; step++) {
      const t = startMs + step * dt * 1000;
      while (next < sent.length && sent[next]!.t + latencyMs <= t) {
        const c = sent[next++]!;
        activeSpeed = c.speed;
        activeGo = c.go;
        if (c.go) activeTheta = c.theta;
      }
      if (!candidateApplied && t >= candidateAt) {
        candidateApplied = true;
        next = sent.length;
        activeSpeed = speed;
        activeGo = speed > 0;
        if (activeGo) activeTheta = theta;
      }
      stepDrive(s, p, activeTheta, activeSpeed, activeGo, dt);
      x += s.vx * dt;
      y += s.vy * dt;
      if (step % 2 === 1) {
        const c = field.at(x, y);
        if (c < min) min = c;
      }
    }
    return min;
  }
}
