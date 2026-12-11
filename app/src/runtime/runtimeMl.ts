import type { ChunkedGrid } from '../brain/map/ChunkedGrid';
import type { Pose } from '../brain/map/params';
import type { PredictedOccupancy } from '../brain/map/predicted';
import { CostMap, type PredictedPenaltyFn } from '../brain/planning';
import type { SessionEvent, SessionHeader } from '../recorder/schema';
import type { Result } from '../shared/result';
import {
  EXPLORE_ACTIONS, loadExplorePolicy, loadMapCompleter, MapPredictor, PolicyDecider,
  type ExplorePolicy, type ModelInfo, type ModelSource, type PredictedWalls,
} from './ml';
import * as bundled from './mlModels.generated';

const REFRESH_MS = 2000;
/** After a new obstacle, predict again this soon, but not more often. */
const AFTER_OBSTACLE_MS = 300;
/** One forward pass slower than this stalls driving: predictions turn off for the session. To measure on the phone. */
const MAX_INFERENCE_MS = 200;

export type MlState = Readonly<{
  /** The Setup switch for the predicted-wall research overlay (off by default). */
  predictedWalls: boolean;
  /** What the overlay draws, while it is on. */
  predicted: PredictedWalls | null;
  /** Both models validated, so the Map may offer RL; null until first checked. */
  rlAvailable: boolean | null;
  explorePolicy: ExplorePolicy;
  /** The last reason a model is unavailable or was turned off. */
  mlNotice: string | null;
}>;

export const INITIAL_ML: MlState = {
  predictedWalls: false, predicted: null, rlAvailable: null, explorePolicy: 'classic', mlNotice: null,
};

type Hooks = {
  now: () => number;
  log: (event: SessionEvent) => void;
  publish: (state: Partial<MlState>) => void;
  /** Predictions failed while RL explore needed them. */
  rlLost: (reason: string) => void;
};

/** A cost map whose A* soft cost includes predictions once the model is activated (doc 18 §3). */
export class PredictedCostMap extends CostMap {
  penalty?: PredictedPenaltyFn;

  override traversalCost(i: number, j: number, safeRoute = false, predictedPenalty = this.penalty): number {
    return super.traversalCost(i, j, safeRoute, predictedPenalty);
  }
}

const featureVersion = (info: ModelInfo) => String(info.featureVersion);
const NO_MODEL = { modelId: null, modelVersion: null, weightsSha256: null };

/**
 * The runtime side of Phase 9: lazy model loading, the 2 s prediction refresh, the RL decider,
 * and what goes in recordings. Nothing here writes the ChunkedGrid or commands motors.
 */
export class RuntimeMl {
  private predictor?: Result<MapPredictor, string>;
  private policy?: Result<PolicyDecider, string>;
  private overlay = false;
  private explorePolicy: ExplorePolicy = 'classic';
  private rlExploring = false;
  private rlFailure: string | null = null;
  /** Why predictions were turned off this session; cleared on the next connection. */
  private failed: string | null = null;
  private lastRunAtMs = -Infinity;
  private seenObstacleAtMs: number | null = null;
  private cachedPenalty?: { grid: ChunkedGrid; fn: PredictedPenaltyFn };

  constructor(private readonly hooks: Hooks, private readonly source: ModelSource = bundled) {}

  setPredictedWalls(on: boolean): void {
    if (!on) {
      this.overlay = false;
      if (!this.rlExploring) this.mapPredictor()?.clear();
      this.hooks.publish({ predictedWalls: false, predicted: null });
      return;
    }
    const predictor = this.mapPredictor();
    const notice = !predictor ? this.notice('map-completer') : this.failed ? `Predicted walls are off until you reconnect: ${this.failed}` : null;
    this.overlay = !notice;
    this.lastRunAtMs = -Infinity;
    this.hooks.publish({ predictedWalls: this.overlay, mlNotice: notice });
  }

  /** Validates both models (loading them once); RL needs the map completer's predictions too. */
  checkRl(): boolean {
    // After a prediction failure RL cannot run this session, so it is not offered.
    const available = !this.failed && !!this.mapPredictor() && !!this.decider();
    this.hooks.publish({ rlAvailable: available });
    return available;
  }

