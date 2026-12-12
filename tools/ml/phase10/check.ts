// CI smoke test for the actual JSONL interface. No Python, optimization, model files or hardware.
// Runs the same episode twice with v1 observations and twice with v2: each pair must match, and v2
// must only add `obsV2` (8,644 float32) to the v1 frames.
import { strict as assert } from 'node:assert';
import { resolve } from 'node:path';
import type { Phase10BridgeResponse } from '../../../app/src/shared/phase10';

const worker = Bun.spawn([process.execPath, resolve(import.meta.dir, 'bridge.ts')], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
const timer = setTimeout(() => worker.kill(), 90_000);
const write = (data: unknown) => { worker.stdin.write(JSON.stringify(data) + '\n'); worker.stdin.flush(); };
const resets = [{}, {}, { obs: 'v2' }, { obs: 'v2' }].map(extra => ({ cmd: 'reset', seed: 21, stage: 7, split: 'val', ...extra }));
const traces: string[][] = resets.map(() => []);
const stripped: string[] = [];
let run = 0;
try {
  write(resets[0]);
  let buffer = '';
  for await (const chunk of worker.stdout) {
    buffer += Buffer.from(chunk).toString();
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n');
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      const frame: Phase10BridgeResponse & { obsV2?: string } = JSON.parse(line);
      const { features, mask, teacher, privileged, dt, reward } = frame;
      assert.equal(features.length, 304);
      assert.equal(mask.length, 12);
      assert.equal(privileged.length, 8);
      assert.ok([...features, ...privileged, dt, reward].every(Number.isFinite));
      assert.ok(mask.every(v => v === 0 || v === 1));
      assert.ok(dt >= 0);
      traces[run]!.push(line);
      if (run >= 2) {
        if (!frame.done) assert.equal(Buffer.from(frame.obsV2!, 'base64').length, 8644 * 4);
        if (run === 2) {
          const { obsV2: _obs, ...v1 } = frame;
          stripped.push(JSON.stringify(v1));
        }
      } else {
        assert.equal(frame.obsV2, undefined);
      }
      if (frame.done) {
        assert.ok(traces[run]!.length > 1, 'episode without a decision');
        if (++run === resets.length) worker.stdin.end();
        else write(resets[run]);
      } else {
        assert.equal(mask[teacher], 1);
        write({ cmd: 'step', action: teacher });
      }
    }
  }
  assert.equal(await worker.exited, 0);
  assert.equal(run, resets.length);
  assert.deepEqual(traces[0], traces[1]);
  assert.deepEqual(traces[2], traces[3]);
  assert.deepEqual(stripped, traces[0]);
  console.log('Phase 10 bridge: repeated episode matched across', traces[0]!.length - 1, 'decisions (v1 and v2 observations)');
} finally {
  clearTimeout(timer);
  worker.kill();
}
