// Action selection helpers for the explore policy (doc 18 §4). Pure and deterministic.

/** Index of the largest value; the first index wins ties. NaN never wins. Returns -1 for an empty input. */
export function argmax(values: ArrayLike<number>): number {
  let best = -1;
  let bestValue = -Infinity;
  for (let k = 0; k < values.length; k++) {
    const v = values[k]!;
    if (v > bestValue || (best < 0 && v === bestValue)) {
      best = k;
      bestValue = v;
    }
  }
  return best;
}

/** out[k] = logits[k] - logsumexp(logits), computed with the max subtracted. No allocation. */
export function logSoftmax(logits: ArrayLike<number>, out: Float32Array): void {
  const logZ = logSumExp(logits);
  for (let k = 0; k < logits.length; k++) out[k] = logits[k]! - logZ;
}

/**
 * Samples an action from softmax(logits) with exactly one rng draw u in [0, 1): the first index whose
 * cumulative unnormalized probability exceeds u * total. logProb is the log-softmax of that action.
 */
export function sampleCategorical(logits: ArrayLike<number>, rng: () => number): { action: number; logProb: number } {
  const n = logits.length;
  const max = maxOf(logits);
  let total = 0;
  for (let k = 0; k < n; k++) total += Math.exp(logits[k]! - max);
  const target = rng() * total;
  let action = n - 1;
  let cumulative = 0;
  for (let k = 0; k < n; k++) {
    cumulative += Math.exp(logits[k]! - max);
    if (cumulative > target) {
      action = k;
      break;
    }
  }
  // Rounding can leave target >= cumulative at the end: fall back to the last action with mass.
  while (action > 0 && Math.exp(logits[action]! - max) === 0) action--;
  return { action, logProb: logits[action]! - max - Math.log(total) };
}

function maxOf(values: ArrayLike<number>): number {
  let max = -Infinity;
  for (let k = 0; k < values.length; k++) if (values[k]! > max) max = values[k]!;
  return max;
}

function logSumExp(values: ArrayLike<number>): number {
  const max = maxOf(values);
  let sum = 0;
  for (let k = 0; k < values.length; k++) sum += Math.exp(values[k]! - max);
  return max + Math.log(sum);
}
