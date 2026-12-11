import { err, ok, type Result } from '../../shared/result';
import { checkTensorShapes } from './bundle';
import { conv3x3, dense, maxPool2x2, relu } from './ops';
import { EXPLORE_POLICY, type ModelBundle, type ModelManifest } from './types';

export type ExplorePolicyModel = {
  readonly manifest: ModelManifest;
  readonly workspaceBytes: number;
  /** input: 685 values (NHWC [15,15,3] image, then 10 scalars); logits: 7 action logits. No allocation. */
  forward(input: Float32Array, logits: Float32Array): void;
};

const IMAGE = 15;
const IMAGE_CHANNELS = 3;
const CONV_CHANNELS = 8;
const POOLED = Math.floor(IMAGE / 2); // 7
const SCALARS = 10;
const FEATURES = POOLED * POOLED * CONV_CHANNELS + SCALARS; // 402
const HIDDEN = 64;

export const EXPLORE_POLICY_TENSORS: readonly (readonly [string, readonly number[]])[] = [
  ['conv.weight', [3, 3, IMAGE_CHANNELS, CONV_CHANNELS]],
  ['conv.bias', [CONV_CHANNELS]],
  ['fc1.weight', [FEATURES, HIDDEN]],
  ['fc1.bias', [HIDDEN]],
  ['fc2.weight', [HIDDEN, EXPLORE_POLICY.actions]],
  ['fc2.bias', [EXPLORE_POLICY.actions]],
];

export function createExplorePolicy(bundle: ModelBundle): Result<ExplorePolicyModel, string> {
  const { manifest, tensors } = bundle;
  if (manifest.architecture !== EXPLORE_POLICY.architecture) return err(`architecture ${manifest.architecture} is not ${EXPLORE_POLICY.architecture}`);
  if (manifest.featureVersion !== EXPLORE_POLICY.featureVersion) return err(`featureVersion ${manifest.featureVersion} is not ${EXPLORE_POLICY.featureVersion}`);
  const shapes = checkTensorShapes(bundle, EXPLORE_POLICY_TENSORS);
  if (!shapes.ok) return shapes;

  const t = (name: string): Float32Array => tensors.get(name)!;
  const convW = t('conv.weight'), convB = t('conv.bias');
  const fc1W = t('fc1.weight'), fc1B = t('fc1.bias');
  const fc2W = t('fc2.weight'), fc2B = t('fc2.bias');
  const imageLength = IMAGE * IMAGE * IMAGE_CHANNELS; // 675
  const pooledLength = POOLED * POOLED * CONV_CHANNELS; // 392

  const conv = new Float32Array(IMAGE * IMAGE * CONV_CHANNELS);
  const features = new Float32Array(FEATURES);
  const hidden = new Float32Array(HIDDEN);
  const workspaceBytes = 4 * (conv.length + features.length + hidden.length);

  return ok({
    manifest,
    workspaceBytes,
    forward(input: Float32Array, logits: Float32Array): void {
      if (input.length !== EXPLORE_POLICY.inputSize || logits.length !== EXPLORE_POLICY.actions) {
        throw new RangeError(`explore policy expects input ${EXPLORE_POLICY.inputSize} and logits ${EXPLORE_POLICY.actions}`);
      }
      // The image occupies input[0, 675) in NHWC order, so the conv reads `input` directly.
      conv3x3(input, IMAGE, IMAGE, IMAGE_CHANNELS, convW, convB, CONV_CHANNELS, conv);
      relu(conv, conv.length);
      maxPool2x2(conv, IMAGE, IMAGE, CONV_CHANNELS, features);
      for (let k = 0; k < SCALARS; k++) features[pooledLength + k] = input[imageLength + k]!;
      dense(features, FEATURES, fc1W, fc1B, HIDDEN, hidden);
      relu(hidden, HIDDEN);
      dense(hidden, HIDDEN, fc2W, fc2B, EXPLORE_POLICY.actions, logits);
    },
  });
}
