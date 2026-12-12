// Assisted driving in the runtime (doc 20 §6): between the joystick intent and the command, joystick path only.
// Off by default (a Setup switch, not persisted). The assist may only slow the stick down or bend it; the
// controller still applies STOP, the speed caps, the dead man and the start boost, and the brain's own
// behaviours (Explore, Go to, Return home) never pass through here.
import { ClearanceField } from '../brain/assist/clearance';
import { denormalizeDynamics, DriveHistory, ESTIMATOR_OUTPUT } from '../brain/assist/estimator';
import { PredictiveAssist, type AssistIntervention, type AssistObservation } from '../brain/assist/PredictiveAssist';
import type { ChunkedGrid } from '../brain/map/ChunkedGrid';
import type { Pose } from '../brain/map/params';
import { createDynamicsEstimator, type DynamicsEstimatorModel } from '../brain/ml';
import type { SensorSample } from '../controller';
import type { SessionEvent } from '../recorder/schema';
import { headingToThetaRad, norm360, thetaRadToHeading } from '../shared/angles';
import { NOMINAL_DYNAMICS, type DriveDynamics } from '../shared/dynamics';
import { decodeBundledModel } from './ml';
import type { BundledModel } from './mlModels.generated';
import * as bundled from './mlModels.generated';

// doc 06 joystick curve, mirrored from the controller so the assist can work in speed units.
const DEAD_ZONE = 0.1;
const MIN_SPEED = 24;
const FULL_AT = 0.8;
/** One decision slower than this would delay driving: the assist turns off for the session. To measure on the phone. */
const MAX_DECISION_MS = 40;
/** Fresh decisions at most this often (the simulator evaluation decides every 100 ms). */
const DECIDE_EVERY_MS = 50;
/** Intervention lines in recordings: on every change of kind, and at most this often while it lasts. */
const LOG_INTERVAL_MS = 500;

export type AssistModel = 'learned' | 'nominal';

export type AssistState = Readonly<{
  /** The Setup switch (off by default). */
  assistedDriving: boolean;
  /** Which parameters the assist predicts with; null while off or unavailable. */
  assistModel: AssistModel | null;
  /** What the assist did on the last joystick command. */
  assistIntervention: AssistIntervention | null;
  /** Why the assist is unavailable or which parameters it uses. */
  assistNotice: string | null;
}>;

export const INITIAL_ASSIST: AssistState = {
  assistedDriving: false, assistModel: null, assistIntervention: null, assistNotice: null,
};

type Hooks = {
  log: (event: SessionEvent) => void;
  publish: (state: Partial<AssistState>) => void;
  /** Wall-clock milliseconds for timing a decision (not the scheduler: a fake clock does not move inside a call). */
  clock?: () => number;
};

type Loaded = { model: DynamicsEstimatorModel | null; mode: AssistModel | null; reason: string | null };

/** Reads the estimator and both simulator gates from its manifest (doc 20 §5.1). */
export function loadAssist(source: BundledModel | null): Loaded {
  if (!source) return { model: null, mode: null, reason: 'the dynamics model is not bundled' };
  const bundle = decodeBundledModel(source);
  if (!bundle.ok) return { model: null, mode: null, reason: `the dynamics model is invalid: ${bundle.error}` };
  const gates = bundle.value.manifest.metadata?.gates as { sim?: unknown; nominalSim?: unknown } | undefined;
  if (gates?.nominalSim !== 'passed') {
    return { model: null, mode: null, reason: 'assisted driving did not pass its simulator gate' };
  }
  if (gates.sim !== 'passed') return { model: null, mode: 'nominal', reason: 'typical BB-8 dynamics (the learned estimator did not pass its gate)' };
  const model = createDynamicsEstimator(bundle.value);
  if (!model.ok) return { model: null, mode: 'nominal', reason: `typical BB-8 dynamics (${model.error})` };
  return { model: model.value, mode: 'learned', reason: null };
}