  setExplorePolicy(policy: ExplorePolicy): ExplorePolicy {
    this.explorePolicy = policy === 'rl' && this.checkRl() ? 'rl' : 'classic';
    this.hooks.publish({ explorePolicy: this.explorePolicy });
    return this.explorePolicy;
  }

  get policySelected(): ExplorePolicy {
    return this.explorePolicy;
  }

  /** The decider for an RL Explore, or undefined to explore the classic way. */
  startRlExplore(grid: ChunkedGrid, pose: Readonly<Pose>, nowMs: number): ((observation: Float32Array) => number) | undefined {
    const decider = this.explorePolicy === 'rl' && !this.failed && this.mapPredictor() ? this.decider() : undefined;
    if (!decider) return undefined;
    this.rlExploring = true;
    this.rlFailure = null;
    // The first decision already looks at predictions.
    this.lastRunAtMs = -Infinity;
    this.tick(grid, pose, nowMs, this.seenObstacleAtMs);
    if (!this.rlExploring) return undefined;
    return observation => {
      try {
        const action = decider.decide(observation);
        this.hooks.log({
          k: 'ml', event: 'decision', ...this.policyLine(decider.info), policy: 'rl', action: EXPLORE_ACTIONS[action] ?? String(action),
        });
        return action;
      } catch (cause) {
        // Reported after the step, which the runtime then discards for a classic Explore.
        this.rlFailure ??= cause instanceof Error ? cause.message : String(cause);
        return 0;
      }
    };
  }

  stopRlExplore(): void {
    if (!this.rlExploring) return;
    this.rlExploring = false;
    this.rlFailure = null;
    if (!this.overlay) this.mapPredictor()?.clear();
  }

  /** The policy failed during the last step; the caller falls back to classic Explore. */
  takeRlFailure(): string | null {
    const failure = this.rlFailure;
    this.rlFailure = null;
    return failure;
  }

  /** Predictions for the behaviors, only while RL explore uses them. */
  predicted(): PredictedOccupancy | undefined {
    return this.rlExploring && this.predictor?.ok ? this.predictor.value.layer : undefined;
  }

  /** The A* soft cost, only for an activated model with a prediction to apply. Today's gates keep it off. */
  penalty(grid: ChunkedGrid): PredictedPenaltyFn | undefined {
    const predictor = this.predictor?.ok ? this.predictor.value : undefined;
    if (!predictor?.activated || !predictor.layer.meta || (!this.overlay && !this.rlExploring)) return undefined;
    if (this.cachedPenalty?.grid !== grid) this.cachedPenalty = { grid, fn: predictor.penalty(grid) };
    return this.cachedPenalty.fn;
  }

  /**
   * Called with each sensor sample while connected and mapping, and never while a finger drives:
   * predicts every ~2 s, and soon after a new obstacle.
   */
  tick(grid: ChunkedGrid, pose: Readonly<Pose>, nowMs: number, newObstacleAtMs: number | null): void {
    if ((!this.overlay && !this.rlExploring) || this.failed) return;
    const predictor = this.predictor?.ok ? this.predictor.value : undefined;
    if (!predictor) return;
    const obstacle = newObstacleAtMs !== this.seenObstacleAtMs;
    if (nowMs - this.lastRunAtMs < (obstacle ? AFTER_OBSTACLE_MS : REFRESH_MS)) return;
    this.seenObstacleAtMs = newObstacleAtMs;
    this.lastRunAtMs = nowMs;
    const startedAtMs = this.hooks.now();
    const error = predictor.run(grid, pose, nowMs);
    const tookMs = this.hooks.now() - startedAtMs;
    if (error || tookMs > MAX_INFERENCE_MS) {
      this.fail(error ?? `one prediction took ${Math.round(tookMs)} ms`);
      return;
    }
    if (this.overlay) this.hooks.publish({ predicted: predictor.walls(grid.res) });
  }

  /** A re-anchor, a loaded room, a cleared map or a disconnect: the old prediction no longer fits. */
  clear(): void {
    if (this.predictor?.ok) this.predictor.value.clear();
    this.lastRunAtMs = -Infinity;
    this.hooks.publish({ predicted: null });
  }

