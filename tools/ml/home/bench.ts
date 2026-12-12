/**
 * Doc 21 §7: cost of one WallLineCorrector step with a contact (a refit) and without, in Bun on this machine.
 *   bun tools/ml/home/bench.ts
 * Worst case: 200 fit contacts (the cap) with a full b scan, and a local scan; history of 3,000 bins.
 */
import { WallLineCorrector } from '../../../app/src/brain/localization';
import { createRng } from '../../../app/src/shared/rng';

const rng = createRng(3);
const pct = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))]!;

function measure(localSearchAfter: number, fullSearchEvery: number) {
  const corrector = new WallLineCorrector({ ...new WallLineCorrector().params, localSearchAfter, fullSearchEvery });
  const withContact: number[] = [];
  const plain: number[] = [];
  let psi = 0;
  for (let k = 0; k < 600; k++) {
    const dPsi = (rng() - 0.3) * 3;
    psi += dPsi;
    for (let s = 0; s < 5; s++) {
      const t0 = performance.now();
      corrector.update({ tMs: k * 1000 + s * 100, dx: 0.02, dy: 0.01, dPsi: s === 0 ? dPsi : 0.001 });
      if (k > 250) plain.push(performance.now() - t0);
    }
    corrector.addContact(10 * Math.PI / 180 + Math.floor(rng() * 4) * Math.PI / 2 + 0.01 * psi - Math.PI / 2 - psi + (rng() - 0.5) * 0.05);
    const t0 = performance.now();
    corrector.update({ tMs: k * 1000 + 600, dx: 0, dy: 0, dPsi: 0 });
    if (k > 250) withContact.push(performance.now() - t0);
  }
  return { withContact, plain, state: corrector.state };
}

for (const [label, after, every] of [['full scan every contact', 1e9, 1], ['shipped schedule (local scan, full every 8)', 48, 8]] as const) {
  const { withContact, plain, state } = measure(after, every);
  console.log(`${label}: step with contact p50 ${pct(withContact, 0.5).toFixed(2)} ms, p95 ${pct(withContact, 0.95).toFixed(2)} ms, ` +
    `max ${Math.max(...withContact).toFixed(2)} ms; step without contact p50 ${pct(plain, 0.5).toFixed(3)} ms, p95 ${pct(plain, 0.95).toFixed(3)} ms ` +
    `(fit contacts ${Math.min(200, state.contacts)}, history bins ${state.historyBins}, active ${state.active})`);
}
