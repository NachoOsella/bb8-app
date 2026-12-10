import { PatrolBehavior, type PatrolCommand } from '../../app/src/brain/behaviors/patrol';
import {
  DEFAULT_COLLISION, DEFAULT_MTU_PAYLOAD, DEFAULT_STREAMING, buildRoll, buildStop, fieldsForMasks,
  type SensorSample,
} from '../../app/src/protocol';
import type { SessionHeader, SessionLine } from '../../app/src/recorder/schema';
import { Simulator } from '../../app/src/sim/Simulator';
import { encodeSample } from '../../app/src/sim/packets';
import type { Room, TruthData } from '../../app/src/sim/types';

const TICK_MS = 100;
const BATTERY_OK = 2; // doc 04 §4.1

export function simulateSession(room: Room, seed: number, durationMs: number, withRx: boolean):
  { lines: SessionLine[]; truth: TruthData } {
  const simulator = new Simulator(room, seed);
  const behavior = new PatrolBehavior(seed, 0, durationMs);
  const { n, m, mask, mask2, pcnt } = DEFAULT_STREAMING;
  const maskHex = (value: number) => '0x' + value.toString(16).toUpperCase().padStart(8, '0');
  const model = { modelId: null, modelVersion: null, weightsSha256: null };
  const header: SessionHeader = {
    t: 0, k: 'header', format: 'bb8-session', version: 1,
    app: { version: 'sim', commit: null }, device: { name: 'BB-SIM', firmware: null, batteryStart: { state: BATTERY_OK, voltageRaw: 400 } },
    phone: { model: null, android: null }, room: { id: room.name, startedAtHome: true },
    config: { streaming: { N: n, M: m, mask: maskHex(mask), mask2: maskHex(mask2), pcnt }, collision: DEFAULT_COLLISION, brainParams: {} },
    ml: { mapCompleter: model, exploration: { ...model, policy: 'classic' } }, seed,
  };
  const lines: SessionLine[] = [header, { t: 0, k: 'behavior', name: 'patrol' }];
  const initial = simulator.sample();
  if (withRx) recordRx(0, encodeSample(initial, fieldsForMasks(mask, mask2)));
  recordSample(0, initial);

  let seq = 0;
  let collision = false;
  let phase = 'driving';
  for (let t = 0; t < durationMs; t = simulator.nowMs) {
    const result = behavior.step({ nowMs: t, collision, batteryState: BATTERY_OK });
    if (phase !== result.phase) {
      phase = result.phase;
      lines.push({ t, k: 'behavior', name: `patrol:${phase}` });
    }
    apply(t, result.command);
    collision = false;
    for (const event of simulator.step(Math.min(TICK_MS, durationMs - t), withRx)) {
      if (event.rx) recordRx(event.t, event.rx);
      if (event.kind === 'sample') recordSample(event.t, event.sample);
      else {
        const { axes, ...data } = event.collision;
        lines.push({ t: event.t, k: 'collision', axis: axes, ...data });
        collision = true;
      }
    }
  }
  apply(durationMs, { kind: 'stop' });
  lines.push({ t: durationMs, k: 'behavior', name: 'manual' });
  lines.push({ t: durationMs, k: 'footer', reason: 'user', eventCount: lines.length - 1 });
  return { lines, truth: simulator.truth() };

  function recordSample(t: number, { locatorX, locatorY, vx, vy, yaw, ax, ay, az }: SensorSample): void {
    lines.push({
      t, k: 'sample', x: locatorX ?? null, y: locatorY ?? null, vx: vx ?? null, vy: vy ?? null,
      yaw: yaw ?? null, ax: ax ?? null, ay: ay ?? null, az: az ?? null,
    });
  }

  function recordRx(t: number, bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i += DEFAULT_MTU_PAYLOAD) {
      lines.push({ t, k: 'rx', hex: hex(bytes.subarray(i, i + DEFAULT_MTU_PAYLOAD)) });
    }
  }

  function apply(t: number, command: PatrolCommand): void {
    if (command.kind === 'none') return;
    const heading = 'headingDeg' in command ? Math.round(command.headingDeg) % 360 : 0;
    const speed = command.kind === 'roll' ? command.speed : 0;
    lines.push({ t, k: 'cmd', kind: command.kind, speed, heading, source: 'brain' });
    const packet = command.kind === 'stop' ? buildStop(seq, heading) : buildRoll(seq, speed, heading);
    if (!packet.ok) throw new Error(`Invalid simulator command: ${JSON.stringify(packet.error)}`);
    seq = (seq + 1) % 256;
    lines.push({ t, k: 'tx', hex: hex(packet.value) });
    simulator.roll(speed, heading, command.kind !== 'stop');
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}
