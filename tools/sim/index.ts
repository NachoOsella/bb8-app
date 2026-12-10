import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { worldByName, WORLDS } from '../../app/src/sim/worlds';
import { simulateSession } from './session';

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      world: { type: 'string' }, seed: { type: 'string', default: '1' }, duration: { type: 'string', default: '60' },
      out: { type: 'string' }, 'no-rx': { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('bun run sim -- --world <name> [--seed 1] [--duration 60] [--out dir] [--no-rx]');
    console.log(Object.keys(WORLDS).join(', '));
    return;
  }
  const room = worldByName(values.world ?? '');
  if (!room) throw new Error(`Select --world: ${Object.keys(WORLDS).join(', ')}`);
  const seed = Number(values.seed);
  const duration = Math.round(Number(values.duration) * 1000);
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(duration) || duration <= 0) {
    throw new Error('Expected an integer seed and a positive duration in seconds');
  }

  const out = resolve(values.out ?? join('out', room.name));
  const { lines, truth } = simulateSession(room, seed, duration, !values['no-rx']);
  await mkdir(out, { recursive: true });
  await Promise.all([
    Bun.write(join(out, room.name + '.ndjson'), lines.map(line => JSON.stringify(line)).join('\n') + '\n'),
    Bun.write(join(out, 'truth.json'), JSON.stringify(truth) + '\n'),
  ]);
  console.log(`${room.name}: ${lines.length} lines → ${out}`);
}

if (import.meta.main) main().catch((error: unknown) => { console.error(String(error)); process.exitCode = 1; });
