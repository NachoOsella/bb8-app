import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPhase10MapCompleter, loadPhase10Policy, loadPhase10SpatialPolicy } from '../../../app/src/brain/ml/phase10Index';

function read(dir: string): [unknown, Uint8Array] {
  return [JSON.parse(readFileSync(resolve(dir, 'manifest.json'), 'utf8')), readFileSync(resolve(dir, 'weights.bin'))];
}

// Evaluation runs before the simulator and hardware gates. Untrained artifacts are still refused.
export function offlineMap(dir: string) {
  const result = loadPhase10MapCompleter(...read(dir));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export function offlinePolicy(dir: string) {
  const result = loadPhase10Policy(...read(dir));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
export function offlineSpatialPolicy(dir: string) {
  const result = loadPhase10SpatialPolicy(...read(dir));
  if (!result.ok) throw new Error(result.error);
  return result.value;
}
