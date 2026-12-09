import { expect, test } from 'bun:test';
import { PacketCollector, type AsyncPacket, type CollectorDiagnostic, type ResponsePacket } from './collector';

test('collects fragmented and coalesced packets and recovers from wake noise and corrupt frames', () => {
  const packets: (ResponsePacket | AsyncPacket)[] = [];
  const diagnostics: CollectorDiagnostic[] = [];
  const collector = new PacketCollector(packet => packets.push(packet), event => diagnostics.push(event));

  collector.push(Uint8Array.of(0x75, 0x3e, 0xff, 0xff, 0x00));
  expect(packets).toEqual([]);
  collector.push(Uint8Array.of(0x02, 0x01, 0xfc, 0xff, 0xfe, 0x05, 0x00, 0x01, 0xf9));
  expect(packets).toEqual([
    { kind: 'response', mrsp: 0, seq: 2, data: Uint8Array.of() },
    { kind: 'async', id: 5, data: Uint8Array.of() },
  ]);

  collector.push(Uint8Array.of(
    0xff, 0xff, 0x00, 0x03, 0x01, 0x00, // Invalid checksum.
    0xff, 0xfe, 0x05, 0xff, 0xff, // Invalid async DLEN also looks like an SOP.
    0xff, 0xff, 0x00, 0x04, 0x01, 0xfa,
  ));
  expect(diagnostics).toEqual([
    { kind: 'checksum', expected: 0xfb, actual: 0 },
    { kind: 'invalid-dlen', dlen: 65535 },
  ]);
  expect(packets.slice(2)).toEqual([{ kind: 'response', mrsp: 0, seq: 4, data: Uint8Array.of() }]);
});
