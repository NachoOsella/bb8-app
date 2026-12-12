// Model artifact contract (doc 18 §2). The manifest is produced by tools/ml/common/export.py.

export const MODEL_FORMAT = 'bb8-ml-model';
export const MODEL_FORMAT_VERSION = 1;

export type TensorSpec = {
  readonly name: string;
  readonly shape: readonly number[];
  readonly dtype: 'float32';
  readonly offsetBytes: number;
  readonly byteLength: number;
};

export type GateStatus = 'passed' | 'failed' | 'pending';

export type ModelManifest = {
  readonly format: typeof MODEL_FORMAT;
  readonly formatVersion: typeof MODEL_FORMAT_VERSION;
  readonly modelId: string;
  readonly modelVersion: string;
  readonly architecture: string;
  readonly featureVersion: number;
  readonly weights: {
    readonly file: string;
    readonly byteOrder: 'little-endian';
    readonly byteLength: number;
    readonly sha256: string;
  };
  readonly tensors: readonly TensorSpec[];
  /** Free-form JSON from training (gates, decisionThreshold, actionSetVersion, ...). Read with care. */
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type ModelBundle = {
  readonly manifest: ModelManifest;
  readonly tensors: ReadonlyMap<string, Float32Array>;
};

export const MAP_COMPLETER = {
  architecture: 'map-completer-unet-v1', featureVersion: 1, size: 64, channels: 3,
} as const;

export const EXPLORE_POLICY = {
  architecture: 'explore-policy-v1', featureVersion: 1, inputSize: 685, actions: 7,
} as const;

/** Learned drive-dynamics estimator for assisted driving (doc 20 §4); hidden widths come from the tensors. */
export const DYNAMICS_ESTIMATOR = {
  architecture: 'dynamics-estimator-v1', featureVersion: 1, inputSize: 210, outputs: 11,
} as const;

export const SUPPORTED_ARCHITECTURES: readonly string[] = [
  MAP_COMPLETER.architecture, EXPLORE_POLICY.architecture, DYNAMICS_ESTIMATOR.architecture,
];
