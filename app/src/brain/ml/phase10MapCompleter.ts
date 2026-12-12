// Deterministic pure-TypeScript inference for Map Completer v2 (multitask U-Net).
// Mirrors MapCompleterV2 in tools/ml/phase10/models.py. Zero heap allocations in forward().
// Output channels (NHWC [64, 64, 7]):
//   0: wallProb (sigmoid), 1: wallCos2 (tanh), 2: wallSin2 (tanh),
//   3: cornerProb (sigmoid), 4: openingProb (sigmoid),
//   5: isolatedObstacleProb (sigmoid), 6: uncertainty (sigmoid).

import { PHASE10_MAP_V2_SCHEMA } from '../../shared/phase10';
import { err, ok, type Result } from '../../shared/result';
import { concatChannels, pointwise, sepConvRelu, upsampleNearest2x } from './ops';
import {
  checkPhase10Gates,
  checkPhase10TensorShapes,
  type Phase10GateOptions,
  type Phase10ModelBundle,
  type Phase10ModelManifest,
} from './phase10Bundle';

const SIZE = PHASE10_MAP_V2_SCHEMA.size; // 64
const IN_CH = PHASE10_MAP_V2_SCHEMA.inputChannels; // 3
const OUT_CH = PHASE10_MAP_V2_SCHEMA.outputChannels; // 7
const PIXELS = SIZE * SIZE; // 4096
const INPUT_LEN = PIXELS * IN_CH; // 12288
const OUTPUT_LEN = PIXELS * OUT_CH; // 28672

type Sep = {
  dwW: Float32Array;
  dwB: Float32Array;
  pwW: Float32Array;
  pwB: Float32Array;
  cin: number;
  cout: number;
  stride: number;
};

const BLOCKS: readonly (readonly [string, number, number, number])[] = [
  ['enc0.0', 3, 16, 1],
  ['enc0.1', 16, 16, 1],
  ['enc1.down', 16, 32, 2],
  ['enc1.0', 32, 32, 1],
  ['enc2.down', 32, 48, 2],
  ['enc2.0', 48, 48, 1],
  ['bott.down', 48, 64, 2],
  ['bott.0', 64, 64, 1],
  ['dec2.0', 64 + 48, 48, 1],
  ['dec2.1', 48, 48, 1],
  ['dec1.0', 48 + 32, 32, 1],
  ['dec1.1', 32, 32, 1],
  ['dec0.0', 32 + 16, 16, 1],
  ['dec0.1', 16, 16, 1],
  ['head_refine', 16, 16, 1],
];

export const PHASE10_MAP_V2_TENSORS: readonly (readonly [string, readonly number[]])[] = [
  ...BLOCKS.flatMap(([name, cin, cout]) => [
    [`${name}.dw.weight`, [3, 3, cin, 1]],
    [`${name}.dw.bias`, [cin]],
    [`${name}.pw.weight`, [1, 1, cin, cout]],
    [`${name}.pw.bias`, [cout]],
  ] as const),
  ['head.weight', [1, 1, 16, OUT_CH]],
  ['head.bias', [OUT_CH]],
];

export type Phase10MapCompleterModel = {
  readonly manifest: Phase10ModelManifest;
  readonly parameterCount: number;
  readonly workspaceBytes: number;
  /** Optional wall-probability temperature from validation calibration (1.0 if unset). */
  readonly wallTemperature: number;
  /**
   * Runs one deterministic forward pass from NHWC [64,64,3] to NHWC [64,64,7] without allocation.
   * Fails closed on wrong buffer lengths or non-finite inputs/outputs.
   */
  forward(input: Float32Array, output: Float32Array): Result<true, string>;
};

function readTemperature(manifest: Phase10ModelManifest): number {
  const cal = manifest.metadata?.calibration;
  if (typeof cal === 'object' && cal !== null && !Array.isArray(cal)) {
    const t = (cal as Record<string, unknown>).wallTemperature;
    if (typeof t === 'number' && Number.isFinite(t) && t > 0) return t;
  }
  return 1.0;
}

