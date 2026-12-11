import { err, ok, type Result } from '../../shared/result';
import { checkTensorShapes } from './bundle';
import { concatChannels, pointwise, sepConvRelu, sigmoid, upsampleNearest2x } from './ops';
import { MAP_COMPLETER, type ModelBundle, type ModelManifest } from './types';

export type MapCompleterModel = {
  readonly manifest: ModelManifest;
  /** Bytes of Float32 workspace allocated once at construction. */
  readonly workspaceBytes: number;
  /** input: NHWC [64,64,3] features; output: [64,64,1] occupancy probabilities. No allocation. */
  forward(input: Float32Array, output: Float32Array): void;
};

type Sep = { dwW: Float32Array; dwB: Float32Array; pwW: Float32Array; pwB: Float32Array; cin: number; cout: number; stride: number };

// [name, cin, cout, stride] in architecture order (tools/ml/common/models.py, map-completer-unet-v1).
const BLOCKS: readonly (readonly [string, number, number, number])[] = [
  ['enc0.0', 3, 16, 1], ['enc0.1', 16, 16, 1],
  ['enc1.down', 16, 32, 2], ['enc1.0', 32, 32, 1],
  ['enc2.down', 32, 48, 2], ['enc2.0', 48, 48, 1],
  ['bott.down', 48, 64, 2], ['bott.0', 64, 64, 1],
  ['dec2.0', 64 + 48, 48, 1], ['dec2.1', 48, 48, 1],
  ['dec1.0', 48 + 32, 32, 1], ['dec1.1', 32, 32, 1],
  ['dec0.0', 32 + 16, 16, 1], ['dec0.1', 16, 16, 1],
];

export const MAP_COMPLETER_TENSORS: readonly (readonly [string, readonly number[]])[] = [
  ...BLOCKS.flatMap(([name, cin, cout]) => [
    [`${name}.dw.weight`, [3, 3, cin, 1]],
    [`${name}.dw.bias`, [cin]],
    [`${name}.pw.weight`, [1, 1, cin, cout]],
    [`${name}.pw.bias`, [cout]],
  ] as const),
  ['head.weight', [1, 1, 16, 1]],
  ['head.bias', [1]],
];

export function createMapCompleter(bundle: ModelBundle): Result<MapCompleterModel, string> {
  const { manifest, tensors } = bundle;
  if (manifest.architecture !== MAP_COMPLETER.architecture) return err(`architecture ${manifest.architecture} is not ${MAP_COMPLETER.architecture}`);
  if (manifest.featureVersion !== MAP_COMPLETER.featureVersion) return err(`featureVersion ${manifest.featureVersion} is not ${MAP_COMPLETER.featureVersion}`);
  const shapes = checkTensorShapes(bundle, MAP_COMPLETER_TENSORS);
  if (!shapes.ok) return shapes;

  const t = (name: string): Float32Array => tensors.get(name)!;
  const sep = ([name, cin, cout, stride]: readonly [string, number, number, number]): Sep => ({
    dwW: t(`${name}.dw.weight`), dwB: t(`${name}.dw.bias`), pwW: t(`${name}.pw.weight`), pwB: t(`${name}.pw.bias`), cin, cout, stride,
  });
  const [enc00, enc01, enc1d, enc10, enc2d, enc20, bottd, bott0, dec20, dec21, dec10, dec11, dec00, dec01] = BLOCKS.map(sep) as [
    Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep];
  const headW = t('head.weight');
  const headB = t('head.bias');

  const S = MAP_COMPLETER.size;
  const inputLength = S * S * MAP_COMPLETER.channels;
  const outputLength = S * S;
  // Workspace, allocated once. Stage buffers hold the skip connections; p/q ping-pong block outputs;
  // cat holds [upsampled, skip] (largest at decoder 0: 64*64*48); row is one depthwise output row.
  const e0 = new Float32Array(S * S * 16);
  const e1 = new Float32Array((S / 2) * (S / 2) * 32);
  const e2 = new Float32Array((S / 4) * (S / 4) * 48);
  const p = new Float32Array(S * S * 16);
  const q = new Float32Array(S * S * 16);
  const cat = new Float32Array(S * S * 48);
  const row = new Float32Array(S * 48); // widest depthwise row: decoder 0, 64 pixels x 48 channels
  const workspaceBytes = 4 * (e0.length + e1.length + e2.length + p.length + q.length + cat.length + row.length);

  const run = (b: Sep, input: Float32Array, size: number, output: Float32Array): void =>
    sepConvRelu(input, size, size, b.cin, b.stride, b.dwW, b.dwB, b.pwW, b.pwB, b.cout, output, row);
  const decode = (low: Float32Array, lowSize: number, lowC: number, skip: Float32Array, skipC: number,
    first: Sep, second: Sep, output: Float32Array): void => {
    const size = lowSize * 2;
    const channels = lowC + skipC;
    upsampleNearest2x(low, lowSize, lowSize, lowC, cat, channels, 0);
    concatChannels(skip, size * size, skipC, cat, channels, lowC);
    run(first, cat, size, p);
    run(second, p, size, output);
  };

  return ok({
    manifest,
    workspaceBytes,
    forward(input: Float32Array, output: Float32Array): void {
      if (input.length !== inputLength || output.length !== outputLength) {
        throw new RangeError(`map completer expects input ${inputLength} and output ${outputLength}`);
      }
      run(enc00, input, S, p);
      run(enc01, p, S, e0);
      run(enc1d, e0, S, p);
      run(enc10, p, S / 2, e1);
      run(enc2d, e1, S / 2, p);
      run(enc20, p, S / 4, e2);
      run(bottd, e2, S / 4, p);
      run(bott0, p, S / 8, q);
      decode(q, S / 8, 64, e2, 48, dec20, dec21, q);
      decode(q, S / 4, 48, e1, 32, dec10, dec11, q);
      decode(q, S / 2, 32, e0, 16, dec00, dec01, q);
      pointwise(q, S * S, 16, headW, headB, 1, output, 0);
      sigmoid(output, outputLength);
    },
  });
}
