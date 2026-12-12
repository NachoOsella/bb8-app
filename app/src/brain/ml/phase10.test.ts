import { describe, expect, test } from 'bun:test';
import {
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_MAP_V2_SCHEMA,
  PHASE10_POLICY_SCHEMA,
} from '../../shared/phase10';
import { createRng } from '../../shared/rng';
import { sha256Hex } from '../../shared/sha256';
import {
  decodePhase10Bundle,
  extractMapV2Channel,
  loadPhase10MapCompleter,
  loadPhase10Policy,
  PHASE10_MAP_V2_TENSORS,
  PHASE10_MASKED_LOGIT,
  PHASE10_MODEL_FORMAT,
  PHASE10_MODEL_FORMAT_VERSION,
  PHASE10_POLICY_TENSORS,
} from './phase10Index';

function unwrap<T>(res: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

/** Packs synthetic Float32 tensors into a valid little-endian Phase 10 bundle in memory. */
function makeBundle(
  architecture: string,
  modelId: string,
  specs: readonly (readonly [string, readonly number[]])[],
  fill: (name: string, idx: number, rng: () => number) => number,
  metadata: Record<string, unknown>,
  seed: number,
): { manifest: Record<string, unknown>; weights: Uint8Array; rawTensors: Map<string, Float32Array> } {
  const rng = createRng(seed);
  const rawTensors = new Map<string, Float32Array>();
  let totalBytes = 0;
  const tensorSpecs: { name: string; shape: number[]; dtype: 'float32'; offsetBytes: number; byteLength: number }[] = [];
  for (const [name, shape] of specs) {
    const count = shape.reduce((a, b) => a * b, 1);
    const arr = new Float32Array(count);
    for (let k = 0; k < count; k++) arr[k] = fill(name, k, rng);
    rawTensors.set(name, arr);
    const byteLength = count * 4;
    tensorSpecs.push({ name, shape: [...shape], dtype: 'float32', offsetBytes: totalBytes, byteLength });
    totalBytes += byteLength;
  }
  const weights = new Uint8Array(totalBytes);
  const view = new DataView(weights.buffer);
  for (const spec of tensorSpecs) {
    const arr = rawTensors.get(spec.name)!;
    for (let k = 0; k < arr.length; k++) view.setFloat32(spec.offsetBytes + 4 * k, arr[k]!, true);
  }
  const manifest = {
    format: PHASE10_MODEL_FORMAT,
    formatVersion: PHASE10_MODEL_FORMAT_VERSION,
    modelId,
    modelVersion: '1.0.0-test',
    architecture,
    featureVersion: 1,
    weights: { file: 'weights.bin', byteOrder: 'little-endian', byteLength: totalBytes, sha256: sha256Hex(weights) },
    tensors: tensorSpecs,
    metadata,
  };
  return { manifest, weights, rawTensors };
}

/** Independent float64 reference implementation of Phase10PolicyGRU (matches PyTorch GRUCell equations). */
function refPolicyStep(
  tensors: Map<string, Float32Array>,
  features: Float32Array,
  mask: Uint8Array,
  hPrev: Float64Array,
): { logits: number[]; hNext: Float64Array } {
  const linear = (x: ArrayLike<number>, w: Float32Array, b: Float32Array, inD: number, outD: number): number[] => {
    const out = Array.from(b, (v) => Number(v));
    for (let i = 0; i < inD; i++) {
      for (let o = 0; o < outD; o++) out[o] = out[o]! + x[i]! * w[i * outD + o]!;
    }
    return out;
  };
  const C = PHASE10_POLICY_SCHEMA.candidateEmbedDim;
  const H = PHASE10_POLICY_SCHEMA.gruHiddenDim;
  const emb: number[][] = [];
  let valid = 0;
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!mask[i]) {
      emb.push(new Array<number>(C).fill(0));
      continue;
    }
    valid++;
    const slice = features.subarray(PHASE10_GLOBAL_DIM + i * PHASE10_CANDIDATE_DIM, PHASE10_GLOBAL_DIM + (i + 1) * PHASE10_CANDIDATE_DIM);
    emb.push(linear(slice, tensors.get('cand_fc1.weight')!, tensors.get('cand_fc1.bias')!, PHASE10_CANDIDATE_DIM, C).map((v) => Math.max(0, v)));
  }
  const mean = new Array<number>(C).fill(0);
  const max = new Array<number>(C).fill(-Infinity);
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!mask[i]) continue;
    for (let c = 0; c < C; c++) {
      mean[c] = mean[c]! + emb[i]![c]! / valid;
      max[c] = Math.max(max[c]!, emb[i]![c]!);
    }
  }
  const ctxIn = [...features.subarray(0, PHASE10_GLOBAL_DIM), ...mean, ...max];
  const gruIn = linear(ctxIn, tensors.get('ctx_fc.weight')!, tensors.get('ctx_fc.bias')!, ctxIn.length, H).map((v) => Math.max(0, v));
  const gi = linear(gruIn, tensors.get('gru.weight_ih')!, tensors.get('gru.bias_ih')!, H, 3 * H);
  const gh = linear(hPrev, tensors.get('gru.weight_hh')!, tensors.get('gru.bias_hh')!, H, 3 * H);
  const hNext = new Float64Array(H);
  for (let j = 0; j < H; j++) {
    const r = 1 / (1 + Math.exp(-(gi[j]! + gh[j]!)));
    const z = 1 / (1 + Math.exp(-(gi[H + j]! + gh[H + j]!)));
    const n = Math.tanh(gi[2 * H + j]! + r * gh[2 * H + j]!);
    hNext[j] = (1 - z) * n + z * hPrev[j]!;
  }
  const logits: number[] = [];
  for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
    if (!mask[i]) {
      logits.push(PHASE10_MASKED_LOGIT);
      continue;
    }
    const sIn = [...emb[i]!, ...hNext];
    const sHid = linear(sIn, tensors.get('score_fc1.weight')!, tensors.get('score_fc1.bias')!, sIn.length, PHASE10_POLICY_SCHEMA.scoreHiddenDim).map((v) => Math.max(0, v));
    logits.push(linear(sHid, tensors.get('score_fc2.weight')!, tensors.get('score_fc2.bias')!, PHASE10_POLICY_SCHEMA.scoreHiddenDim, 1)[0]!);
  }
  return { logits, hNext };
}

