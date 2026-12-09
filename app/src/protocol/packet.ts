import { BYTE_MASK, COMMAND_HEADER_SIZE, SOP1, SOP2_NO_RESPONSE, SOP2_RESPONSE } from './constants';

export function checksum(bytes: ArrayLike<number>, start = 0, end = bytes.length): number {
  let sum = 0;
  for (let i = start; i < end; i++) sum += bytes[i]!;
  return BYTE_MASK - (sum & BYTE_MASK);
}

// Low-level encoder; use the typed builders to validate command arguments.
export function buildCommand({ did, cid, seq, data, sop2 = SOP2_RESPONSE }: {
  did: number;
  cid: number;
  seq: number;
  data?: ArrayLike<number>;
  sop2?: typeof SOP2_RESPONSE | typeof SOP2_NO_RESPONSE;
}): Uint8Array {
  const dlen = (data?.length ?? 0) + 1;
  if (dlen > BYTE_MASK) throw new RangeError('Command DLEN exceeds one byte');

  const packet = new Uint8Array(COMMAND_HEADER_SIZE + dlen);
  packet[0] = SOP1;
  packet[1] = sop2;
  packet[2] = did;
  packet[3] = cid;
  packet[4] = seq;
  packet[5] = dlen;
  if (data) packet.set(data, COMMAND_HEADER_SIZE);
  packet[packet.length - 1] = checksum(packet, 2, packet.length - 1);
  return packet;
}