export class RuntimeAssist {
  private loaded?: Loaded;
  private enabled = false;
  private failed: string | null = null;
  private readonly assist = new PredictiveAssist();
  private readonly history = new DriveHistory();
  private readonly estimate = new Float32Array(ESTIMATOR_OUTPUT);
  private lastLog: { kind: AssistIntervention; atMs: number } | null = null;
  private lastTickMs = -Infinity;
  private lastHistoryMs = -Infinity;
  private cached: { bendRad: number; factor: number } | null = null;
  private sent = { speed: 0, theta: 0, go: false };
  private lastObs?: AssistObservation;

  constructor(private readonly hooks: Hooks, private readonly source: BundledModel | null = bundled.dynamicsEstimator) {}

  get active(): boolean {
    return this.enabled && !this.failed && !!this.loaded?.mode;
  }

  setEnabled(on: boolean): void {
    if (!on) {
      this.enabled = false;
      this.reset();
      this.hooks.publish({ assistedDriving: false, assistModel: null, assistIntervention: null });
      return;
    }
    if (!this.loaded) {
      this.loaded = loadAssist(this.source);
      const m = this.loaded.model;
      this.hooks.log({
        k: 'assist', event: this.loaded.mode ? 'loaded' : 'unavailable', mode: this.loaded.mode, reason: this.loaded.reason,
        ...(m && { modelId: m.manifest.modelId, modelVersion: m.manifest.modelVersion, weightsSha256: m.manifest.weights.sha256 }),
      });
    }
    const { mode, reason } = this.loaded;
    const notice = this.failed ? `Assisted driving is off until you reconnect: ${this.failed}`
      : !mode ? `Assisted driving is unavailable: ${reason}` : reason;
    this.enabled = !!mode && !this.failed;
    this.hooks.publish({ assistedDriving: this.enabled, assistModel: this.enabled ? mode : null, assistNotice: notice });
  }

  /** New connection: a failure turned it off for that session only, and the robot (and its dynamics) may differ. */
  onConnected(): void {
    this.failed = null;
    this.reset();
    if (this.enabled || this.loaded?.mode) this.setEnabled(this.enabled);
  }

  /** Stick released, STOP, aim or a brain behaviour took over. */
  reset(): void {
    this.assist.reset();
    this.history.reset();
    this.lastTickMs = -Infinity;
    this.lastHistoryMs = -Infinity;
    this.cached = null;
    this.sent = { speed: 0, theta: 0, go: false };
    this.lastObs = undefined;
  }

  /**
   * The stick the controller should see for a joystick (x, y). Returns the input unchanged while off. The
   * result's radius never exceeds the input's and is in the dead zone only when the assist chose to stop.
   */
  adjust(
    nowMs: number, x: number, y: number, frameDeg: number, maxSpeed: number,
    pose: Readonly<Pose> | null, sample: SensorSample | null, grid: ChunkedGrid,
  ): [number, number] {
    if (!this.active || !pose || !Number.isFinite(x) || !Number.isFinite(y)) return [x, y];
    const radius = Math.min(1, Math.hypot(x, y));
    const max = Math.min(255, Math.max(0, maxSpeed));
    const min = Math.min(max, MIN_SPEED);
    const pushed = radius > DEAD_ZONE && max > 0;
    const stickSpeed = pushed ? Math.round(min + (max - min) * Math.min(1, (radius - DEAD_ZONE) / (FULL_AT - DEAD_ZONE))) : 0;
    const stickHeading = norm360(Math.atan2(x, y) * 180 / Math.PI + frameDeg);
    const theta = headingToThetaRad(stickHeading);
    const obs = this.observation(pose, sample);
    if (!pushed) return [x, y];
    try {
      // The UI repeats a still stick every 175 ms, but finger moves arrive up to ~120 times a second: decide at
      // most every DECIDE_EVERY_MS and apply the last decision's bend and slow-down to the moves in between.
      if (!this.cached || nowMs - this.lastTickMs >= DECIDE_EVERY_MS) {
        const started = this.hooks.clock?.() ?? 0;
        this.lastTickMs = nowMs;
        this.assist.observe(nowMs, obs);
        let params: Readonly<DriveDynamics> = NOMINAL_DYNAMICS;
        const model = this.loaded?.model;
        if (this.loaded?.mode === 'learned' && model && this.history.ready) {
          model.forward(this.history.input, this.estimate);
          params = denormalizeDynamics(this.estimate);
        }
        const field = ClearanceField.fromGrid(grid, obs.x, obs.y);
        const d = this.assist.decide(nowMs, pushed, stickSpeed, theta, obs, field, params);
        const elapsed = (this.hooks.clock?.() ?? 0) - started;
        if (elapsed > MAX_DECISION_MS) this.fail(`one decision took ${elapsed.toFixed(0)} ms`);
        this.cached = { bendRad: d.bendRad, factor: d.factor };
        this.note(nowMs, d.intervention, d.speed, stickSpeed, d.bendRad);
      }
      const { bendRad, factor } = this.cached;
      const speed = factor <= 0 ? 0 : factor >= 1 ? stickSpeed : Math.min(stickSpeed, Math.max(min, Math.round(stickSpeed * factor)));
      if (speed <= 0) return [0, 0];
      // Back to a stick the controller maps to `speed`; never a larger radius than the finger's.
      const r = speed >= stickSpeed || max <= min ? radius
        : Math.min(radius, DEAD_ZONE + (speed - min) / (max - min) * (FULL_AT - DEAD_ZONE) + 1e-6);
      const heading = norm360(Math.round(thetaRadToHeading(theta + bendRad)));
      const angle = (heading - frameDeg) * Math.PI / 180;
      return [r * Math.sin(angle), r * Math.cos(angle)];
    } catch (cause) {
      this.fail(cause instanceof Error ? cause.message : String(cause));
      return [x, y];
    }
  }

