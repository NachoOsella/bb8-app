// Deterministic pure-TypeScript inference and actor patch extraction for Phase 12A Spatial Policy v2.
// Mirrors SpatialPolicyNetV2 in tools/ml/phase10/models.py. Zero heap allocations in step().
// Pure module: imports only ../../shared/* and ./ops|./phase10Bundle|./phase10Policy (no Date.now(), no I/O).

import { wrapRad } from '../../shared/angles';
import {
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_CANDIDATE_V2_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_GRAPH_NEIGHBOR_DIM,
  PHASE10_GRAPH_NEIGHBORS,
  PHASE10_GRAPH_SUMMARY_DIM,
  PHASE10_SPATIAL_CELL_M,
  PHASE10_SPATIAL_CHANNELS,
  PHASE10_SPATIAL_GRID_SIZE,
  PHASE10_SPATIAL_PATCH_LEN,
  PHASE10_SPATIAL_POLICY_V2_SCHEMA,
  PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES,
  PHASE10_SPATIAL_V2_VERSION,
  type Phase10SpatialOrientation,
} from '../../shared/phase10';
import { err, ok, type Result } from '../../shared/result';
import { sha256Hex } from '../../shared/sha256';
import { convOutSize, dense, relu, sepConvRelu } from './ops';
import {
  PHASE10_MODEL_FORMAT,
  PHASE10_MODEL_FORMAT_VERSION,
  type Phase10GateOptions,
  type Phase10GateStatus,
  type Phase10TensorSpec,
} from './phase10Bundle';
import { PHASE10_MASKED_LOGIT } from './phase10Policy';

const GRID = PHASE10_SPATIAL_GRID_SIZE; // 32
const SPATIAL_IN_CH = PHASE10_SPATIAL_CHANNELS; // 8
const CONV0_OUT = PHASE10_SPATIAL_POLICY_V2_SCHEMA.spatialConv0Out; // 12
const SEP1_OUT = PHASE10_SPATIAL_POLICY_V2_SCHEMA.spatialSep1Out; // 16
const SEP2_OUT = PHASE10_SPATIAL_POLICY_V2_SCHEMA.spatialSep2Out; // 24
const QUAD_DIM = PHASE10_SPATIAL_POLICY_V2_SCHEMA.spatialQuadrants * SEP2_OUT; // 4 * 24 = 96
const SPATIAL_EMBED = PHASE10_SPATIAL_POLICY_V2_SCHEMA.spatialEmbedDim; // 32

const CAND_SLOTS = PHASE10_CANDIDATE_SLOTS; // 12
const CAND_DIM = PHASE10_CANDIDATE_V2_DIM; // 32
const CAND_EMBED = PHASE10_SPATIAL_POLICY_V2_SCHEMA.candidateEmbedDim; // 32

const GRAPH_SLOTS = PHASE10_GRAPH_NEIGHBORS; // 4
const GRAPH_DIM = PHASE10_GRAPH_NEIGHBOR_DIM; // 8
const GRAPH_EMBED = PHASE10_SPATIAL_POLICY_V2_SCHEMA.graphEmbedDim; // 16
const GRAPH_SUMMARY = PHASE10_GRAPH_SUMMARY_DIM; // 4

const GRU_HIDDEN = PHASE10_SPATIAL_POLICY_V2_SCHEMA.gruHiddenDim; // 64
const SCORE_HIDDEN = PHASE10_SPATIAL_POLICY_V2_SCHEMA.scoreHiddenDim; // 32

// Context fed to GRU: global(16) + spatial(32) + candMean(32) + candMax(32) + graphMean(16) + graphSummary(4) = 132.
const CTX_IN =
  PHASE10_GLOBAL_DIM + SPATIAL_EMBED + CAND_EMBED * 2 + GRAPH_EMBED + GRAPH_SUMMARY;
// Shared per-slot scoring head input: candEmb(32) + nextHidden(64) + spatialEmb(32) = 128.
const SCORE_IN = CAND_EMBED + GRU_HIDDEN + SPATIAL_EMBED;

const S16 = convOutSize(GRID, 2); // 16
const S8 = convOutSize(S16, 2); // 8
const S4 = convOutSize(S8, 2); // 4

export const PHASE10_SPATIAL_POLICY_V2_TENSORS: readonly (readonly [string, readonly number[]])[] = [
  ['spatial_conv0.weight', [3, 3, SPATIAL_IN_CH, CONV0_OUT]],
  ['spatial_conv0.bias', [CONV0_OUT]],
  ['spatial_sep1.dw.weight', [3, 3, CONV0_OUT, 1]],
  ['spatial_sep1.dw.bias', [CONV0_OUT]],
  ['spatial_sep1.pw.weight', [1, 1, CONV0_OUT, SEP1_OUT]],
  ['spatial_sep1.pw.bias', [SEP1_OUT]],
  ['spatial_sep2.dw.weight', [3, 3, SEP1_OUT, 1]],
  ['spatial_sep2.dw.bias', [SEP1_OUT]],
  ['spatial_sep2.pw.weight', [1, 1, SEP1_OUT, SEP2_OUT]],
  ['spatial_sep2.pw.bias', [SEP2_OUT]],
  ['spatial_fc.weight', [QUAD_DIM, SPATIAL_EMBED]],
  ['spatial_fc.bias', [SPATIAL_EMBED]],
  ['cand_fc1.weight', [CAND_DIM, CAND_EMBED]],
  ['cand_fc1.bias', [CAND_EMBED]],
  ['cand_fc2.weight', [CAND_EMBED, CAND_EMBED]],
  ['cand_fc2.bias', [CAND_EMBED]],
  ['graph_fc1.weight', [GRAPH_DIM, GRAPH_EMBED]],
  ['graph_fc1.bias', [GRAPH_EMBED]],
  ['graph_fc2.weight', [GRAPH_EMBED, GRAPH_EMBED]],
  ['graph_fc2.bias', [GRAPH_EMBED]],
  ['ctx_fc.weight', [CTX_IN, GRU_HIDDEN]],
  ['ctx_fc.bias', [GRU_HIDDEN]],
  ['gru.weight_ih', [GRU_HIDDEN, 3 * GRU_HIDDEN]],
  ['gru.bias_ih', [3 * GRU_HIDDEN]],
  ['gru.weight_hh', [GRU_HIDDEN, 3 * GRU_HIDDEN]],
  ['gru.bias_hh', [3 * GRU_HIDDEN]],
  ['score_fc1.weight', [SCORE_IN, SCORE_HIDDEN]],
  ['score_fc1.bias', [SCORE_HIDDEN]],
  ['score_fc2.weight', [SCORE_HIDDEN, 1]],
  ['score_fc2.bias', [1]],
];