export function createPhase10MapCompleter(
  bundle: Phase10ModelBundle,
  options: Phase10GateOptions = {},
): Result<Phase10MapCompleterModel, string> {
  const { manifest, tensors } = bundle;
  if (manifest.architecture !== PHASE10_MAP_V2_SCHEMA.architecture) {
    return err(`architecture ${manifest.architecture} is not ${PHASE10_MAP_V2_SCHEMA.architecture}`);
  }
  if (manifest.featureVersion !== PHASE10_MAP_V2_SCHEMA.featureVersion) {
    return err(`featureVersion ${manifest.featureVersion} is not ${PHASE10_MAP_V2_SCHEMA.featureVersion}`);
  }
  const gateCheck = checkPhase10Gates(manifest, options);
  if (!gateCheck.ok) return gateCheck;
  const shapeCheck = checkPhase10TensorShapes(bundle, PHASE10_MAP_V2_TENSORS);
  if (!shapeCheck.ok) return shapeCheck;

  const t = (name: string): Float32Array => tensors.get(name)!;
  const sep = ([name, cin, cout, stride]: readonly [string, number, number, number]): Sep => ({
    dwW: t(`${name}.dw.weight`),
    dwB: t(`${name}.dw.bias`),
    pwW: t(`${name}.pw.weight`),
    pwB: t(`${name}.pw.bias`),
    cin,
    cout,
    stride,
  });
  const [
    enc00,
    enc01,
    enc1d,
    enc10,
    enc2d,
    enc20,
    bottd,
    bott0,
    dec20,
    dec21,
    dec10,
    dec11,
    dec00,
    dec01,
    headRefine,
  ] = BLOCKS.map(sep) as [
    Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep, Sep,
  ];
  const headW = t('head.weight');
  const headB = t('head.bias');

  const parameterCount = PHASE10_MAP_V2_TENSORS.reduce((sum, [name]) => sum + t(name).length, 0);

  // Preallocated fixed workspace (identical ping-pong layout to v1).
  const e0 = new Float32Array(PIXELS * 16);
  const e1 = new Float32Array((SIZE / 2) * (SIZE / 2) * 32);
  const e2 = new Float32Array((SIZE / 4) * (SIZE / 4) * 48);
  const p = new Float32Array(PIXELS * 16);
  const q = new Float32Array(PIXELS * 16);
  const cat = new Float32Array(PIXELS * 48);
  const row = new Float32Array(SIZE * 48);
  const workspaceBytes = 4 * (e0.length + e1.length + e2.length + p.length + q.length + cat.length + row.length);

  const run = (b: Sep, input: Float32Array, size: number, output: Float32Array): void =>
    sepConvRelu(input, size, size, b.cin, b.stride, b.dwW, b.dwB, b.pwW, b.pwB, b.cout, output, row);

  const decode = (
    low: Float32Array,
    lowSize: number,
    lowC: number,
    skip: Float32Array,
    skipC: number,
    first: Sep,
    second: Sep,
    output: Float32Array,
  ): void => {
    const size = lowSize * 2;
    const channels = lowC + skipC;
    upsampleNearest2x(low, lowSize, lowSize, lowC, cat, channels, 0);
    concatChannels(skip, size * size, skipC, cat, channels, lowC);
    run(first, cat, size, p);
    run(second, p, size, output);
  };

  return ok({
    manifest,
    parameterCount,
    workspaceBytes,
    wallTemperature: readTemperature(manifest),
    forward(input: Float32Array, output: Float32Array): Result<true, string> {
      if (input.length !== INPUT_LEN || output.length !== OUTPUT_LEN) {
        return err(`map completer v2 expects input ${INPUT_LEN} and output ${OUTPUT_LEN}`);
      }
      for (let k = 0; k < INPUT_LEN; k++) {
        if (!Number.isFinite(input[k]!)) return err(`non-finite input at index ${k}`);
      }
      run(enc00, input, SIZE, p);
      run(enc01, p, SIZE, e0);
      run(enc1d, e0, SIZE, p);
      run(enc10, p, SIZE / 2, e1);
      run(enc2d, e1, SIZE / 2, p);
      run(enc20, p, SIZE / 4, e2);
      run(bottd, e2, SIZE / 4, p);
      run(bott0, p, SIZE / 8, q);
      decode(q, SIZE / 8, 64, e2, 48, dec20, dec21, q);
      decode(q, SIZE / 4, 48, e1, 32, dec10, dec11, q);
      decode(q, SIZE / 2, 32, e0, 16, dec00, dec01, q);
      run(headRefine, q, SIZE, p);
      pointwise(p, PIXELS, 16, headW, headB, OUT_CH, output, 0);

      for (let idx = 0; idx < PIXELS; idx++) {
        const base = idx * OUT_CH;
        output[base] = 1 / (1 + Math.exp(-output[base]!)); // 0: wallProb
        output[base + 1] = Math.tanh(output[base + 1]!); // 1: wallCos2
        output[base + 2] = Math.tanh(output[base + 2]!); // 2: wallSin2
        output[base + 3] = 1 / (1 + Math.exp(-output[base + 3]!)); // 3: cornerProb
        output[base + 4] = 1 / (1 + Math.exp(-output[base + 4]!)); // 4: openingProb
        output[base + 5] = 1 / (1 + Math.exp(-output[base + 5]!)); // 5: isolatedObstacleProb
        output[base + 6] = 1 / (1 + Math.exp(-output[base + 6]!)); // 6: uncertainty
        for (let ch = 0; ch < OUT_CH; ch++) {
          if (!Number.isFinite(output[base + ch]!)) {
            return err(`non-finite output at pixel ${idx}, channel ${ch}`);
          }
        }
      }
      return ok(true);
    },
  });
}

/** Extracts one channel (0..6) from NHWC [64,64,7] output into a [64*64] Float32Array without allocation. */
export function extractMapV2Channel(output: Float32Array, channel: number, dest: Float32Array): void {
  if (output.length !== OUTPUT_LEN || dest.length !== PIXELS || channel < 0 || channel >= OUT_CH) {
    throw new RangeError(`invalid map v2 channel extraction (channel=${channel})`);
  }
  for (let idx = 0; idx < PIXELS; idx++) {
    dest[idx] = output[idx * OUT_CH + channel]!;
  }
}