  /**
   * What the controller actually sent for the last adjusted stick (after its caps, hold and boost). The
   * estimator's window is sampled at 10 Hz like in training: finger moves add no rows, and a longer gap (the UI
   * repeats a still stick every 175 ms) repeats the latest row.
   */
  noteSent(nowMs: number, command: { kind: 'roll' | 'stop' | 'hold'; speed: number; heading?: number } | undefined): void {
    if (!this.active || !this.lastObs) return;
    if (command && command.kind !== 'hold') {
      const go = command.kind === 'roll' && command.speed > 0;
      const theta = go && command.heading !== undefined ? headingToThetaRad(command.heading) : this.lastObs.theta;
      this.sent = { speed: go ? command.speed : 0, theta, go };
      this.assist.noteSent(nowMs, this.sent.speed, theta, go);
    }
    const rows = this.lastHistoryMs === -Infinity ? 1 : Math.min(30, Math.floor((nowMs - this.lastHistoryMs) / 100));
    if (rows <= 0) return;
    this.lastHistoryMs = rows === 1 ? nowMs : this.lastHistoryMs + rows * 100;
    const { speed, theta, go } = this.sent;
    for (let k = rows - 1; k >= 0; k--) this.history.push(nowMs - 100 * k, this.lastObs, speed, theta, go);
  }

  private observation(pose: Readonly<Pose>, sample: SensorSample | null): AssistObservation {
    // Streamed velocity is in the locator frame, which is the baseline mapper's map frame. With SLAM the map frame
    // can turn away from it after a correction; that rotation is not applied (doc 20 §9).
    this.lastObs = { x: pose.x, y: pose.y, theta: pose.theta, vx: (sample?.vx ?? 0) / 1000, vy: (sample?.vy ?? 0) / 1000 };
    return this.lastObs;
  }

  private note(nowMs: number, kind: AssistIntervention, speed: number, stickSpeed: number, bendRad: number): void {
    this.hooks.publish({ assistIntervention: kind });
    const last = this.lastLog;
    if (last && last.kind === kind && (kind === 'none' || nowMs - last.atMs < LOG_INTERVAL_MS)) return;
    if (!last && kind === 'none') return;
    this.lastLog = { kind, atMs: nowMs };
    this.hooks.log({ k: 'assist', event: 'intervention', kind, speed, stickSpeed, bendDeg: Math.round(bendRad * 180 / Math.PI) });
  }

  private fail(reason: string): void {
    this.failed = reason;
    this.hooks.log({ k: 'assist', event: 'unavailable', mode: null, reason });
    this.hooks.publish({ assistedDriving: false, assistModel: null, assistIntervention: null, assistNotice: `Assisted driving is off until you reconnect: ${reason}` });
    this.enabled = false;
  }
}