export type Phase10SpatialPolicyManifest = {
  readonly format: typeof PHASE10_MODEL_FORMAT;
  readonly formatVersion: typeof PHASE10_MODEL_FORMAT_VERSION;
  readonly modelId: string;
  readonly modelVersion: string;
  readonly architecture: typeof PHASE10_SPATIAL_POLICY_V2_SCHEMA.architecture;
  readonly featureVersion: typeof PHASE10_SPATIAL_V2_VERSION;
  readonly weights: {
    readonly file: string;
    readonly byteOrder: 'little-endian';
    readonly byteLength: number;
    readonly sha256: string;
  };
  readonly tensors: readonly Phase10TensorSpec[];
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type SpatialPolicyInput = Readonly<{
  /** NHWC Float32Array [32, 32, 8] = 8192 floats. */
  spatialPatch: Float32Array;
  /** Normalized global state features, length 16. */
  globalFeatures: Float32Array;
  /** Flattened per-candidate v2 features [12 * 32] = 384 floats. */
  candidateFeatures: Float32Array;
  /** Candidate validity mask, length 12 (0 or 1; at least one 1 required). */
  candidateMask: Uint8Array;
  /** Flattened zone-graph neighbor features [4 * 8] = 32 floats. */
  graphNeighbors: Float32Array;
  /** Zone-graph neighbor validity mask, length 4 (0 or 1; all-zero allowed). */
  graphMask: Uint8Array;
  /** Summary of distant pending graph work, length 4. */
  graphSummary: Float32Array;
}>;

export type SpatialPolicyState = {
  /** Recurrent GRU hidden state (length 64). Mutated only after a valid step commits. */
  readonly hidden: Float32Array;
  /** Number of committed decision steps in the current mission. */
  stepCount: number;
};

export type SpatialPolicyStepResult = Readonly<{
  /** Selected legal candidate slot index in [0, 11]. */
  action: number;
  /** Masked candidate logits of length 12. */
  logits: Float32Array;
}>;

export type Phase10SpatialPolicyModel = {
  readonly manifest: Phase10SpatialPolicyManifest;
  readonly parameterCount: number;
  readonly weightBytes: number;
  readonly workspaceBytes: number;
  readonly hiddenSize: number;
  /** Internal single-step runner used by `stepPhase10SpatialPolicy`. Zero heap allocations. */
  step(
    input: SpatialPolicyInput,
    state: SpatialPolicyState,
    logitsOut?: Float32Array,
  ): Result<SpatialPolicyStepResult, string>;
};

export function createSpatialPolicyState(): SpatialPolicyState {
  return {
    hidden: new Float32Array(GRU_HIDDEN),
    stepCount: 0,
  };
}

export function resetSpatialPolicyState(state: SpatialPolicyState): void {
  state.hidden.fill(0);
  state.stepCount = 0;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const isGateStatus = (value: unknown): value is Phase10GateStatus =>
  value === 'passed' || value === 'failed' || value === 'pending';

/** Standard 3x3 convolution with zero padding 1, configurable stride, bias, and in-place ReLU. */
function conv3x3StrideRelu(
  input: Float32Array,
  h: number,
  w: number,
  cin: number,
  stride: number,
  weight: Float32Array,
  bias: Float32Array,
  cout: number,
  output: Float32Array,
): void {
  const outH = convOutSize(h, stride);
  const outW = convOutSize(w, stride);
  for (let oy = 0; oy < outH; oy++) {
    for (let ox = 0; ox < outW; ox++) {
      const o = (oy * outW + ox) * cout;
      for (let co = 0; co < cout; co++) output[o + co] = bias[co]!;
      for (let ky = 0; ky < 3; ky++) {
        const iy = oy * stride + ky - 1;
        if (iy < 0 || iy >= h) continue;
        for (let kx = 0; kx < 3; kx++) {
          const ix = ox * stride + kx - 1;
          if (ix < 0 || ix >= w) continue;
          const inBase = (iy * w + ix) * cin;
          for (let ci = 0; ci < cin; ci++) {
            const v = input[inBase + ci]!;
            const wBase = ((ky * 3 + kx) * cin + ci) * cout;
            for (let co = 0; co < cout; co++) {
              output[o + co] = output[o + co]! + v * weight[wBase + co]!;
            }
          }
        }
      }
      for (let co = 0; co < cout; co++) {
        if (output[o + co]! < 0) output[o + co] = 0;
      }
    }
  }
}

/** 2x2 quadrant average pooling over NHWC [4, 4, 24] -> [96] in (qy, qx, c) order. */
function quadrantAvgPool4x4(input: Float32Array, channels: number, output: Float32Array): void {
  for (let qy = 0; qy < 2; qy++) {
    for (let qx = 0; qx < 2; qx++) {
      const outBase = (qy * 2 + qx) * channels;
      const y0 = qy * 2;
      const x0 = qx * 2;
      const i00 = (y0 * 4 + x0) * channels;
      const i01 = (y0 * 4 + x0 + 1) * channels;
      const i10 = ((y0 + 1) * 4 + x0) * channels;
      const i11 = ((y0 + 1) * 4 + x0 + 1) * channels;
      for (let c = 0; c < channels; c++) {
        output[outBase + c] = 0.25 * (input[i00 + c]! + input[i01 + c]! + input[i10 + c]! + input[i11 + c]!);
      }
    }
  }
}

function checkSpatialGates(
  manifest: Phase10SpatialPolicyManifest,
  options: Phase10GateOptions,
): Result<true, string> {
  const meta = manifest.metadata;
  if (!options.allowUntrained && meta?.untrained === true) {
    return err(`${manifest.modelId} is marked untrained`);
  }
  const gatesRaw = meta?.gates;
  if (gatesRaw !== undefined && !isObject(gatesRaw)) {
    return err(`${manifest.modelId} metadata.gates is not an object`);
  }
  const simGate = isObject(gatesRaw) ? gatesRaw.sim : undefined;
  const realGate = isObject(gatesRaw) ? gatesRaw.real : undefined;
  if (simGate !== undefined && !isGateStatus(simGate)) {
    return err(`${manifest.modelId} has invalid gates.sim=${String(simGate)}`);
  }
  if (realGate !== undefined && !isGateStatus(realGate)) {
    return err(`${manifest.modelId} has invalid gates.real=${String(realGate)}`);
  }
  if (options.requireSimGate && simGate !== 'passed') {
    return err(`${manifest.modelId} simulator gate not passed (${String(simGate ?? 'missing')})`);
  }
  if (options.requireRealGate && realGate !== 'passed') {
    return err(`${manifest.modelId} real-robot gate not passed (${String(realGate ?? 'missing')})`);
  }
  return ok(true);
}

function parseSpatialPolicyManifest(
  value: unknown,
): Result<Phase10SpatialPolicyManifest, string> {
  if (!isObject(value)) return err('manifest is not an object');
  if (value.format !== PHASE10_MODEL_FORMAT) {
    return err(`unsupported format ${String(value.format)}`);
  }
  if (value.formatVersion !== PHASE10_MODEL_FORMAT_VERSION) {
    return err(`unsupported formatVersion ${String(value.formatVersion)}`);
  }
  if (!isNonEmptyString(value.modelId)) return err('modelId missing');
  if (!isNonEmptyString(value.modelVersion)) return err('modelVersion missing');
  if (value.architecture !== PHASE10_SPATIAL_POLICY_V2_SCHEMA.architecture) {
    return err(
      `architecture ${String(value.architecture)} is not ${PHASE10_SPATIAL_POLICY_V2_SCHEMA.architecture}`,
    );
  }
  if (value.featureVersion !== PHASE10_SPATIAL_V2_VERSION) {
    return err(
      `featureVersion ${String(value.featureVersion)} is not ${PHASE10_SPATIAL_V2_VERSION}`,
    );
  }
  const w = value.weights;
  if (!isObject(w)) return err('weights missing');
  if (!isNonEmptyString(w.file)) return err('weights.file missing');
  if (w.byteOrder !== 'little-endian') {
    return err(`unsupported byteOrder ${String(w.byteOrder)}`);
  }
  if (!isNonNegativeInt(w.byteLength) || w.byteLength === 0) {
    return err('weights.byteLength invalid');
  }
  if (w.byteLength > PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES) {
    return err(
      `weights.byteLength ${w.byteLength} exceeds budget ${PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES}`,
    );
  }
  if (typeof w.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(w.sha256)) {
    return err('weights.sha256 invalid');
  }
  if (value.metadata !== undefined && !isObject(value.metadata)) {
    return err('metadata is not an object');
  }
  const actionSetVersion = isObject(value.metadata) ? value.metadata.actionSetVersion : undefined;
  if (actionSetVersion !== PHASE10_SPATIAL_POLICY_V2_SCHEMA.actionSetVersion) {
    return err(
      `actionSetVersion ${String(actionSetVersion)} is not ${PHASE10_SPATIAL_POLICY_V2_SCHEMA.actionSetVersion}`,
    );
  }
  if (!Array.isArray(value.tensors) || value.tensors.length === 0) return err('tensors missing');

  const tensors: Phase10TensorSpec[] = [];
  const names = new Set<string>();
  const ranges: { name: string; start: number; end: number }[] = [];

  for (const [index, raw] of (value.tensors as unknown[]).entries()) {
    if (!isObject(raw)) return err(`tensor ${index} is not an object`);
    if (!isNonEmptyString(raw.name) || names.has(raw.name)) {
      return err(`tensor ${index} has a missing or duplicate name`);
    }
    if (raw.dtype !== 'float32') {
      return err(`tensor ${raw.name} has unsupported dtype ${String(raw.dtype)}`);
    }
    if (
      !Array.isArray(raw.shape) ||
      raw.shape.length === 0 ||
      !raw.shape.every((d) => isNonNegativeInt(d) && d > 0)
    ) {
      return err(`tensor ${raw.name} has an invalid shape`);
    }
    const shape = raw.shape as number[];
    const count = shape.reduce((a, b) => a * b, 1);
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(4 * count)) {
      return err(`tensor ${raw.name} size overflow`);
    }
    if (!isNonNegativeInt(raw.offsetBytes) || !isNonNegativeInt(raw.byteLength)) {
      return err(`tensor ${raw.name} has invalid offsets`);
    }
    if (raw.offsetBytes % 4 !== 0) {
      return err(`tensor ${raw.name} offset ${raw.offsetBytes} is not 4-byte aligned`);
    }
    if (raw.byteLength !== 4 * count) {
      return err(`tensor ${raw.name} byteLength ${raw.byteLength} != 4*${count}`);
    }
    const end = raw.offsetBytes + raw.byteLength;
    if (end > w.byteLength) {
      return err(`tensor ${raw.name} extends past weights.byteLength (${end} > ${w.byteLength})`);
    }
    names.add(raw.name);
    ranges.push({ name: raw.name, start: raw.offsetBytes, end });
    tensors.push({
      name: raw.name,
      shape: [...shape],
      dtype: 'float32',
      offsetBytes: raw.offsetBytes,
      byteLength: raw.byteLength,
    });
  }

  // Explicitly detect any overlapping tensor ranges or uncovered gaps across weights.bin.
  ranges.sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const r of ranges) {
    if (r.start < cursor) {
      return err(`tensor ${r.name} overlaps previous tensor range (${r.start} < ${cursor})`);
    }
    if (r.start > cursor) {
      return err(`gap before tensor ${r.name} (${cursor}..${r.start})`);
    }
    cursor = r.end;
  }
  if (cursor !== w.byteLength) {
    return err(`tensors cover ${cursor} of ${w.byteLength} bytes`);
  }

  return ok({
    format: PHASE10_MODEL_FORMAT,
    formatVersion: PHASE10_MODEL_FORMAT_VERSION,
    modelId: value.modelId,
    modelVersion: value.modelVersion,
    architecture: PHASE10_SPATIAL_POLICY_V2_SCHEMA.architecture,
    featureVersion: PHASE10_SPATIAL_V2_VERSION,
    weights: {
      file: w.file,
      byteOrder: 'little-endian',
      byteLength: w.byteLength,
      sha256: w.sha256,
    },
    tensors,
    ...(value.metadata === undefined ? {} : { metadata: value.metadata }),
  });
}

