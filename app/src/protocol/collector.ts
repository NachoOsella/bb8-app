import { INCOMING_HEADER_SIZE, MAX_COLLECTOR_BUFFER, MAX_DLEN, SOP1, SOP2_ASYNC, SOP2_RESPONSE } from './constants';
import { checksum } from './packet';

export type ResponsePacket = { kind: 'response'; mrsp: number; seq: number; data: Uint8Array };
export type AsyncPacket = { kind: 'async'; id: number; data: Uint8Array };
export type CollectorDiagnostic =
  | { kind: 'invalid-dlen'; dlen: number }
  | { kind: 'checksum'; expected: number; actual: number };

export class PacketCollector {
  private readonly buffer = new Uint8Array(MAX_COLLECTOR_BUFFER);
  private length = 0;
  private recovering = false;

  constructor(
    private readonly onPacket: (packet: ResponsePacket | AsyncPacket) => void,
    private readonly onDiagnostic?: (event: CollectorDiagnostic) => void,
  ) {}

  push(fragment: Uint8Array): void {
    // Parse arbitrarily large notifications in bounded chunks instead of dropping their tail.
    const buffer = this.buffer;
    for (let offset = 0; offset < fragment.length;) {
      if (this.length === buffer.length) {
        // Buffer is full with an incomplete/stalled frame; reset to stay bounded and avoid stalling.
        this.length = 0;
        this.recovering = true;
      }
      const count = Math.min(buffer.length - this.length, fragment.length - offset);
      buffer.set(count === fragment.length ? fragment : fragment.subarray(offset, offset + count), this.length);
      offset += count;
      this.length += count;
      this.drain();
    }
  }

  private drain(): void {
    const buffer = this.buffer;
    let start = 0;
    let noCompleteFrame = false;
    while (start < this.length) {
      if (buffer[start] !== SOP1) {
        start++;
        continue;
      }
      if (start + 1 === this.length) break;
      const sop2 = buffer[start + 1];
      if (sop2 !== SOP2_RESPONSE && sop2 !== SOP2_ASYNC) {
        this.recovering = true;
        start++;
        continue;
      }
      const dataStart = start + INCOMING_HEADER_SIZE;
      if (dataStart > this.length) break;
      const dlen = this.dlenAt(start);
      if (dlen < 1 || dlen > MAX_DLEN) {
        this.onDiagnostic?.({ kind: 'invalid-dlen', dlen });
        this.recovering = true;
        const next = noCompleteFrame ? -1 : this.findCompleteFrame(start + 1);
        if (next < 0) noCompleteFrame = true;
        start = next < 0 ? start + 1 : next;
        continue;
      }

      const end = dataStart + dlen;
      if (end > this.length) {
        // A corrupt header may contain another SOP. Prefer a complete, valid frame
        // over waiting on a plausible length while already out of sync.
        const next = this.recovering && !noCompleteFrame ? this.findCompleteFrame(start + 1) : -1;
        if (next < 0) {
          if (this.recovering) noCompleteFrame = true;
          break;
        }
        start = next;
        continue;
      }
      const actual = buffer[end - 1]!;
      const expected = checksum(buffer, start + 2, end - 1);
      if (actual !== expected) {
        this.onDiagnostic?.({ kind: 'checksum', expected, actual });
        this.recovering = true;
        start++;
        continue;
      }
      this.recovering = false;
      const data = buffer.slice(dataStart, end - 1);
      const code = buffer[start + 2]!;
      this.onPacket(sop2 === SOP2_RESPONSE
        ? { kind: 'response', mrsp: code, seq: buffer[start + 3]!, data }
        : { kind: 'async', id: code, data });
      start = end;
    }
    if (start > 0) {
      this.length = this.length - start;
      if (this.length !== 0) buffer.copyWithin(0, start, start + this.length);
    }
  }

  private dlenAt(start: number): number {
    const low = this.buffer[start + 4]!;
    return this.buffer[start + 1] === SOP2_ASYNC ? (this.buffer[start + 3]! << 8) | low : low;
  }

  private findCompleteFrame(from: number): number {
    const buffer = this.buffer;
    for (let start = from; start + INCOMING_HEADER_SIZE < this.length; start++) {
      const sop2 = buffer[start + 1];
      if (buffer[start] !== SOP1 || (sop2 !== SOP2_RESPONSE && sop2 !== SOP2_ASYNC)) continue;
      const dlen = this.dlenAt(start);
      if (dlen < 1 || dlen > MAX_DLEN) continue;
      const end = start + INCOMING_HEADER_SIZE + dlen;
      if (end <= this.length && buffer[end - 1] === checksum(buffer, start + 2, end - 1)) return start;
    }
    return -1;
  }
}
