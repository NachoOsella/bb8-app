// Deterministic pure-TypeScript inference for the Phase 10 recurrent GRU candidate-scoring policy.
// Mirrors Phase10PolicyGRU in tools/ml/phase10/models.py. Zero heap allocations per step/decision.

import {
  PHASE10_CANDIDATE_DIM,
  PHASE10_CANDIDATE_SLOTS,
  PHASE10_FEATURE_DIM,
  PHASE10_GLOBAL_DIM,
  PHASE10_POLICY_SCHEMA,
  type Phase10Decide,
} from '../../shared/phase10';
import { err, ok, type Result } from '../../shared/result';
import { dense, relu } from './ops';
import {
  checkPhase10Gates,
  checkPhase10TensorShapes,
  type Phase10GateOptions,
  type Phase10ModelBundle,
  type Phase10ModelManifest,
} from './phase10Bundle';

/** Finite sentinel written to masked-out candidate logits (matches PyTorch masked_fill). */
export const PHASE10_MASKED_LOGIT = -1e9;

const CAND_EMBED = PHASE10_POLICY_SCHEMA.candidateEmbedDim; // 32
const GRU_HIDDEN = PHASE10_POLICY_SCHEMA.gruHiddenDim; // 64
const SCORE_HIDDEN = PHASE10_POLICY_SCHEMA.scoreHiddenDim; // 32
const CTX_IN = PHASE10_GLOBAL_DIM + CAND_EMBED * 2; // 16 + 32 + 32 = 80
const SCORE_IN = CAND_EMBED + GRU_HIDDEN; // 32 + 64 = 96

