import { extractMapFeatures, mapCropOrigin, OBSERVED_MIN_ABS_L } from '../brain/map/mlFeatures';
import type { ChunkedGrid } from '../brain/map/ChunkedGrid';
import type { Pose } from '../brain/map/params';
import { PredictedLayer, type PredictedOccupancy } from '../brain/map/predicted';
import {
  argmax, createExplorePolicy, createMapCompleter, decodeModelBundle, EXPLORE_POLICY, MAP_COMPLETER,
  type ExplorePolicyModel, type MapCompleterModel, type ModelBundle, type ModelManifest,
} from '../brain/ml';
import type { PredictedPenaltyFn } from '../brain/planning';
import { base64Decode } from '../shared/base64';
import { err, type Result } from '../shared/result';
import type { BundledModel } from './mlModels.generated';

/*
 * Phase 9 models in the app (doc 18 §2–§4): loaded lazily from the bundled artifacts, validated
 * once, and never in charge. Every failure leaves the classical map, planner and Explore running.
 */

export type ExplorePolicy = 'classic' | 'rl';
export type ModelSource = Readonly<{ mapCompleter: BundledModel | null; explorePolicy: BundledModel | null }>;
export type ModelInfo = Readonly<{ modelId: string; modelVersion: string; weightsSha256: string; featureVersion: number }>;

/** Policy action names, in the order of the logits (actionSetVersion 1, SPEC). */
export const EXPLORE_ACTIONS = [
  'GoToNearestFrontier', 'GoToLargestFrontier', 'ConfirmPredictedWall', 'WallFollowLeft', 'WallFollowRight',
  'RelocalizeAtKnownObstacle', 'ReturnHome',
] as const;

/** A* soft cost per unit of predicted probability, once the model is activated (doc 18 §3). */
export const PREDICTED_COST_LAMBDA = 4;
const DEFAULT_DECISION_THRESHOLD = 0.5;

export function modelInfo(manifest: ModelManifest): ModelInfo {
  return {
    modelId: manifest.modelId, modelVersion: manifest.modelVersion,
    weightsSha256: manifest.weights.sha256, featureVersion: manifest.featureVersion,
  };
}

function metadata(manifest: ModelManifest, key: string): unknown {
  return manifest.metadata?.[key];
}

/** Both the simulator and the real-room gate passed (doc 18 §3); until then predictions are display only. */
export function isActivated(manifest: ModelManifest): boolean {
  const gates = metadata(manifest, 'gates') as { sim?: unknown; real?: unknown } | undefined;
  return typeof gates === 'object' && gates !== null && gates.sim === 'passed' && gates.real === 'passed';
}

/** The held-out simulator gate passed (doc 18 §3). */
export function passedSim(manifest: ModelManifest): boolean {
  const gates = metadata(manifest, 'gates') as { sim?: unknown } | undefined;
  return typeof gates === 'object' && gates !== null && gates.sim === 'passed';
}

export function decisionThreshold(manifest: ModelManifest): number {
  const value = metadata(manifest, 'decisionThreshold');
  return typeof value === 'number' && value > 0 && value < 1 ? value : DEFAULT_DECISION_THRESHOLD;
}

export function decodeBundledModel(source: BundledModel | null): Result<ModelBundle, string> {
  if (!source) return err('not bundled');
  const bytes = base64Decode(source.weightsBase64.join(''));
  if (!bytes.ok) return err(`weights: ${bytes.error}`);
  const bundle = decodeModelBundle(source.manifest, bytes.value);
  // Random-weight placeholders validate, but must never reach the Map or BB-8.
  if (bundle.ok && metadata(bundle.value.manifest, 'untrained') === true) return err('untrained placeholder weights');
  return bundle;
}

export function loadMapCompleter(source: BundledModel | null): Result<MapCompleterModel, string> {
  const bundle = decodeBundledModel(source);
  return bundle.ok ? createMapCompleter(bundle.value) : bundle;
}

/**
 * The policy is offered only when its simulator gate ran with predictions from the very map completer
 * that ships with it (its weights' SHA-256 is recorded by tools/ml/rl/evaluate.ts --write-gate).
 */
