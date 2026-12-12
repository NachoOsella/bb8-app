import { GeometryHints } from '../brain/autonomy/GeometryHints';
import { SpatialObservationV2Builder, type SpatialObservationV2Source } from '../brain/autonomy/spatialObservationV2';
import type { Phase10MapCompleterModel } from '../brain/ml/phase10Index';
import { createSpatialPolicyState, loadPhase10MapCompleter, loadPhase10Policy, loadPhase10SpatialPolicy } from '../brain/ml/phase10Index';
import { PHASE10_CANDIDATE_SLOTS, type Phase10Decide } from '../shared/phase10';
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

/** This source is injected only by the native development entry point, never by a release build. */
export type SpatialPreviewBundles = Readonly<{ map: models.BundledModel; policy: models.BundledModel }>;

export function spatialPreviewModels(
  source: SpatialPreviewBundles,
  now: () => number,
  localized: () => boolean,
  notice: (message: string) => void,
): Readonly<{ decide: (frame: SpatialObservationV2Source) => number; geometryHints: GeometryHints }> | undefined {
  const fallback = (why: string) => notice(`Spatial v2 preview unavailable: ${why}. Using deterministic exploration.`);
  if (!localized()) {
    fallback('re-anchor at home with Better localization on');
    return undefined;
  }
  try {
    const bytes = base64Decode(source.policy.weightsBase64.join(''));
    const mapBytes = base64Decode(source.map.weightsBase64.join(''));
    if (!bytes.ok || !mapBytes.ok) throw new Error('invalid model bytes');
    // Preview only: do not claim readiness. Schema, weights hash, size and gates' consistency
    // remain verified by the loaders, and release does not use this entry point.
    const policy = loadPhase10SpatialPolicy(source.policy.manifest, bytes.value);
    const map = loadPhase10MapCompleter(source.map.manifest, mapBytes.value);
    if (!policy.ok) throw new Error(policy.error);
    if (!map.ok) throw new Error(map.error);
    if (policy.value.manifest.metadata?.mapV2Sha256 !== map.value.manifest.weights.sha256) {
      throw new Error('geometry model does not match the training run');
    }
    const builder = new SpatialObservationV2Builder();
    const state = createSpatialPolicyState();
    const logits = new Float32Array(PHASE10_CANDIDATE_SLOTS);
    const orientation = policy.value.manifest.metadata?.patchOrientation === 'world' ? 'world' : 'robot';
    let disabled = false;
    const disable = (why: string) => {
      if (!disabled) fallback(why);
      disabled = true;
      return -1;
    };
    const geometryHints = new TimedGeometryHints(map.value, now, () => { disable('geometry inference failed'); });
    return {
      geometryHints,
      decide(frame) {
        if (disabled) return -1;
        if (!localized()) return disable('localization was turned off or lost');
        try {
          const start = now();
          const obs = builder.build({ ...frame, orientation });
          const decision = policy.value.step(obs, state, logits);
          if (now() - start > INFERENCE_BUDGET_MS) return disable('inference timed out');
          if (!decision.ok) return disable(decision.error);
          const slot = decision.value.action;
          if (!Number.isInteger(slot) || !frame.mask[slot]) return disable('invalid candidate');
          return slot;
        } catch {
          return disable('inference failed');
        }
      },
    };
  } catch (error) {
    fallback(error instanceof Error ? error.message : 'model load failed');
    return undefined;
  }
}