export const PHASE10_POLICY_TENSORS: readonly (readonly [string, readonly number[]])[] = [
  ['cand_fc1.weight', [PHASE10_CANDIDATE_DIM, CAND_EMBED]],
  ['cand_fc1.bias', [CAND_EMBED]],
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

export type Phase10PolicyModel = {
  readonly manifest: Phase10ModelManifest;
  readonly parameterCount: number;
  readonly workspaceBytes: number;
  readonly hiddenSize: number;
  /** Resets the GRU session hidden state to zeros (call at episode/session start or re-anchor). */
  reset(): void;
  /**
   * Runs one deterministic recurrent decision step without heap allocation.
   * Writes masked candidate logits (length 12) into `logitsOut` and returns the selected legal
   * candidate index [0..11]. Fails closed (without mutating hidden state) on invalid inputs,
   * empty mask, or non-finite values.
   */
  step(features: Float32Array, mask: Uint8Array, logitsOut: Float32Array): Result<number, string>;
  /**
   * Implements `Phase10Decide`: returns a legal candidate index in [0..11], or -1 on fail-closed
   * error so the caller can fall back to the classical/heuristic decider.
   */
  readonly decide: Phase10Decide;
  /** Copies the current recurrent hidden state into `dest` (length 64) for diagnostics/tests. */
  copyHiddenState(dest: Float32Array): void;
};

export function createPhase10Policy(
  bundle: Phase10ModelBundle,
  options: Phase10GateOptions = {},
): Result<Phase10PolicyModel, string> {
  const { manifest, tensors } = bundle;
  if (manifest.architecture !== PHASE10_POLICY_SCHEMA.architecture) {
    return err(`architecture ${manifest.architecture} is not ${PHASE10_POLICY_SCHEMA.architecture}`);
  }
  if (manifest.featureVersion !== PHASE10_POLICY_SCHEMA.featureVersion) {
    return err(`featureVersion ${manifest.featureVersion} is not ${PHASE10_POLICY_SCHEMA.featureVersion}`);
  }
  const actionSetVersion = manifest.metadata?.actionSetVersion;
  if (actionSetVersion !== PHASE10_POLICY_SCHEMA.actionSetVersion) {
    return err(`actionSetVersion ${String(actionSetVersion)} is not ${PHASE10_POLICY_SCHEMA.actionSetVersion}`);
  }
  const gateCheck = checkPhase10Gates(manifest, options);
  if (!gateCheck.ok) return gateCheck;
  const shapeCheck = checkPhase10TensorShapes(bundle, PHASE10_POLICY_TENSORS);
  if (!shapeCheck.ok) return shapeCheck;

  const t = (name: string): Float32Array => tensors.get(name)!;
  const candW = t('cand_fc1.weight');
  const candB = t('cand_fc1.bias');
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

  const parameterCount = PHASE10_POLICY_TENSORS.reduce((sum, [name]) => sum + t(name).length, 0);

  // Preallocated fixed workspace (allocated once at load, reused on every decision).
  const hidden = new Float32Array(GRU_HIDDEN);
  const nextHidden = new Float32Array(GRU_HIDDEN);
  const candIn = new Float32Array(PHASE10_CANDIDATE_DIM);
  const candOut = new Float32Array(CAND_EMBED);
  const candEmb = new Float32Array(PHASE10_CANDIDATE_SLOTS * CAND_EMBED);
  const ctxIn = new Float32Array(CTX_IN);
  const gruIn = new Float32Array(GRU_HIDDEN);
  const gruGi = new Float32Array(3 * GRU_HIDDEN);
  const gruGh = new Float32Array(3 * GRU_HIDDEN);
  const scoreIn = new Float32Array(SCORE_IN);
  const scoreHidden = new Float32Array(SCORE_HIDDEN);
  const scoreOut = new Float32Array(1);
  const decideLogits = new Float32Array(PHASE10_CANDIDATE_SLOTS);

  const workspaceBytes =
    4 *
    (hidden.length +
      nextHidden.length +
      candIn.length +
      candOut.length +
      candEmb.length +
      ctxIn.length +
      gruIn.length +
      gruGi.length +
      gruGh.length +
      scoreIn.length +
      scoreHidden.length +
      scoreOut.length +
      decideLogits.length);

  function step(features: Float32Array, mask: Uint8Array, logitsOut: Float32Array): Result<number, string> {
    if (features.length !== PHASE10_FEATURE_DIM) {
      return err(`policy expects ${PHASE10_FEATURE_DIM} features, got ${features.length}`);
    }
    if (mask.length !== PHASE10_CANDIDATE_SLOTS) {
      return err(`policy expects mask of length ${PHASE10_CANDIDATE_SLOTS}, got ${mask.length}`);
    }
    if (logitsOut.length !== PHASE10_CANDIDATE_SLOTS) {
      return err(`policy expects logits buffer of length ${PHASE10_CANDIDATE_SLOTS}, got ${logitsOut.length}`);
    }
    for (let k = 0; k < PHASE10_FEATURE_DIM; k++) {
      if (!Number.isFinite(features[k]!)) return err(`non-finite input feature at index ${k}`);
    }
    let validCount = 0;
    for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
      const m = mask[i]!;
      if (m !== 0 && m !== 1) return err(`mask[${i}] must be 0 or 1, got ${m}`);
      if (m === 1) validCount++;
    }
    if (validCount === 0) return err('no valid candidate in mask');

    // 1. Encode each valid candidate with shared MLP layer + ReLU.
    for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
      const embOffset = i * CAND_EMBED;
      if (mask[i] === 0) {
        for (let c = 0; c < CAND_EMBED; c++) candEmb[embOffset + c] = 0;
        continue;
      }
      const featOffset = PHASE10_GLOBAL_DIM + i * PHASE10_CANDIDATE_DIM;
      for (let d = 0; d < PHASE10_CANDIDATE_DIM; d++) candIn[d] = features[featOffset + d]!;
      dense(candIn, PHASE10_CANDIDATE_DIM, candW, candB, CAND_EMBED, candOut);
      relu(candOut, CAND_EMBED);
      for (let c = 0; c < CAND_EMBED; c++) candEmb[embOffset + c] = candOut[c]!;
    }

    // 2. Build global + masked candidate mean/max summary vector [80].
    for (let g = 0; g < PHASE10_GLOBAL_DIM; g++) ctxIn[g] = features[g]!;
    const meanOffset = PHASE10_GLOBAL_DIM;
    const maxOffset = PHASE10_GLOBAL_DIM + CAND_EMBED;
    for (let c = 0; c < CAND_EMBED; c++) {
      ctxIn[meanOffset + c] = 0;
      ctxIn[maxOffset + c] = -Infinity;
    }
    for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
      if (mask[i] === 0) continue;
      const embOffset = i * CAND_EMBED;
      for (let c = 0; c < CAND_EMBED; c++) {
        const v = candEmb[embOffset + c]!;
        ctxIn[meanOffset + c] = ctxIn[meanOffset + c]! + v;
        if (v > ctxIn[maxOffset + c]!) ctxIn[maxOffset + c] = v;
      }
    }
    const invValid = 1 / validCount;
    for (let c = 0; c < CAND_EMBED; c++) {
      ctxIn[meanOffset + c] = ctxIn[meanOffset + c]! * invValid;
    }

    // 3. Project context and step GRUCell (exact PyTorch r, z, n gate order and equations).
    dense(ctxIn, CTX_IN, ctxW, ctxB, GRU_HIDDEN, gruIn);
    relu(gruIn, GRU_HIDDEN);
    dense(gruIn, GRU_HIDDEN, gruWih, gruBih, 3 * GRU_HIDDEN, gruGi);
    dense(hidden, GRU_HIDDEN, gruWhh, gruBhh, 3 * GRU_HIDDEN, gruGh);
    for (let j = 0; j < GRU_HIDDEN; j++) {
      const r = 1 / (1 + Math.exp(-(gruGi[j]! + gruGh[j]!)));
      const z = 1 / (1 + Math.exp(-(gruGi[GRU_HIDDEN + j]! + gruGh[GRU_HIDDEN + j]!)));
      const n = Math.tanh(gruGi[2 * GRU_HIDDEN + j]! + r * gruGh[2 * GRU_HIDDEN + j]!);
      const hNext = (1 - z) * n + z * hidden[j]!;
      if (!Number.isFinite(hNext)) return err(`non-finite GRU hidden state at index ${j}`);
      nextHidden[j] = hNext;
    }

    // 4. Score every candidate against the updated recurrent hidden state.
    for (let j = 0; j < GRU_HIDDEN; j++) scoreIn[CAND_EMBED + j] = nextHidden[j]!;
    let bestAction = -1;
    let bestLogit = -Infinity;
    for (let i = 0; i < PHASE10_CANDIDATE_SLOTS; i++) {
      if (mask[i] === 0) {
        logitsOut[i] = PHASE10_MASKED_LOGIT;
        continue;
      }
      const embOffset = i * CAND_EMBED;
      for (let c = 0; c < CAND_EMBED; c++) scoreIn[c] = candEmb[embOffset + c]!;
      dense(scoreIn, SCORE_IN, score1W, score1B, SCORE_HIDDEN, scoreHidden);
      relu(scoreHidden, SCORE_HIDDEN);
      dense(scoreHidden, SCORE_HIDDEN, score2W, score2B, 1, scoreOut);
      const logit = scoreOut[0]!;
      if (!Number.isFinite(logit)) return err(`non-finite policy logit for candidate ${i}`);
      logitsOut[i] = logit;
      if (logit > bestLogit) {
        bestLogit = logit;
        bestAction = i;
      }
    }
    if (bestAction < 0 || mask[bestAction] !== 1) return err('failed to select valid candidate');

    // Commit recurrent state only after every output passed validation.
    for (let j = 0; j < GRU_HIDDEN; j++) hidden[j] = nextHidden[j]!;
    return ok(bestAction);
  }

  const decide: Phase10Decide = (features, mask) => {
    const res = step(features, mask, decideLogits);
    return res.ok ? res.value : -1;
  };

  return ok({
    manifest,
    parameterCount,
    workspaceBytes,
    hiddenSize: GRU_HIDDEN,
    reset() {
      hidden.fill(0);
    },
    step,
    decide,
    copyHiddenState(dest: Float32Array) {
      if (dest.length !== GRU_HIDDEN) {
        throw new RangeError(`hidden state buffer expects length ${GRU_HIDDEN}, got ${dest.length}`);
      }
      dest.set(hidden);
    },
  });
}