export function loadExplorePolicy(source: BundledModel | null, completer?: unknown): Result<ExplorePolicyModel, string> {
  const bundle = decodeBundledModel(source);
  if (!bundle.ok) return bundle;
  const actionSet = metadata(bundle.value.manifest, 'actionSetVersion');
  if (actionSet !== 1) return err(`unsupported actionSetVersion ${String(actionSet)}`);
  // The policy drives BB-8, so it is offered only after beating classic Explore in the simulator (ADR-028).
  if (!passedSim(bundle.value.manifest)) return err('has not passed its simulator gate');
  const evaluation = metadata(bundle.value.manifest, 'simEvaluation') as { mapCompleterSha256?: unknown } | undefined;
  const shipped = (completer as { weights?: { sha256?: unknown } } | undefined)?.weights?.sha256;
  if (typeof shipped !== 'string' || evaluation?.mapCompleterSha256 !== shipped) {
    return err('was gated with a different map completer than the bundled one');
  }
  return createExplorePolicy(bundle.value);
}

/** The predicted cells worth drawing: [i, j] pairs of cells at or above the decision threshold. */
export type PredictedWalls = Readonly<{ revision: number; res: number; cells: Int32Array }>;

/**
 * Runs the map completer on a crop around BB-8 and keeps the latest prediction in its own layer.
 * Buffers are allocated once; the ChunkedGrid is only read.
 */
export class MapPredictor {
  readonly layer: PredictedLayer;
  readonly info: ModelInfo;
  readonly threshold: number;
  readonly activated: boolean;
  private readonly features: Float32Array;
  private readonly probabilities: Float32Array;
  private drawn?: PredictedWalls;

  constructor(private readonly model: MapCompleterModel) {
    const { size, channels } = MAP_COMPLETER;
    this.layer = new PredictedLayer(size);
    this.features = new Float32Array(size * size * channels);
    this.probabilities = new Float32Array(size * size);
    this.info = modelInfo(model.manifest);
    this.threshold = decisionThreshold(model.manifest);
    this.activated = isActivated(model.manifest);
  }

  /** Predicts around `pose`. Returns null, or why it failed; a failure clears the layer. */
  run(grid: ChunkedGrid, pose: Readonly<Pose>, nowMs: number): string | null {
    try {
      const { i0, j0 } = mapCropOrigin(pose, grid.res);
      extractMapFeatures(grid, i0, j0, this.features);
      this.model.forward(this.features, this.probabilities);
      const { modelId, modelVersion, weightsSha256: sha256 } = this.info;
      if (this.layer.update(i0, j0, this.probabilities, this.features, { modelId, modelVersion, sha256, atMs: nowMs })) {
        return null;
      }
      this.layer.clear();
      return 'prediction outside [0, 1]';
    } catch (cause) {
      this.layer.clear();
      return cause instanceof Error ? cause.message : String(cause);
    }
  }

  clear(): void {
    if (this.layer.meta) this.layer.clear();
  }

  /** One forward pass on a blank (all unknown) crop, for the load-time speed check; touches no layer. */
  warmUp(): void {
    this.features.fill(0);
    for (let k = 0; k < this.features.length; k += MAP_COMPLETER.channels) this.features[k] = 0.5;
    this.model.forward(this.features, this.probabilities);
  }

  /** What the Map draws; rebuilt only when the layer changes. */
  walls(res: number): PredictedWalls | null {
    if (!this.layer.meta) return null;
    const { revision } = this.layer;
    if (this.drawn?.revision === revision && this.drawn.res === res) return this.drawn;
    const cells: number[] = [];
    this.layer.forEachPredicted(this.threshold, (i, j) => cells.push(i, j));
    this.drawn = { revision, res, cells: Int32Array.from(cells) };
    return this.drawn;
  }

  /** A* soft cost λ·p on cells the live grid still has unobserved; never negative or infinite. */
  penalty(grid: ChunkedGrid): PredictedPenaltyFn {
    const layer: PredictedOccupancy = this.layer;
    return (i, j) => {
      if (Math.abs(grid.get(i, j)) > OBSERVED_MIN_ABS_L) return 0;
      const p = layer.probabilityAt(i, j);
      return p === undefined || !(p >= 0 && p <= 1) ? 0 : PREDICTED_COST_LAMBDA * p;
    };
  }
}

/** Deterministic argmax over the policy's logits, into a buffer allocated once. Throws on a bad output. */
export class PolicyDecider {
  readonly info: ModelInfo;
  private readonly logits = new Float32Array(EXPLORE_POLICY.actions);

  constructor(private readonly model: ExplorePolicyModel) {
    this.info = modelInfo(model.manifest);
  }

  decide(observation: Float32Array): number {
    if (observation.length !== EXPLORE_POLICY.inputSize) throw new Error(`observation has ${observation.length} values`);
    this.model.forward(observation, this.logits);
    for (const logit of this.logits) if (!Number.isFinite(logit)) throw new Error('non-finite policy logit');
    return argmax(this.logits);
  }
}
