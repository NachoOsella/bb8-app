// Writes one simulated Phase 10 mission's DecisionTrace events as NDJSON for the PC viewer
// (13B, doc 09; open it in tools/viewer/index.html). Records what the brain decided; the viewer
// never re-runs the planner.
//
//   bun tools/ml/phase10/traces.ts --stage 1 --seed 1200 --out /tmp/decisions.ndjson
import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mission } from './mission';

const { values } = parseArgs({
  options: {
    stage: { type: 'string', default: '1' },
    seed: { type: 'string', default: '1200' },
    legacy: { type: 'boolean', default: false },
    out: { type: 'string' },
  },
});
if (!values.out) throw new Error('Pass --out <file.ndjson>');
const stage = Number(values.stage);
const seed = Number(values.seed);
const { success, diagnostics } = mission({ stage, seed, split: 'val' }, {
  useUnifiedHomePlan: !values.legacy,
  includeDecisionTraces: true,
});
const traces = diagnostics?.decisionTraces ?? [];
const header = { k: 'decisions', version: 1, stage, seed, variant: values.legacy ? 'heuristic-legacy' : 'heuristic', success };
const lines = [header, ...traces.map(trace => ({ k: 'decision', ...trace }))].map(line => JSON.stringify(line));
writeFileSync(resolve(values.out), lines.join('\n') + '\n');
console.log(`Wrote ${traces.length} decisions (stage ${stage}, seed ${seed}, ${success ? 'success' : 'failure'}) to ${values.out}`);
