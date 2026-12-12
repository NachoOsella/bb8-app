import { GeometryHints } from '../brain/autonomy/GeometryHints';
import type { Phase10MapCompleterModel } from '../brain/ml/phase10Index';
import { loadPhase10MapCompleter, loadPhase10Policy } from '../brain/ml/phase10Index';
import type { Phase10Decide } from '../shared/phase10';
import { base64Decode } from '../shared/base64';
import * as models from './mlModels.generated';

const gates = { requireSimGate: true, requireRealGate: true };
/** Per-call inference budget on the phone (ms) for the policy and for the geometry hints, each. */
const INFERENCE_BUDGET_MS = 200;

/** The policy and, when it was trained with one, the geometry model whose hints Phase10Explore applies. */
export type Phase10Models = Readonly<{ decide: Phase10Decide; geometryHints?: GeometryHints }>;

/**
 * Hints that fail closed when one forward pass exceeds the phone budget. Returning undefined makes
 * Phase10Explore drop the policy for the rest of the session (deterministic ranking).
 */
class TimedGeometryHints extends GeometryHints {
  private disabled = false;

  constructor(model: Phase10MapCompleterModel, private readonly now: () => number,
    private readonly onFailure: () => void) {
    super(model);
  }

  override apply(...args: Parameters<GeometryHints['apply']>): Float32Array | undefined {
    if (this.disabled) return undefined;
    const start = this.now();
    const out = super.apply(...args);
    if (!out || this.now() - start > INFERENCE_BUDGET_MS) {
      this.disabled = true;
      this.onFailure();
      return undefined;
    }
    return out;
  }
}

/** Create a new GRU state per exploration. No model is bundled until independently validated. */
export function phase10Models(now: () => number, notice: (message: string) => void): Phase10Models | undefined {
  if (!models.phase10Policy) return undefined;
  const unavailable = () => notice('Phase 10 inference unavailable. Using deterministic exploration.');
  try {
    const raw = base64Decode(models.phase10Policy.weightsBase64.join(''));
    if (!raw.ok) throw new Error(raw.error);
    const policy = loadPhase10Policy(models.phase10Policy.manifest, raw.value, gates);
    if (!policy.ok) throw new Error(policy.error);
    let geometryHints: GeometryHints | undefined;
    const expected = policy.value.manifest.metadata?.mapV2Sha256;
    if (expected) {
      const map = models.phase10Map;
      if (!map) throw new Error('Missing Phase 10 geometry model');
      const weights = base64Decode(map.weightsBase64.join(''));
      if (!weights.ok) throw new Error(weights.error);
      const loaded = loadPhase10MapCompleter(map.manifest, weights.value, gates);
      if (!loaded.ok) throw new Error(loaded.error);
      if (loaded.value.manifest.weights.sha256 !== expected) throw new Error('Phase 10 geometry mismatch');
      geometryHints = new TimedGeometryHints(loaded.value, now, unavailable);
    }
    policy.value.reset();
    let disabled = false;
    // Phase10Explore has already applied the hints at each candidate's evidence point (ADR-038).
    const decide: Phase10Decide = (state, mask) => {
      if (disabled) return -1;
      const start = now();
      const choice = policy.value.decide(state, mask);
      if (choice < 0 || !mask[choice] || now() - start > INFERENCE_BUDGET_MS) {
        disabled = true;
        unavailable();
        return -1;
      }
      return choice;
    };
    return { decide, geometryHints };
  } catch (error) {
    notice(String(error));
    return undefined;
  }
}
