import { checkSnapshot } from './replay/index';
import { parseSession, replay, snapshotJson } from './replay/run';

const paths = (await Array.fromAsync(new Bun.Glob('recordings/regression/*.ndjson').scan())).sort();
for (const path of paths) {
  await checkSnapshot(path, snapshotJson(replay(parseSession(await Bun.file(path).text())).snapshot));
  console.log(`Passed ${path}`);
}
console.log(paths.length ? `Passed ${paths.length} regression sessions.` : 'No regression recordings in recordings/regression/.');
