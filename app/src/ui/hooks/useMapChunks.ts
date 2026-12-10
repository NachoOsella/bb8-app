import { useEffect, useState } from 'react';
import { CHUNK_SIZE, type ChunkKey, type ChunkSnapshot, type LiveMapDelta } from '../../runtime';
import { useRuntime } from './useRuntime';

type MapChunks = {
  /** Side of one chunk, in meters. */
  side: number;
  chunks: ReadonlyMap<ChunkKey, ChunkSnapshot>;
};

/** The whole occupancy grid, kept up to date. A chunk keeps its identity until its cells change. */
export function useMapChunks(): MapChunks {
  const runtime = useRuntime();
  const [map, setMap] = useState<MapChunks>({ side: 1, chunks: new Map() });

  useEffect(() => {
    let seq = -1;
    let chunks = new Map<ChunkKey, ChunkSnapshot>();

    const apply = (delta: LiveMapDelta) => {
      seq = delta.seq;
      chunks = new Map(delta.fullRefresh ? [] : chunks);
      for (const chunk of delta.chunks) {
        const cached = chunks.get(chunk.key);
        if (!cached || chunk.revision > cached.revision) chunks.set(chunk.key, chunk);
      }
      setMap({ side: CHUNK_SIZE * delta.res, chunks });
    };

    const update = () => {
      const delta = runtime.getSnapshot().mapDelta;
      if (!delta || delta.seq <= seq) return;
      const missedOne = !delta.fullRefresh && delta.seq > seq + 1;
      apply(missedOne ? runtime.getFullMapSnapshot() ?? delta : delta);
    };

    const everything = runtime.getFullMapSnapshot();
    if (everything) apply(everything);
    return runtime.subscribe(update);
  }, [runtime]);

  return map;
}
