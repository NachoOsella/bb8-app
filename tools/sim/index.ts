import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { worldByName, WORLDS } from '../../app/src/sim/worlds';
import { simulateSession } from './session';

async function main(): Promise<void> {
  const args = Bun.argv.slice(2);
  const targetIndex = args.lastIndexOf('--target');
  const targetArg = args[targetIndex + 1];
  // parseArgs requires the equals form for values beginning with a minus sign.
  if (targetIndex !== -1 && targetArg?.startsWith('-') && targetArg.includes(',')) {
    args.splice(targetIndex, 2, `--target=${targetArg}`);
  }
  const { values } = parseArgs({
    args,
    options: {
      world: { type: 'string' }, seed: { type: 'string', default: '1' }, duration: { type: 'string', default: '60' },
      behavior: { type: 'string', default: 'patrol' }, target: { type: 'string' },
      out: { type: 'string' }, 'no-rx': { type: 'boolean' }, help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('bun run sim -- --world <name> [--seed 1] [--duration 60] [--behavior patrol|explore|goto] [--target=x,y] [--out dir] [--no-rx]');
    console.log('GoTo requires a target in map-frame meters.');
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

  const { behavior } = values;
  if (behavior !== 'patrol' && behavior !== 'explore' && behavior !== 'goto') {
    throw new Error('Expected --behavior patrol, explore, or goto');
  }
  let target: { x: number; y: number } | undefined;
  if (behavior === 'goto') {
    const coords = values.target?.split(',').map(s => s.trim()) ?? [];
    const [x, y] = coords.map(Number);
    if (coords.length !== 2 || coords.some(s => !s) || x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('Expected --target=x,y in map-frame meters for GoTo');
    }
    target = { x, y };
  } else if (values.target !== undefined) {
    throw new Error('--target is only valid with --behavior goto');
  }

  const out = resolve(values.out ?? join('out', room.name));
  const { lines, truth } = simulateSession(room, seed, duration, !values['no-rx'], { behavior, target });
  await mkdir(out, { recursive: true });
  await Promise.all([
    Bun.write(join(out, room.name + '.ndjson'), lines.map(line => JSON.stringify(line)).join('\n') + '\n'),
    Bun.write(join(out, 'truth.json'), JSON.stringify(truth) + '\n'),
  ]);
  console.log(`${room.name}: ${lines.length} lines → ${out}`);
}

if (import.meta.main) main().catch((error: unknown) => { console.error(String(error)); process.exitCode = 1; });
