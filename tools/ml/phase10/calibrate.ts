import { readFileSync } from 'node:fs';
import type { SessionLine } from '../../../app/src/recorder/schema';
import { wrapRad } from '../../../app/src/shared/angles';

// Four groups delimited by the first four Mark presses in a dedicated recording (doc 25).
const path = process.argv[2];
if (!path) throw new Error('Usage: bun tools/ml/phase10/calibrate.ts session.ndjson');
const groups: number[][] = [[], [], [], []];
const targets = [0, 90, 180, -90];
let group = -1;
let previous: number | undefined;
const gaps: number[] = [];
for (const line of readFileSync(path, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const event: SessionLine = JSON.parse(line);
  if (event.k === 'mark') group++;
  if (event.k === 'sample') {
    if (previous !== undefined) gaps.push(event.t - previous);
    previous = event.t;
  }
  if (event.k === 'collision' && groups[group] && Math.hypot(event.ax, event.ay) > 0) {
    groups[group]!.push(wrapRad(Math.atan2(event.ax, -event.ay) - targets[group]! * Math.PI / 180));
  }
}
if (groups.some(g => g.length < 5)) throw new Error('Need four marked groups with at least five valid contacts each');
const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
const errors = groups.map((g, i) => {
  const bias = Math.atan2(mean(g.map(Math.sin)), mean(g.map(Math.cos)));
  const sigma = Math.sqrt(mean(g.map(e => wrapRad(e - bias) ** 2)));
  return { targetDeg: targets[i], count: g.length, biasDeg: bias * 180 / Math.PI, sigmaDeg: sigma * 180 / Math.PI };
});
gaps.sort((a, b) => a - b);
const conventionConsistent = errors.every(e => Math.abs(e.biasDeg) < 15);
console.log(JSON.stringify({ errors, conventionConsistent, sampleGapP95Ms: gaps[Math.floor(gaps.length * .95)],
  gapsOver500Ms: gaps.filter(g => g > 500).length,
  impactNoiseDeg: conventionConsistent ? Math.sqrt(mean(groups.flat().map(e => e ** 2))) * 180 / Math.PI : null }, null, 2));
