import { GeometryHints } from '../brain/autonomy/GeometryHints';
import type { ChunkedGrid } from '../brain/map/ChunkedGrid';
import type { Pose } from '../brain/map/params';
import { loadPhase10MapCompleter, loadPhase10Policy } from '../brain/ml/phase10Index';
import type { Phase10Decide } from '../shared/phase10';
import { base64Decode } from '../shared/base64';
import * as models from './mlModels.generated';

const gates = { requireSimGate: true, requireRealGate: true };

/** Create a new GRU state per exploration. No model is bundled until independently validated. */
export function phase10Models(live: { grid: ChunkedGrid; pose: Readonly<Pose> }, now: () => number,
  notice: (message: string) => void): Phase10Decide | undefined {
  if (!models.phase10Policy) return undefined;
  try {
    const raw = base64Decode(models.phase10Policy.weightsBase64.join(''));
    if (!raw.ok) throw new Error(raw.error);
    const policy = loadPhase10Policy(models.phase10Policy.manifest, raw.value, gates);
    if (!policy.ok) throw new Error(policy.error);
    let geometry: GeometryHints | undefined;
    const expected = policy.value.manifest.metadata?.mapV2Sha256;
    if (expected) {
      const map = models.phase10Map;
      if (!map) throw new Error('Missing Phase 10 geometry model');
      const weights = base64Decode(map.weightsBase64.join(''));
      if (!weights.ok) throw new Error(weights.error);
      const loaded = loadPhase10MapCompleter(map.manifest, weights.value, gates);
      if (!loaded.ok) throw new Error(loaded.error);
      if (loaded.value.manifest.weights.sha256 !== expected) throw new Error('Phase 10 geometry mismatch');
      geometry = new GeometryHints(loaded.value);
    }
    policy.value.reset();
    let disabled = false;
    return (state, mask) => {
      if (disabled) return -1;
      const start = now();
      const input = geometry ? geometry.apply(state, mask, live.grid, live.pose, start) : state;
      const choice = input ? policy.value.decide(input, mask) : -1;
      if (choice < 0 || !mask[choice] || now() - start > 200) {
        disabled = true;
        notice('Phase 10 inference unavailable. Using deterministic exploration.');
        return -1;
      }
      return choice;
    };
  } catch (error) {
    notice(String(error));
    return undefined;
  }
}
