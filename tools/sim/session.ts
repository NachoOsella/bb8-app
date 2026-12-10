import { PatrolBehavior, type PatrolCommand } from '../../app/src/brain/behaviors/patrol';
import type { BehaviorCommand } from '../../app/src/brain/behaviors/types';
import type { BaselineMapper } from '../../app/src/brain/map/BaselineMapper';
import type { Point } from '../../app/src/brain/map/params';
import {
  DEFAULT_COLLISION, DEFAULT_MTU_PAYLOAD, DEFAULT_STREAMING, buildRoll, buildStop, fieldsForMasks,
  type SensorSample,
} from '../../app/src/protocol';
import type { SessionHeader, SessionLine } from '../../app/src/recorder/schema';
import { Simulator } from '../../app/src/sim/Simulator';
import { encodeSample } from '../../app/src/sim/packets';
import type { Room, SimNoiseParams, TruthData } from '../../app/src/sim/types';
import { SimAutonomy, type AutonomyIntent, type SimBrainLine } from './autonomy';

const TICK_MS = 100;
const BATTERY_OK = 2; // doc 04 §4.1

type Options = {
  behavior?: 'patrol' | 'explore' | 'goto';
  target?: Point;
  maxSpeed?: number;
  noise?: Partial<SimNoiseParams>;
  mapper?: BaselineMapper;
};

type SimSessionLine = Exclude<SessionLine, { k: 'brain' }> | SimBrainLine;

export function simulateSession(room: Room, seed: number, durationMs: number, withRx: boolean, options: Options = {}):
  { lines: SimSessionLine[]; truth: TruthData } {
  const { behavior = 'patrol', target, maxSpeed = 255, noise, mapper } = options;
  if (behavior === 'goto' && (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y))) {
    throw new Error('GoTo requires a finite target in map coordinates');
  }
  const intent: AutonomyIntent | undefined = behavior === 'goto' && target ? { behavior, target }
    : behavior === 'explore' ? { behavior } : undefined;
  const simulator = new Simulator(room, seed, noise);
  const autonomy = intent && new SimAutonomy(intent, maxSpeed, BATTERY_OK, mapper);
  const patrol = new PatrolBehavior(seed, 0, durationMs);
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
  let name = autonomy?.name ?? 'patrol';
  const lines: SimSessionLine[] = [header, { t: 0, k: 'behavior', name }];
  const initial = simulator.sample();
  if (withRx) recordRx(0, encodeSample(initial, fieldsForMasks(mask, mask2)));
  recordSample(0, initial);
  autonomy?.observe({ t: 0, kind: 'sample', sample: initial });

  let seq = 0;
  let collision = false;
  let phase = 'driving';
  for (let t = 0; ; t = simulator.nowMs) {
    if (autonomy) {
      if (t >= durationMs && t % TICK_MS !== 0) {
        const brain = autonomy.snapshot(t);
        if (brain) lines.push(brain);
        break;
      }
      const { command, brain, reanchor } = autonomy.step(t);
      // A software contact is mapped under the outgoing behavior before replay changes modes.
      if (brain) lines.push(brain);
      if (reanchor) lines.push({ t, k: 'reanchor', source: 'returnHome' });
      if (name !== autonomy.name) {
        name = autonomy.name;
        lines.push({ t, k: 'behavior', name });
      }
      if (t >= durationMs || name === 'manual') break;
      apply(t, command);
    } else {
      if (t >= durationMs) break;
      const result = patrol.step({ nowMs: t, collision, batteryState: BATTERY_OK });
      if (phase !== result.phase) {
        phase = result.phase;
        lines.push({ t, k: 'behavior', name: `patrol:${phase}` });
      }
      apply(t, result.command);
    }
    collision = false;
    for (const event of simulator.step(Math.min(TICK_MS, durationMs - t), withRx)) {
      if (event.rx) recordRx(event.t, event.rx);
      if (event.kind === 'sample') recordSample(event.t, event.sample);
      else {
        const { axes, ...data } = event.collision;
        lines.push({ t: event.t, k: 'collision', axis: axes, ...data });
        collision = true;
      }
      autonomy?.observe(event);
    }
  }
  const t = autonomy ? simulator.nowMs : durationMs;
  apply(t, { kind: 'stop' });
  if (name !== 'manual') lines.push({ t, k: 'behavior', name: 'manual' });
  lines.push({ t, k: 'footer', reason: 'user', eventCount: lines.length - 1 });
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

  function apply(t: number, command: PatrolCommand | BehaviorCommand): void {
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
