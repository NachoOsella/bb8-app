import { err, ok, type Result } from './result';

// RFC 4648 standard alphabet with '=' padding. Pure TypeScript (no atob/Buffer in Hermes/brain code).
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;

export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += ALPHABET[n >>> 18]! + ALPHABET[(n >>> 12) & 63]! + ALPHABET[(n >>> 6) & 63]! + ALPHABET[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += ALPHABET[n >>> 18]! + ALPHABET[(n >>> 12) & 63]! + '==';
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += ALPHABET[n >>> 18]! + ALPHABET[(n >>> 12) & 63]! + ALPHABET[(n >>> 6) & 63]! + '=';
  }
  return out;
}

/** Strict decode: ignores ASCII whitespace, requires correct length and padding. */
export function base64Decode(text: string): Result<Uint8Array, string> {
  const clean = text.replace(/[\t\n\r ]/g, '');
  if (clean.length % 4 !== 0) return err('base64 length is not a multiple of 4');
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  const outLength = (clean.length / 4) * 3 - padding;
  const out = new Uint8Array(outLength);
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const code = clean.charCodeAt(i + k);
      const isPad = code === 61 && i + k >= clean.length - padding;
      const value = isPad ? 0 : code < 128 ? DECODE[code]! : -1;
      if (value < 0) return err(`invalid base64 character at ${i + k}`);
      n = (n << 6) | value;
    }
    if (o < outLength) out[o++] = (n >>> 16) & 255;
    if (o < outLength) out[o++] = (n >>> 8) & 255;
    if (o < outLength) out[o++] = n & 255;
  }
  return ok(out);
}