/**
 * Decodes, validates, gate-checks, and constructs a Phase 12A Spatial Policy v2 model.
 * Fail-closed: rejects wrong schema/version, overlapping/out-of-bounds offsets, SHA-256 mismatch,
 * weight budget > 500 KB, non-finite weights, and unsatisfied gates.
 */
export function loadPhase10SpatialPolicy(
  manifest: unknown,
  bytes: Uint8Array,
  options: Phase10GateOptions = {},
): Result<Phase10SpatialPolicyModel, string> {
  if (bytes.length > PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES) {
    return err(
      `weights buffer ${bytes.length} bytes exceeds budget ${PHASE10_SPATIAL_V2_MAX_WEIGHT_BYTES}`,
    );
  }
  const parsed = parseSpatialPolicyManifest(manifest);
  if (!parsed.ok) return parsed;
  const m = parsed.value;

  const gateCheck = checkSpatialGates(m, options);
  if (!gateCheck.ok) return gateCheck;

  if (bytes.length !== m.weights.byteLength) {
    return err(`weights.bin has ${bytes.length} bytes, manifest says ${m.weights.byteLength}`);
  }
  const digest = sha256Hex(bytes);
  if (digest !== m.weights.sha256) {
    return err(`weights sha256 mismatch: ${digest} != ${m.weights.sha256}`);
  }

  if (m.tensors.length !== PHASE10_SPATIAL_POLICY_V2_TENSORS.length) {
    return err(
      `expected ${PHASE10_SPATIAL_POLICY_V2_TENSORS.length} tensors, manifest has ${m.tensors.length}`,
    );
  }
  const specMap = new Map(m.tensors.map((s) => [s.name, s]));
  for (const [name, expectedShape] of PHASE10_SPATIAL_POLICY_V2_TENSORS) {
    const spec = specMap.get(name);
    if (!spec) return err(`missing tensor ${name}`);
    if (
      spec.shape.length !== expectedShape.length ||
      spec.shape.some((d, i) => d !== expectedShape[i])
    ) {
      return err(
        `tensor ${name} has shape [${spec.shape.join(',')}], expected [${expectedShape.join(',')}]`,
      );
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tensors = new Map<string, Float32Array>();
  let parameterCount = 0;
  for (const spec of m.tensors) {
    const count = spec.byteLength / 4;
    const arr = new Float32Array(count);
    for (let k = 0; k < count; k++) {
      const v = view.getFloat32(spec.offsetBytes + 4 * k, true);
      if (!Number.isFinite(v)) return err(`non-finite weight in ${spec.name}[${k}]`);
      arr[k] = v;
    }
    parameterCount += count;
    tensors.set(spec.name, arr);
  }

  const t = (name: string): Float32Array => tensors.get(name)!;
  const conv0W = t('spatial_conv0.weight');
  const conv0B = t('spatial_conv0.bias');
  const sep1DwW = t('spatial_sep1.dw.weight');
  const sep1DwB = t('spatial_sep1.dw.bias');
  const sep1PwW = t('spatial_sep1.pw.weight');
  const sep1PwB = t('spatial_sep1.pw.bias');
  const sep2DwW = t('spatial_sep2.dw.weight');
  const sep2DwB = t('spatial_sep2.dw.bias');
  const sep2PwW = t('spatial_sep2.pw.weight');
  const sep2PwB = t('spatial_sep2.pw.bias');
  const spatialFcW = t('spatial_fc.weight');
  const spatialFcB = t('spatial_fc.bias');
  const cand1W = t('cand_fc1.weight');
  const cand1B = t('cand_fc1.bias');
  const cand2W = t('cand_fc2.weight');
  const cand2B = t('cand_fc2.bias');
  const graph1W = t('graph_fc1.weight');
  const graph1B = t('graph_fc1.bias');
  const graph2W = t('graph_fc2.weight');
  const graph2B = t('graph_fc2.bias');
  const ctxW = t('ctx_fc.weight');
  const ctxB = t('ctx_fc.bias');
  const gruWih = t('gru.weight_ih');
  const gruBih = t('gru.bias_ih');
  const gruWhh = t('gru.weight_hh');
  const gruBhh = t('gru.bias_hh');
  const score1W = t('score_fc1.weight');
  const score1B = t('score_fc1.bias');
  const score2W = t('score_fc2.weight');
  const score2B = t('score_fc2.bias');

  // Preallocated fixed workspace (allocated once at model load, zero allocations per step).
  const conv0Out = new Float32Array(S16 * S16 * CONV0_OUT);
  const sep1Out = new Float32Array(S8 * S8 * SEP1_OUT);
  const sep2Out = new Float32Array(S4 * S4 * SEP2_OUT);
  const rowScratch = new Float32Array(Math.max(S8 * CONV0_OUT, S4 * SEP1_OUT));
  const quadOut = new Float32Array(QUAD_DIM);
  const spatialEmb = new Float32Array(SPATIAL_EMBED);

  const candIn = new Float32Array(CAND_DIM);
  const candHid = new Float32Array(CAND_EMBED);
  const candOut = new Float32Array(CAND_EMBED);
  const candEmb = new Float32Array(CAND_SLOTS * CAND_EMBED);

  const graphIn = new Float32Array(GRAPH_DIM);
  const graphHid = new Float32Array(GRAPH_EMBED);
  const graphOut = new Float32Array(GRAPH_EMBED);
  const graphEmb = new Float32Array(GRAPH_SLOTS * GRAPH_EMBED);

  const ctxIn = new Float32Array(CTX_IN);
  const gruIn = new Float32Array(GRU_HIDDEN);
  const gruGi = new Float32Array(3 * GRU_HIDDEN);
  const gruGh = new Float32Array(3 * GRU_HIDDEN);
  const nextHidden = new Float32Array(GRU_HIDDEN);

  const scoreIn = new Float32Array(SCORE_IN);
  const scoreHid = new Float32Array(SCORE_HIDDEN);
  const scoreOut = new Float32Array(1);
  const stagedLogits = new Float32Array(CAND_SLOTS);
  const defaultLogitsOut = new Float32Array(CAND_SLOTS);

  const workspaceBytes =
    4 *
    (conv0Out.length +
      sep1Out.length +
      sep2Out.length +
      rowScratch.length +
      quadOut.length +
      spatialEmb.length +
      candIn.length +
      candHid.length +
      candOut.length +
      candEmb.length +
      graphIn.length +
      graphHid.length +
      graphOut.length +
      graphEmb.length +
      ctxIn.length +
      gruIn.length +
      gruGi.length +
      gruGh.length +
      nextHidden.length +
      scoreIn.length +
      scoreHid.length +
      scoreOut.length +
      stagedLogits.length +
      defaultLogitsOut.length);

  function step(
    input: SpatialPolicyInput,
    state: SpatialPolicyState,
    logitsOut?: Float32Array,
  ): Result<SpatialPolicyStepResult, string> {
    // Strict fail-closed validation BEFORE mutating state or caller logits buffer.
    if (state.hidden.length !== GRU_HIDDEN) {
      return err(`state.hidden expects length ${GRU_HIDDEN}, got ${state.hidden.length}`);
    }
    for (let j = 0; j < GRU_HIDDEN; j++) {
      if (!Number.isFinite(state.hidden[j]!)) {
        return err(`non-finite state.hidden at index ${j}`);
      }
    }
    if (input.spatialPatch.length !== PHASE10_SPATIAL_PATCH_LEN) {
      return err(
        `spatialPatch expects length ${PHASE10_SPATIAL_PATCH_LEN}, got ${input.spatialPatch.length}`,
      );
    }
    if (input.globalFeatures.length !== PHASE10_GLOBAL_DIM) {
      return err(
        `globalFeatures expects length ${PHASE10_GLOBAL_DIM}, got ${input.globalFeatures.length}`,
      );
    }
    if (input.candidateFeatures.length !== CAND_SLOTS * CAND_DIM) {
      return err(
        `candidateFeatures expects length ${CAND_SLOTS * CAND_DIM}, got ${input.candidateFeatures.length}`,
      );
    }
    if (input.candidateMask.length !== CAND_SLOTS) {
      return err(`candidateMask expects length ${CAND_SLOTS}, got ${input.candidateMask.length}`);
    }
    if (input.graphNeighbors.length !== GRAPH_SLOTS * GRAPH_DIM) {
      return err(
        `graphNeighbors expects length ${GRAPH_SLOTS * GRAPH_DIM}, got ${input.graphNeighbors.length}`,
      );
    }
    if (input.graphMask.length !== GRAPH_SLOTS) {
      return err(`graphMask expects length ${GRAPH_SLOTS}, got ${input.graphMask.length}`);
    }
    if (input.graphSummary.length !== GRAPH_SUMMARY) {
      return err(`graphSummary expects length ${GRAPH_SUMMARY}, got ${input.graphSummary.length}`);
    }
    if (logitsOut !== undefined && logitsOut.length !== CAND_SLOTS) {
      return err(`logitsOut expects length ${CAND_SLOTS}, got ${logitsOut.length}`);
    }

    for (let k = 0; k < PHASE10_SPATIAL_PATCH_LEN; k++) {
      if (!Number.isFinite(input.spatialPatch[k]!)) {
        return err(`non-finite spatialPatch at index ${k}`);
      }
    }
    for (let k = 0; k < PHASE10_GLOBAL_DIM; k++) {
      if (!Number.isFinite(input.globalFeatures[k]!)) {
        return err(`non-finite globalFeatures at index ${k}`);
      }
    }
    for (let k = 0; k < CAND_SLOTS * CAND_DIM; k++) {
      if (!Number.isFinite(input.candidateFeatures[k]!)) {
        return err(`non-finite candidateFeatures at index ${k}`);
      }
    }
    let validCandidates = 0;
    for (let i = 0; i < CAND_SLOTS; i++) {
      const mv = input.candidateMask[i]!;
      if (mv !== 0 && mv !== 1) return err(`candidateMask[${i}] must be 0 or 1, got ${mv}`);
      if (mv === 1) validCandidates++;
    }
    if (validCandidates === 0) return err('no valid candidate in candidateMask');

    for (let k = 0; k < GRAPH_SLOTS * GRAPH_DIM; k++) {
      if (!Number.isFinite(input.graphNeighbors[k]!)) {
        return err(`non-finite graphNeighbors at index ${k}`);
      }
    }
    let validGraphs = 0;
    for (let i = 0; i < GRAPH_SLOTS; i++) {
      const gm = input.graphMask[i]!;
      if (gm !== 0 && gm !== 1) return err(`graphMask[${i}] must be 0 or 1, got ${gm}`);
      if (gm === 1) validGraphs++;
    }
    for (let k = 0; k < GRAPH_SUMMARY; k++) {
      if (!Number.isFinite(input.graphSummary[k]!)) {
        return err(`non-finite graphSummary at index ${k}`);
      }
    }

    // 1. Spatial encoder: 32x32x8 -> 16x16x12 -> 8x8x16 -> 4x4x24 -> 2x2 quadrant pool (96) -> 32.
    conv3x3StrideRelu(
      input.spatialPatch,
      GRID,
      GRID,
      SPATIAL_IN_CH,
      2,
      conv0W,
      conv0B,
      CONV0_OUT,
      conv0Out,
    );
    sepConvRelu(
      conv0Out,
      S16,
      S16,
      CONV0_OUT,
      2,
      sep1DwW,
      sep1DwB,
      sep1PwW,
      sep1PwB,
      SEP1_OUT,
      sep1Out,
      rowScratch,
    );
    sepConvRelu(
      sep1Out,
      S8,
      S8,
      SEP1_OUT,
      2,
      sep2DwW,
      sep2DwB,
      sep2PwW,
      sep2PwB,
      SEP2_OUT,
      sep2Out,
      rowScratch,
    );
    quadrantAvgPool4x4(sep2Out, SEP2_OUT, quadOut);
    dense(quadOut, QUAD_DIM, spatialFcW, spatialFcB, SPATIAL_EMBED, spatialEmb);
    relu(spatialEmb, SPATIAL_EMBED);

    // 2. Shared candidate MLP (per-slot over 12 slots) + masked mean/max set aggregation.
    for (let i = 0; i < CAND_SLOTS; i++) {
      const embOffset = i * CAND_EMBED;
      if (input.candidateMask[i] === 0) {
        for (let c = 0; c < CAND_EMBED; c++) candEmb[embOffset + c] = 0;
        continue;
      }
      const featOffset = i * CAND_DIM;
      for (let d = 0; d < CAND_DIM; d++) candIn[d] = input.candidateFeatures[featOffset + d]!;
      dense(candIn, CAND_DIM, cand1W, cand1B, CAND_EMBED, candHid);
      relu(candHid, CAND_EMBED);
      dense(candHid, CAND_EMBED, cand2W, cand2B, CAND_EMBED, candOut);
      relu(candOut, CAND_EMBED);
      for (let c = 0; c < CAND_EMBED; c++) candEmb[embOffset + c] = candOut[c]!;
    }

    // 3. Shared graph-neighbor MLP (per-slot over 4 masked neighbors) + masked mean.
    for (let i = 0; i < GRAPH_SLOTS; i++) {
      const embOffset = i * GRAPH_EMBED;
      if (input.graphMask[i] === 0) {
        for (let c = 0; c < GRAPH_EMBED; c++) graphEmb[embOffset + c] = 0;
        continue;
      }
      const featOffset = i * GRAPH_DIM;
      for (let d = 0; d < GRAPH_DIM; d++) graphIn[d] = input.graphNeighbors[featOffset + d]!;
      dense(graphIn, GRAPH_DIM, graph1W, graph1B, GRAPH_EMBED, graphHid);
      relu(graphHid, GRAPH_EMBED);
      dense(graphHid, GRAPH_EMBED, graph2W, graph2B, GRAPH_EMBED, graphOut);
      relu(graphOut, GRAPH_EMBED);
      for (let c = 0; c < GRAPH_EMBED; c++) graphEmb[embOffset + c] = graphOut[c]!;
    }

    // 4. Assemble context vector [132]:
    //    [global(16), spatialEmb(32), candMean(32), candMax(32), graphMean(16), graphSummary(4)].
    let ctxCursor = 0;
    for (let g = 0; g < PHASE10_GLOBAL_DIM; g++) ctxIn[ctxCursor++] = input.globalFeatures[g]!;
    for (let s = 0; s < SPATIAL_EMBED; s++) ctxIn[ctxCursor++] = spatialEmb[s]!;

    const candMeanOffset = ctxCursor;
    const candMaxOffset = ctxCursor + CAND_EMBED;
    const invValidCands = 1 / validCandidates;
    for (let c = 0; c < CAND_EMBED; c++) {
      // Float64 accumulation across valid slots keeps masked mean invariant to slot permutation.
      let sum = 0;
      let maxVal = -Infinity;
      for (let i = 0; i < CAND_SLOTS; i++) {
        if (input.candidateMask[i] === 0) continue;
        const v = candEmb[i * CAND_EMBED + c]!;
        sum += v;
        if (v > maxVal) maxVal = v;
      }
      ctxIn[candMeanOffset + c] = sum * invValidCands;
      ctxIn[candMaxOffset + c] = maxVal;
    }
    ctxCursor += CAND_EMBED * 2;

    const graphMeanOffset = ctxCursor;
    if (validGraphs === 0) {
      for (let c = 0; c < GRAPH_EMBED; c++) ctxIn[graphMeanOffset + c] = 0;
    } else {
      const invValidGraphs = 1 / validGraphs;
      for (let c = 0; c < GRAPH_EMBED; c++) {
        let sum = 0;
        for (let i = 0; i < GRAPH_SLOTS; i++) {
          if (input.graphMask[i] === 0) continue;
          sum += graphEmb[i * GRAPH_EMBED + c]!;
        }
        ctxIn[graphMeanOffset + c] = sum * invValidGraphs;
      }
    }
    ctxCursor += GRAPH_EMBED;

    for (let k = 0; k < GRAPH_SUMMARY; k++) ctxIn[ctxCursor++] = input.graphSummary[k]!;

    // 5. Project context and step GRUCell (exact PyTorch r, z, n gate order and equations).
    dense(ctxIn, CTX_IN, ctxW, ctxB, GRU_HIDDEN, gruIn);
    relu(gruIn, GRU_HIDDEN);
    dense(gruIn, GRU_HIDDEN, gruWih, gruBih, 3 * GRU_HIDDEN, gruGi);
    dense(state.hidden, GRU_HIDDEN, gruWhh, gruBhh, 3 * GRU_HIDDEN, gruGh);
    for (let j = 0; j < GRU_HIDDEN; j++) {
      const r = 1 / (1 + Math.exp(-(gruGi[j]! + gruGh[j]!)));
      const z = 1 / (1 + Math.exp(-(gruGi[GRU_HIDDEN + j]! + gruGh[GRU_HIDDEN + j]!)));
      const n = Math.tanh(gruGi[2 * GRU_HIDDEN + j]! + r * gruGh[2 * GRU_HIDDEN + j]!);
      const hNext = (1 - z) * n + z * state.hidden[j]!;
      if (!Number.isFinite(hNext)) return err(`non-finite GRU hidden state at index ${j}`);
      nextHidden[j] = hNext;
    }

    // 6. Shared per-candidate scoring head: [candEmb[i](32), nextHidden(64), spatialEmb(32)] -> 1 logit.
    for (let j = 0; j < GRU_HIDDEN; j++) scoreIn[CAND_EMBED + j] = nextHidden[j]!;
    for (let s = 0; s < SPATIAL_EMBED; s++) scoreIn[CAND_EMBED + GRU_HIDDEN + s] = spatialEmb[s]!;

    let bestAction = -1;
    let bestLogit = -Infinity;
    for (let i = 0; i < CAND_SLOTS; i++) {
      if (input.candidateMask[i] === 0) {
        stagedLogits[i] = PHASE10_MASKED_LOGIT;
        continue;
      }
      const embOffset = i * CAND_EMBED;
      for (let c = 0; c < CAND_EMBED; c++) scoreIn[c] = candEmb[embOffset + c]!;
      dense(scoreIn, SCORE_IN, score1W, score1B, SCORE_HIDDEN, scoreHid);
      relu(scoreHid, SCORE_HIDDEN);
      dense(scoreHid, SCORE_HIDDEN, score2W, score2B, 1, scoreOut);
      const logit = scoreOut[0]!;
      if (!Number.isFinite(logit)) return err(`non-finite policy logit for candidate ${i}`);
      stagedLogits[i] = logit;
      if (logit > bestLogit) {
        bestLogit = logit;
        bestAction = i;
      }
    }
    if (bestAction < 0 || input.candidateMask[bestAction] !== 1) {
      return err('failed to select valid candidate');
    }

    // Commit recurrent hidden state and output logits ONLY after full finite validation.
    for (let j = 0; j < GRU_HIDDEN; j++) state.hidden[j] = nextHidden[j]!;
    state.stepCount += 1;
    const outBuf = logitsOut ?? defaultLogitsOut;
    for (let i = 0; i < CAND_SLOTS; i++) outBuf[i] = stagedLogits[i]!;
    return ok({ action: bestAction, logits: outBuf });
  }

  return ok({
    manifest: m,
    parameterCount,
    weightBytes: m.weights.byteLength,
    workspaceBytes,
    hiddenSize: GRU_HIDDEN,
    step,
  });
}

/**
 * Runs one deterministic recurrent decision step on a Spatial Policy v2 model.
 * Never mutates `state` on invalid inputs, non-finite activations, or empty candidate masks.
 */
export function stepPhase10SpatialPolicy(
  model: Phase10SpatialPolicyModel,
  input: SpatialPolicyInput,
  state: SpatialPolicyState,
  logitsOut?: Float32Array,
): Result<SpatialPolicyStepResult, string> {
  return model.step(input, state, logitsOut);
}

// ---------------------------------------------------------------------------------------------
// Single-source-of-truth pure-TS spatial patch extractor (Section 9.3 & 9.5).

const QUANT_TIE_EPS = 1e-9;
const ANGLE_SNAP_EPS = 1e-12;
const DEFAULT_SOURCE_CELL_M = 0.05;
const DEFAULT_VISIT_HALF_LIFE_MS = 60_000;
const DEFAULT_REFERENCE_HALF_LIFE_MS = 120_000;

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? 1 : value;
}

/**
 * Deterministic world-to-cell quantization matching Python `math.floor((coord_m / cell_m) + 1e-9)`.
 * Resolves exact grid boundaries (including negative coordinates like -0.30 / 0.10) consistently
 * toward +infinity across TypeScript and Python, and canonicalizes -0 to +0.
 */
export function quantizeWorldToCell(coordM: number, cellM: number): number {
  const idx = Math.floor(coordM / cellM + QUANT_TIE_EPS);
  return idx === 0 ? 0 : idx;
}

/**
 * Canonicalizes heading angle into (-pi, pi] and snaps values within 1e-12 of ±pi to +pi
 * (and near 0 to +0) so +pi and -pi produce bit-identical spatial patch rotations.
 */
export function canonicalizePatchTheta(thetaRad: number): number {
  const wrapped = wrapRad(thetaRad);
  if (Math.abs(Math.abs(wrapped) - Math.PI) <= ANGLE_SNAP_EPS) return Math.PI;
  if (Math.abs(wrapped) <= ANGLE_SNAP_EPS) return 0;
  return wrapped;
}

function exactCosSin(thetaRad: number): readonly [number, number] {
  const t = canonicalizePatchTheta(thetaRad);
  if (t === 0) return [1, 0];
  if (t === Math.PI) return [-1, 0];
  if (Math.abs(t - Math.PI / 2) <= ANGLE_SNAP_EPS) return [0, 1];
  if (Math.abs(t + Math.PI / 2) <= ANGLE_SNAP_EPS) return [0, -1];
  return [Math.cos(t), Math.sin(t)];
}

export type SpatialPatchPose = Readonly<{
  x: number;
  y: number;
  theta: number;
}>;

export type SpatialOccupancySample = Readonly<{
  /** Observed occupancy strength in [0, 1]. */
  occupied: number;
  /** Observed free-space evidence in [0, 1]. */
  free: number;
  /** True when the fine cell is observed in the live map; false when unknown or out-of-bounds. */
  observed: boolean;
}>;

export type SpatialPointEvidence = Readonly<{
  x: number;
  y: number;
  /** Normalized evidence strength in [0, 1]. */
  strength: number;
}>;

export type SpatialTimedPointEvidence = Readonly<{
  x: number;
  y: number;
  /** Injected simulator or runtime timestamp in ms (never Date.now()). */
  timestampMs: number;
  /** Optional confidence weight in [0, 1] (default 1). */
  weight?: number;
}>;

export type SpatialPatchSource = Readonly<{
  pose: SpatialPatchPose;
  /** Injected current simulator or runtime clock in ms (pure, never Date.now()). */
  nowMs: number;
  /** Patch frame orientation: 'world' (default) or 'robot' (aligned to pose.theta). */
  orientation?: Phase10SpatialOrientation;
  /** Patch cell resolution in meters (defaults to PHASE10_SPATIAL_CELL_M = 0.10). */
  cellM?: number;
  /** Fine source-grid resolution in meters (defaults to 0.05 for conservative 2x2 aggregation). */
  sourceCellM?: number;
  /** Occupancy query over fine world grid coordinates (gx, gy). */
  sampleOccupancy: (gx: number, gy: number) => SpatialOccupancySample;
  /** Channel 3: recent robot visit history (decayed with visitHalfLifeMs). */
  visits?: readonly SpatialTimedPointEvidence[];
  visitHalfLifeMs?: number;
  /** Channel 4: validated/trusted trail marks (never simulator ground-truth path). */
  trustedTrail?: readonly SpatialPointEvidence[];
  /** Channel 5: opening/passage support hypotheses or visible predictions. */
  openings?: readonly SpatialPointEvidence[];
  /** Channel 6: repeat contacts or failures accumulated up to the decision. */
  contactsOrFailures?: readonly SpatialPointEvidence[];
  /** Channel 7: reliable localization references (decayed with referenceHalfLifeMs). */
  references?: readonly SpatialTimedPointEvidence[];
  referenceHalfLifeMs?: number;
}>;

/**
 * Extracts the 32x32x8 NHWC local spatial patch centered on `source.pose`.
 * - Channel 0 (observedOccupied): conservative MAX over fine sub-cells so thin walls are never erased.
 * - Channel 1 (observedFree): mean free-space evidence over fine sub-cells (distinguishes mixed cells).
 * - Channel 2 (unknownOrOutOfCrop): fraction of unobserved/out-of-bounds fine sub-cells in [0, 1].
 * - Channels 3..7: visit recency, trusted trail, opening support, repeat contacts/failures, reliable references.
 * Uses deterministic tie-breaking on negative coordinates and exact ±pi angle canonicalization.
 */
export function extractSpatialPatchV2(
  source: SpatialPatchSource,
  out?: Float32Array,
): Result<Float32Array, string> {
  const { pose, nowMs } = source;
  if (
    !Number.isFinite(pose.x) ||
    !Number.isFinite(pose.y) ||
    !Number.isFinite(pose.theta) ||
    !Number.isFinite(nowMs)
  ) {
    return err('pose and nowMs must be finite');
  }
  const cellM = source.cellM ?? PHASE10_SPATIAL_CELL_M;
  const sourceCellM = source.sourceCellM ?? DEFAULT_SOURCE_CELL_M;
  if (!Number.isFinite(cellM) || cellM <= 0 || !Number.isFinite(sourceCellM) || sourceCellM <= 0) {
    return err('cellM and sourceCellM must be finite and positive');
  }
  const visitHalfLifeMs = source.visitHalfLifeMs ?? DEFAULT_VISIT_HALF_LIFE_MS;
  const refHalfLifeMs = source.referenceHalfLifeMs ?? DEFAULT_REFERENCE_HALF_LIFE_MS;
  if (
    !Number.isFinite(visitHalfLifeMs) ||
    visitHalfLifeMs <= 0 ||
    !Number.isFinite(refHalfLifeMs) ||
    refHalfLifeMs <= 0
  ) {
    return err('half-life parameters must be finite and positive');
  }

  const dest = out ?? new Float32Array(PHASE10_SPATIAL_PATCH_LEN);
  if (dest.length !== PHASE10_SPATIAL_PATCH_LEN) {
    return err(
      `spatial patch output buffer expects length ${PHASE10_SPATIAL_PATCH_LEN}, got ${dest.length}`,
    );
  }
  dest.fill(0);

  const orientation: Phase10SpatialOrientation = source.orientation ?? 'world';
  const [cosT, sinT] = orientation === 'robot' ? exactCosSin(pose.theta) : [1, 0];
  const half = GRID / 2; // 16
  const halfExtentM = half * cellM; // 1.60 m
  const subSteps = Math.max(1, Math.min(4, Math.round(cellM / sourceCellM)));
  const invSubCount = 1 / (subSteps * subSteps);

  // Channels 0, 1, 2: occupancy (conservative max), free evidence (mean), unknown/out-of-crop (fraction).
  for (let py = 0; py < GRID; py++) {
    const centerLy = (py - half + 0.5) * cellM;
    for (let px = 0; px < GRID; px++) {
      const centerLx = (px - half + 0.5) * cellM;
      let maxOcc = 0;
      let sumFree = 0;
      let unknownCount = 0;

      for (let sy = 0; sy < subSteps; sy++) {
        const ly = centerLy + ((sy + 0.5) / subSteps - 0.5) * cellM;
        for (let sx = 0; sx < subSteps; sx++) {
          const lx = centerLx + ((sx + 0.5) / subSteps - 0.5) * cellM;
          const wx = pose.x + lx * cosT - ly * sinT;
          const wy = pose.y + lx * sinT + ly * cosT;
          const gx = quantizeWorldToCell(wx, sourceCellM);
          const gy = quantizeWorldToCell(wy, sourceCellM);
          const sample = source.sampleOccupancy(gx, gy);
          if (!sample.observed) {
            unknownCount++;
          } else {
            const occ = clamp01(sample.occupied);
            const free = clamp01(sample.free);
            if (occ > maxOcc) maxOcc = occ;
            sumFree += free;
          }
        }
      }

      const base = (py * GRID + px) * SPATIAL_IN_CH;
      dest[base] = maxOcc;
      dest[base + 1] = clamp01(sumFree * invSubCount);
      dest[base + 2] = clamp01(unknownCount * invSubCount);
    }
  }

  const worldToPatchBase = (wx: number, wy: number): number => {
    if (!Number.isFinite(wx) || !Number.isFinite(wy)) return -1;
    const dx = wx - pose.x;
    const dy = wy - pose.y;
    const lx = dx * cosT + dy * sinT;
    const ly = -dx * sinT + dy * cosT;
    const px = quantizeWorldToCell(lx + halfExtentM, cellM);
    const py = quantizeWorldToCell(ly + halfExtentM, cellM);
    if (px < 0 || px >= GRID || py < 0 || py >= GRID) return -1;
    return (py * GRID + px) * SPATIAL_IN_CH;
  };

  // Channel 3: visit recency (exponential decay from injected nowMs).
  if (source.visits) {
    for (const pt of source.visits) {
      if (!Number.isFinite(pt.timestampMs)) continue;
      const base = worldToPatchBase(pt.x, pt.y);
      if (base < 0) continue;
      const ageMs = Math.max(0, nowMs - pt.timestampMs);
      const val = clamp01(Math.pow(0.5, ageMs / visitHalfLifeMs) * clamp01(pt.weight ?? 1));
      if (val > dest[base + 3]!) dest[base + 3] = val;
    }
  }

  // Channel 4: trusted trail (max strength).
  if (source.trustedTrail) {
    for (const pt of source.trustedTrail) {
      const base = worldToPatchBase(pt.x, pt.y);
      if (base < 0) continue;
      const val = clamp01(pt.strength);
      if (val > dest[base + 4]!) dest[base + 4] = val;
    }
  }

  // Channel 5: opening support (max strength).
  if (source.openings) {
    for (const pt of source.openings) {
      const base = worldToPatchBase(pt.x, pt.y);
      if (base < 0) continue;
      const val = clamp01(pt.strength);
      if (val > dest[base + 5]!) dest[base + 5] = val;
    }
  }

  // Channel 6: repeat contacts or failures (saturating accumulation in [0, 1]).
  if (source.contactsOrFailures) {
    for (const pt of source.contactsOrFailures) {
      const base = worldToPatchBase(pt.x, pt.y);
      if (base < 0) continue;
      dest[base + 6] = clamp01(dest[base + 6]! + clamp01(pt.strength));
    }
  }

  // Channel 7: reliable references (decayed confidence from injected nowMs).
  if (source.references) {
    for (const pt of source.references) {
      if (!Number.isFinite(pt.timestampMs)) continue;
      const base = worldToPatchBase(pt.x, pt.y);
      if (base < 0) continue;
      const ageMs = Math.max(0, nowMs - pt.timestampMs);
      const val = clamp01(Math.pow(0.5, ageMs / refHalfLifeMs) * clamp01(pt.weight ?? 1));
      if (val > dest[base + 7]!) dest[base + 7] = val;
    }
  }

  return ok(dest);
}
