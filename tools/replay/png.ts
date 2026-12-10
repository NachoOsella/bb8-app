import { crc32, deflateSync } from 'node:zlib';
import { CHUNK_SIZE, type MapSnapshot } from '../../app/src/brain/map/ChunkedGrid';
import { quantizedToRgba } from '../../app/src/shared/mapPalette';

export function mapPng(snapshot: MapSnapshot): Uint8Array {
  const chunks = snapshot.chunks.map(chunk => {
    const [cx, cy] = chunk.key.split(',').map(Number) as [number, number];
    return { cx, cy, data: chunk.data };
  });
  let minX = 0, minY = 0, maxX = 0, maxY = 0;
  for (const { cx, cy } of chunks) {
    minX = Math.min(minX, cx * CHUNK_SIZE);
    minY = Math.min(minY, cy * CHUNK_SIZE);
    maxX = Math.max(maxX, (cx + 1) * CHUNK_SIZE - 1);
    maxY = Math.max(maxY, (cy + 1) * CHUNK_SIZE - 1);
  }
  const width = maxX - minX + 1;
  const height = maxY - minY + 1;
  const stride = 1 + width * 4;
  const image = Buffer.alloc(stride * height);
  const unknown = quantizedToRgba(0);
  for (let row = 0; row < height; row++) {
    for (let i = row * stride + 1; i < (row + 1) * stride; i += 4) image.set(unknown, i);
  }
  for (const { cx, cy, data } of chunks) {
    for (let i = 0; i < data.length; i++) {
      const x = cx * CHUNK_SIZE + i % CHUNK_SIZE - minX;
      const row = maxY - (cy * CHUNK_SIZE + Math.floor(i / CHUNK_SIZE));
      image.set(quantizedToRgba(data[i]!), row * stride + 1 + x * 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8 bits per channel
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(image)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(kind: string, data: Uint8Array): Uint8Array {
  const type = Buffer.from(kind);
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  result.set(type, 4);
  result.set(data, 8);
  result.writeUInt32BE(crc32(result.subarray(4, 8 + data.length)), 8 + data.length);
  return result;
}