describe('brain/ml Phase 10 parity, recurrence, and fail-closed gates', () => {
  test('policy GRU matches reference across recurrent steps, resets cleanly, and fails closed', () => {
    const meta = { actionSetVersion: 1, gates: { sim: 'passed', real: 'pending' } };
    const { manifest, weights, rawTensors } = makeBundle(
      PHASE10_POLICY_SCHEMA.architecture,
      PHASE10_POLICY_SCHEMA.modelId,
      PHASE10_POLICY_TENSORS,
      (_name, _k, rng) => (rng() - 0.5) * 0.25,
      meta,
      42,
    );

    // Fail-closed gate checks: real gate is pending, untrained is rejected, 1-bit flip is rejected.
    expect(loadPhase10Policy(manifest, weights, { requireSimGate: true, requireRealGate: true }).ok).toBe(false);
    expect(loadPhase10Policy({ ...manifest, metadata: { ...meta, untrained: true } }, weights).ok).toBe(false);
    const corrupted = weights.slice();
    corrupted[corrupted.length >> 1]! ^= 1;
    expect(decodePhase10Bundle(manifest, corrupted).ok).toBe(false);

    const policy = unwrap(loadPhase10Policy(manifest, weights, { requireSimGate: true }));
    const rng = createRng(99);
    const steps = [0, 1, 2].map(() => {
      const f = new Float32Array(PHASE10_FEATURE_DIM);
      for (let k = 0; k < f.length; k++) f[k] = (rng() - 0.5) * 2;
      const m = new Uint8Array(PHASE10_CANDIDATE_SLOTS);
      for (let i = 0; i < m.length; i++) m[i] = rng() > 0.35 ? 1 : 0;
      m[2] = 1; // guarantee at least one valid candidate
      return { f, m };
    });

    // Multi-step recurrence parity vs independent float64 reference.
    let hRef: Float64Array = new Float64Array(PHASE10_POLICY_SCHEMA.gruHiddenDim);
    const firstRunLogits: Float32Array[] = [];
    for (const { f, m } of steps) {
      const out = new Float32Array(PHASE10_CANDIDATE_SLOTS);
      const chosen = unwrap(policy.step(f, m, out));
      expect(m[chosen]).toBe(1);
      const ref = refPolicyStep(rawTensors, f, m, hRef);
      hRef = ref.hNext;
      for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
        if (m[i] === 0) expect(out[i]).toBe(PHASE10_MASKED_LOGIT);
        else expect(Math.abs(out[i]! - ref.logits[i]!) / Math.max(1, Math.abs(ref.logits[i]!))).toBeLessThanOrEqual(1e-4);
      }
      firstRunLogits.push(out);
    }

    // Fail-closed runtime safety: NaN feature or empty mask returns error/-1 without mutating hidden state.
    const hBefore = new Float32Array(policy.hiddenSize);
    const hAfter = new Float32Array(policy.hiddenSize);
    policy.copyHiddenState(hBefore);
    const badFeat = steps[0]!.f.slice();
    badFeat[7] = Number.NaN;
    expect(policy.decide(badFeat, steps[0]!.m)).toBe(-1);
    expect(policy.decide(steps[0]!.f, new Uint8Array(PHASE10_CANDIDATE_SLOTS))).toBe(-1);
    policy.copyHiddenState(hAfter);
    expect(new Uint8Array(hAfter.buffer)).toEqual(new Uint8Array(hBefore.buffer));

    // Session reset reproduces step sequence bit-identically.
    policy.reset();
    for (let s = 0; s < steps.length; s++) {
      const out = new Float32Array(PHASE10_CANDIDATE_SLOTS);
      unwrap(policy.step(steps[s]!.f, steps[s]!.m, out));
      expect(new Uint8Array(out.buffer)).toEqual(new Uint8Array(firstRunLogits[s]!.slice().buffer));
    }
  });

  test('map completer v2 matches analytical channel activations, repeats bit-identically, and fails closed', () => {
    const headBias = [-0.8, 0.4, -0.5, 0.2, -1.1, 0.9, -0.3];
    const meta = { gates: { sim: 'pending', real: 'pending' }, calibration: { wallTemperature: 1.25 } };
    const { manifest, weights } = makeBundle(
      PHASE10_MAP_V2_SCHEMA.architecture,
      PHASE10_MAP_V2_SCHEMA.modelId,
      PHASE10_MAP_V2_TENSORS,
      (name, k) => (name === 'head.bias' ? headBias[k]! : 0),
      meta,
      7,
    );

    expect(loadPhase10MapCompleter(manifest, weights, { requireSimGate: true }).ok).toBe(false);
    const model = unwrap(loadPhase10MapCompleter(manifest, weights));
    expect(model.wallTemperature).toBe(1.25);

    const input = new Float32Array(64 * 64 * 3).fill(0.5);
    const out1 = new Float32Array(64 * 64 * 7);
    const out2 = new Float32Array(64 * 64 * 7);
    unwrap(model.forward(input, out1));
    unwrap(model.forward(input, out2));
    expect(new Uint8Array(out2.buffer)).toEqual(new Uint8Array(out1.buffer));

    // With zero conv weights and known head.bias, every pixel must equal exact sigmoid/tanh(headBias).
    const expected = [
      1 / (1 + Math.exp(-headBias[0]!)),
      Math.tanh(headBias[1]!),
      Math.tanh(headBias[2]!),
      1 / (1 + Math.exp(-headBias[3]!)),
      1 / (1 + Math.exp(-headBias[4]!)),
      1 / (1 + Math.exp(-headBias[5]!)),
      1 / (1 + Math.exp(-headBias[6]!)),
    ];
    for (let ch = 0; ch < 7; ch++) {
      expect(Math.abs(out1[ch]! - expected[ch]!)).toBeLessThanOrEqual(1e-6);
      expect(Math.abs(out1[4095 * 7 + ch]! - expected[ch]!)).toBeLessThanOrEqual(1e-6);
    }

    const wallOnly = new Float32Array(64 * 64);
    extractMapV2Channel(out1, 0, wallOnly);
    expect(wallOnly[0]).toBe(out1[0]);

    // Non-finite input fails closed.
    input[100] = Number.POSITIVE_INFINITY;
    expect(model.forward(input, out1).ok).toBe(false);
  });
});