  /** A new connection: predictions may run again. */
  resetSession(): void {
    this.failed = null;
    this.seenObstacleAtMs = null;
    this.clear();
  }

  header(): SessionHeader['ml'] {
    const predictor = this.predictor?.ok ? this.predictor.value.info : undefined;
    const policy = this.explorePolicy === 'rl' && this.policy?.ok ? this.policy.value.info : undefined;
    const inUse = this.overlay || this.explorePolicy === 'rl';
    const model = (info: ModelInfo | undefined) => info
      ? { modelId: info.modelId, modelVersion: info.modelVersion, weightsSha256: info.weightsSha256 } : NO_MODEL;
    return {
      mapCompleter: model(inUse ? predictor : undefined),
      exploration: { policy: this.explorePolicy, ...model(policy) },
    };
  }

  private fail(reason: string): void {
    this.failed = reason;
    this.overlay = false;
    if (this.predictor?.ok) this.predictor.value.clear();
    this.hooks.log({ k: 'diag', what: 'ml-predictions-off', detail: { reason } });
    this.hooks.publish({ predictedWalls: false, predicted: null, mlNotice: `Predicted walls turned off: ${reason}` });
    if (this.rlExploring) {
      this.stopRlExplore();
      this.hooks.rlLost(reason);
    }
  }

  private notice(model: 'map-completer' | 'explore-policy'): string {
    const loaded = model === 'map-completer' ? this.predictor : this.policy;
    return loaded && !loaded.ok ? `The ${model} model is unavailable: ${loaded.error}` : '';
  }

  private mapPredictor(): MapPredictor | undefined {
    if (!this.predictor) {
      const model = loadMapCompleter(this.source.mapCompleter);
      this.predictor = model.ok ? this.timed(new MapPredictor(model.value)) : model;
      this.loaded('map-completer', this.predictor.ok ? this.predictor.value.info : this.predictor.error);
    }
    return this.predictor.ok ? this.predictor.value : undefined;
  }

  /**
   * Times one forward pass when the model loads (Setup switch or Map sheet, before any autonomy), so a
   * phone too slow for the budget never runs a first slow pass in the middle of a drive.
   */
  private timed(predictor: MapPredictor): Result<MapPredictor, string> {
    try {
      const startedAtMs = this.hooks.now();
      predictor.warmUp();
      const ms = this.hooks.now() - startedAtMs;
      return ms > MAX_INFERENCE_MS
        ? { ok: false, error: `one forward pass took ${Math.round(ms)} ms (budget ${MAX_INFERENCE_MS} ms)` }
        : { ok: true, value: predictor };
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }

  private decider(): PolicyDecider | undefined {
    if (!this.policy) {
      const model = loadExplorePolicy(this.source.explorePolicy, this.source.mapCompleter?.manifest);
      this.policy = model.ok ? { ok: true, value: new PolicyDecider(model.value) } : model;
      this.loaded('explore-policy', this.policy.ok ? this.policy.value.info : this.policy.error);
    }
    return this.policy.ok ? this.policy.value : undefined;
  }

  private loaded(model: 'map-completer' | 'explore-policy', result: ModelInfo | string): void {
    if (typeof result === 'string') {
      this.hooks.log({ k: 'diag', what: 'ml-unavailable', detail: { model, error: result } });
      this.hooks.publish({ mlNotice: this.notice(model) });
    } else if (model === 'map-completer') {
      this.hooks.log({
        k: 'ml', event: 'loaded', modelId: result.modelId, modelVersion: result.modelVersion,
        weightsSha256: result.weightsSha256, featureVersion: featureVersion(result),
        actionSetVersion: null, policy: null, action: null,
      });
    } else {
      this.hooks.log({ k: 'ml', event: 'loaded', ...this.policyLine(result), policy: null, action: null });
    }
  }

  private policyLine(info: ModelInfo) {
    return {
      modelId: info.modelId, modelVersion: info.modelVersion, weightsSha256: info.weightsSha256,
      featureVersion: featureVersion(info), actionSetVersion: '1',
    };
  }
}
