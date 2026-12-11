import { err, ok, type Result } from '../../shared/result';
import { dense } from './ops';
import { DYNAMICS_ESTIMATOR, type ModelBundle, type ModelManifest } from './types';

export type DynamicsEstimatorModel = {
  readonly manifest: ModelManifest;
  readonly parameterCount: number;
  readonly workspaceBytes: number;
  /** input: 210 values (30 ticks × 7 features, oldest first); output: 11 range-normalized parameters. No allocation. */
  forward(input: Float32Array, output: Float32Array): void;
};

const NAMES = ['fc1.weight', 'fc1.bias', 'fc2.weight', 'fc2.bias', 'fc3.weight', 'fc3.bias'] as const;

/**
 * MLP input → tanh → tanh → linear (doc 20 §4). Hidden widths come from the tensor shapes, so the training
 * run can choose them; every shape is checked against its neighbours.
 */
export function createDynamicsEstimator(bundle: ModelBundle): Result<DynamicsEstimatorModel, string> {
  const { manifest, tensors } = bundle;
  if (manifest.architecture !== DYNAMICS_ESTIMATOR.architecture) return err(`architecture ${manifest.architecture} is not ${DYNAMICS_ESTIMATOR.architecture}`);
  if (manifest.featureVersion !== DYNAMICS_ESTIMATOR.featureVersion) return err(`featureVersion ${manifest.featureVersion} is not ${DYNAMICS_ESTIMATOR.featureVersion}`);
  if (manifest.tensors.length !== NAMES.length) return err(`expected ${NAMES.length} tensors, manifest has ${manifest.tensors.length}`);
  const shape = (name: string) => manifest.tensors.find(t => t.name === name)?.shape;
  const [w1, b1, w2, b2, w3, b3] = NAMES.map(shape);
  if (!w1 || !b1 || !w2 || !b2 || !w3 || !b3 || NAMES.some(name => !tensors.has(name))) return err('missing tensor');
  const h1 = w1[1] ?? 0;
  const h2 = w2[1] ?? 0;
  const ok2 = (s: readonly number[], expected: readonly number[]) => s.length === expected.length && s.every((d, i) => d === expected[i]);
  if (!ok2(w1, [DYNAMICS_ESTIMATOR.inputSize, h1]) || !ok2(b1, [h1]) || !ok2(w2, [h1, h2]) || !ok2(b2, [h2])
    || !ok2(w3, [h2, DYNAMICS_ESTIMATOR.outputs]) || !ok2(b3, [DYNAMICS_ESTIMATOR.outputs]) || h1 > 1024 || h2 > 1024) {
    return err('tensor shapes do not form an MLP 210 -> h1 -> h2 -> 11');
  }
  const t = (name: string): Float32Array => tensors.get(name)!;
  const fc1W = t('fc1.weight'), fc1B = t('fc1.bias');
  const fc2W = t('fc2.weight'), fc2B = t('fc2.bias');
  const fc3W = t('fc3.weight'), fc3B = t('fc3.bias');
  const hidden1 = new Float32Array(h1);
  const hidden2 = new Float32Array(h2);
  const parameterCount = NAMES.reduce((sum, name) => sum + t(name).length, 0);

  return ok({
    manifest,
    parameterCount,
    workspaceBytes: 4 * (h1 + h2),
    forward(input: Float32Array, output: Float32Array): void {
      if (input.length !== DYNAMICS_ESTIMATOR.inputSize || output.length !== DYNAMICS_ESTIMATOR.outputs) {
        throw new RangeError(`dynamics estimator expects input ${DYNAMICS_ESTIMATOR.inputSize} and output ${DYNAMICS_ESTIMATOR.outputs}`);
      }
      dense(input, DYNAMICS_ESTIMATOR.inputSize, fc1W, fc1B, h1, hidden1);
      tanh(hidden1, h1);
      dense(hidden1, h1, fc2W, fc2B, h2, hidden2);
      tanh(hidden2, h2);
      dense(hidden2, h2, fc3W, fc3B, DYNAMICS_ESTIMATOR.outputs, output);
    },
  });
}

function tanh(values: Float32Array, length: number): void {
  for (let k = 0; k < length; k++) values[k] = Math.tanh(values[k]!);
}
