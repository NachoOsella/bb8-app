import {
  checksum, CID_GET_PERSISTENT_OPTIONS, CID_GET_POWER_STATE, CID_GET_VERSIONS, COMMAND_CHARACTERISTIC,
  COMMAND_HEADER_SIZE, DID_CORE, DID_SPHERO, INCOMING_HEADER_SIZE, MRSP, RESPONSE_CHARACTERISTIC, SOP1, SOP2_RESPONSE,
} from '../../protocol';
import { err, ok } from '../../shared/result';
import type { BleTransport, DeviceInfo, TransportState } from '../BleTransport';

export type FakeCommand = { did: number; cid: number; seq: number; sop2: number; data: Uint8Array };
export type FakeReply = { mrsp?: number; data?: Uint8Array; delayMs?: number };
type Options = {
  respond?: (command: FakeCommand) => FakeReply | null | undefined;
  schedule?: (callback: () => void, delayMs: number) => void;
  devices?: DeviceInfo[];
  // A GATT write that never settles, as a degrading Android link can leave one.
  stallWrite?: (characteristic: string) => boolean;
};

export class FakeTransport implements BleTransport {
  readonly commands: FakeCommand[] = [];
  mtu = 23;
  private readonly listeners = new Set<(state: TransportState) => void>();
  private notify?: (data: Uint8Array) => void;
  private deviceId?: string;
  private epoch = 0;
  private scanning = false;
  private readonly bytes: number[] = [];

  constructor(private readonly options: Options = {}) {}

  async ensureReady() {
    return ok(undefined);
  }

  async scan(
    { namePrefixes, timeoutMs }: { namePrefixes: string[]; timeoutMs: number },
    onDevice: (device: DeviceInfo) => void,
  ) {
    if (this.scanning || this.deviceId) return err({ kind: 'busy' } as const);
    this.scanning = true;
    const epoch = ++this.epoch;
    this.emit({ kind: 'scanning' });
    for (const device of this.options.devices ?? []) {
      if (this.scanning && namePrefixes.some(prefix => device.name?.startsWith(prefix))) onDevice(device);
    }
    this.schedule(() => {
      if (this.epoch === epoch) void this.stopScan();
    }, timeoutMs);
    return ok(undefined);
  }

  async stopScan() {
    if (!this.scanning) return;
    this.scanning = false;
    this.emit({ kind: 'idle' });
  }

  async connect(deviceId: string) {
    if (this.deviceId) return err({ kind: 'busy' } as const);
    this.deviceId = deviceId;
    this.epoch++;
    this.emit({ kind: 'connected', deviceId });
    return ok(undefined);
  }

  async disconnect() {
    this.deviceId = undefined;
    this.notify = undefined;
    this.bytes.length = 0;
    this.mtu = 23;
    this.epoch++;
    this.emit({ kind: 'disconnected', reason: 'user' });
  }

  /** The link drops without the app asking, as when the robot goes out of range. */
  dropLink(): void {
    this.deviceId = undefined;
    this.notify = undefined;
    this.bytes.length = 0;
    this.mtu = 23;
    this.epoch++;
    this.emit({ kind: 'disconnected', reason: 'remote' });
  }

  async write(_service: string, characteristic: string, data: Uint8Array) {
    if (!this.deviceId) return err({ kind: 'not-connected' } as const);
    if (this.options.stallWrite?.(characteristic)) return new Promise<never>(() => {});
    if (characteristic !== COMMAND_CHARACTERISTIC) return ok(undefined);
    this.bytes.push(...data);

    const dlen = this.bytes[5];
    if (dlen === undefined || this.bytes.length < COMMAND_HEADER_SIZE + dlen) return ok(undefined);
    const end = COMMAND_HEADER_SIZE + dlen;
    const packet = this.bytes.splice(0, end);
    if (packet[0] !== SOP1 || dlen < 1 || checksum(packet, 2, end - 1) !== packet[end - 1]) {
      throw new Error('Invalid command sent to FakeTransport');
    }
    const command: FakeCommand = {
      sop2: packet[1]!, did: packet[2]!, cid: packet[3]!, seq: packet[4]!,
      data: Uint8Array.from(packet.slice(COMMAND_HEADER_SIZE, end - 1)),
    };
    this.commands.push(command);
    const scripted = this.options.respond?.(command);
    if (command.sop2 === SOP2_RESPONSE && scripted !== null) this.reply(command, scripted);
    return ok(undefined);
  }

  async subscribe(_service: string, characteristic: string, onData: (data: Uint8Array) => void) {
    if (!this.deviceId) return err({ kind: 'not-connected' } as const);
    if (characteristic === RESPONSE_CHARACTERISTIC) this.notify = onData;
    return ok(() => {
      if (this.notify === onData) this.notify = undefined;
    });
  }

  async requestMtu(mtu: number) {
    this.mtu = mtu;
    return ok(mtu);
  }

  onStateChange(cb: (state: TransportState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  inject(packet: Uint8Array, delayMs = 0): void {
    const epoch = this.epoch;
    const deliver = () => {
      if (this.epoch === epoch) this.notify?.(packet);
    };
    if (delayMs > 0) this.schedule(deliver, delayMs);
    else deliver();
  }

  private reply(command: FakeCommand, scripted?: FakeReply): void {
    const payload = scripted?.data ?? this.defaultPayload(command);
    const packet = new Uint8Array(INCOMING_HEADER_SIZE + (payload?.length ?? 0) + 1);
    packet.set([SOP1, SOP2_RESPONSE, scripted?.mrsp ?? MRSP.OK, command.seq, (payload?.length ?? 0) + 1]);
    if (payload) packet.set(payload, INCOMING_HEADER_SIZE);
    packet[packet.length - 1] = checksum(packet, 2, packet.length - 1);
    this.inject(packet, scripted?.delayMs);
  }

  private defaultPayload({ did, cid }: FakeCommand): Uint8Array | undefined {
    // BB-533B probe fixtures (.agent/journal/2026-12-09-phase0-ble-probe.md).
    if (did === DID_CORE && cid === CID_GET_VERSIONS) return Uint8Array.of(1, 30, 1, 4, 69, 72, 0, 6);
    if (did === DID_CORE && cid === CID_GET_POWER_STATE) return Uint8Array.of(1, 4, 1, 114, 0, 95, 0, 1);
    if (did === DID_SPHERO && cid === CID_GET_PERSISTENT_OPTIONS) return Uint8Array.of(0, 0, 0, 0);
  }

  private schedule(callback: () => void, delayMs: number): void {
    if (this.options.schedule) this.options.schedule(callback, delayMs);
    else setTimeout(callback, delayMs);
  }

  private emit(state: TransportState): void {
    for (const listener of this.listeners) listener(state);
  }
}
