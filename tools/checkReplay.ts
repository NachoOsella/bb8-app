import { checkSnapshot } from './replay/index';
import { parseSession, replay, snapshotJson } from './replay/run';

const paths = (await Array.fromAsync(new Bun.Glob('recordings/regression/*.ndjson').scan())).sort();
for (const path of paths) {
  // Existing approved snapshots are raw-odometry maps.
  const result = replay(parseSession(await Bun.file(path).text()), { mapper: 'baseline', emitFrames: false });
  await checkSnapshot(path, snapshotJson(result.snapshot));
  console.log(`Passed ${path}`);
}
console.log(paths.length ? `Passed ${paths.length} regression sessions.` : 'No regression recordings in recordings/regression/.');
