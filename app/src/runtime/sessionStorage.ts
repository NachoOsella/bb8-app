import type { SessionWriter } from '../recorder/Recorder';
import type { SessionStats, SessionSummary } from '../recorder/schema';
import { isSessionStats, parseSessionStats } from '../recorder/stats';

export interface SessionStorage {
  create(startedAtMs: number): { name: string; writer: SessionWriter };
  listSessions(): Promise<readonly SessionSummary[]>;
  shareSession(name: string): Promise<void>;
  deleteSession(name: string): void;
}

const METADATA_BYTES = 4096;
const MAX_PARSE_BYTES = 20 * 1024 * 1024;
const SESSION_NAME = /^\d{8}-\d{6}-manual(?:-\d+)?\.ndjson$/;
const STATS_CACHE_FILE = 'stats-cache.json';

type StatsCacheEntry = { bytes: number; stats: SessionStats };
type StatsCache = Record<string, StatsCacheEntry>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readObject(line: string | undefined): Record<string, unknown> | null {
  if (!line) return null;
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function createSessionStorage(): SessionStorage {
  const { Directory, File, FileMode, Paths }: typeof import('expo-file-system') = require('expo-file-system');
  const sharing: typeof import('expo-sharing') = require('expo-sharing');
  const directory = new Directory(Paths.document, 'recordings');

  function fileFor(name: string) {
    if (!SESSION_NAME.test(name)) throw new Error('Invalid recording name');
    return new File(directory, name);
  }

  function cacheFile() {
    return new File(directory, STATS_CACHE_FILE);
  }

  async function readCache(): Promise<StatsCache> {
    const file = cacheFile();
    if (!file.exists || file.size === 0) return {};
    const handle = file.open(FileMode.ReadOnly);
    try {
      const text = new TextDecoder().decode(await handle.readBytes(file.size));
      const parsed: unknown = JSON.parse(text);
      if (!isObject(parsed)) return {};
      const valid: StatsCache = {};
      for (const [name, entry] of Object.entries(parsed)) {
        if (isObject(entry) && typeof entry.bytes === 'number' && isSessionStats(entry.stats)) {
          valid[name] = { bytes: entry.bytes, stats: entry.stats };
        }
      }
      return valid;
    } catch {
      return {};
    } finally {
      handle.close();
    }
  }

  function writeCache(cache: StatsCache): void {
    try {
      const file = cacheFile();
      if (!file.exists) file.create();
      file.write(JSON.stringify(cache));
    } catch {
      // Cache persistence is best-effort; stats can always be recomputed from NDJSON.
    }
  }

  async function summarize(
    file: InstanceType<typeof File>,
    cache: StatsCache,
  ): Promise<{ summary: SessionSummary; cacheDirty: boolean }> {
    const bytes = file.size;
    let header: Record<string, unknown> | null = null;
    let footer: Record<string, unknown> | null = null;
    let stats: SessionStats | null = null;
    let cacheDirty = false;
    if (bytes > 0) {
      const handle = file.open(FileMode.ReadOnly);
      try {
        const decoder = new TextDecoder();
        const head = decoder.decode(await handle.readBytes(Math.min(bytes, METADATA_BYTES)));
        header = readObject(head.split('\n', 1)[0]);
        handle.offset = Math.max(0, bytes - METADATA_BYTES);
        const tail = decoder.decode(await handle.readBytes(Math.min(bytes, METADATA_BYTES)));
        footer = readObject(tail.trimEnd().split('\n').at(-1));

        if (footer?.k === 'footer' && isSessionStats(footer.stats)) {
          stats = footer.stats;
        } else if (cache[file.name]?.bytes === bytes) {
          stats = cache[file.name]!.stats;
        } else if (bytes <= MAX_PARSE_BYTES) {
          handle.offset = 0;
          const fullText = decoder.decode(await handle.readBytes(bytes));
          stats = parseSessionStats(fullText);
          if (stats) {
            cache[file.name] = { bytes, stats };
            cacheDirty = true;
          }
        }
      } finally {
        handle.close();
      }
    }
    return {
      summary: {
        name: file.name,
        label: header?.k === 'header' && typeof header.label === 'string' ? header.label : null,
        startedAtMs: typeof header?.startedAtMs === 'number' ? header.startedAtMs : file.creationTime,
        durationMs: footer?.k === 'footer' && typeof footer.t === 'number' ? footer.t : (stats?.durationMs ?? null),
        eventCount: footer?.k === 'footer' && typeof footer.eventCount === 'number' ? footer.eventCount : null,
        bytes,
        stats,
      },
      cacheDirty,
    };
  }

  return {
    create(startedAtMs) {
      if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
      const timestamp = new Date(startedAtMs).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
      const stem = `${timestamp}-manual`;
      let name = `${stem}.ndjson`;
      let file = fileFor(name);
      for (let suffix = 2; file.exists; suffix++) {
        name = `${stem}-${suffix}.ndjson`;
        file = fileFor(name);
      }
      file.create();
      const handle = file.open(FileMode.WriteOnly);
      return { name, writer: { writeBytes: bytes => handle.writeBytes(bytes), close: () => handle.close() } };
    },
    async listSessions() {
      if (!directory.exists) return [];
      const files = directory.list().filter((entry): entry is InstanceType<typeof File> =>
        entry instanceof File && SESSION_NAME.test(entry.name));
      const cache = await readCache();
      const present = new Set(files.map(file => file.name));
      let cacheDirty = false;
      for (const cachedName of Object.keys(cache)) {
        if (!present.has(cachedName)) {
          delete cache[cachedName];
          cacheDirty = true;
        }
      }
      const sessions: SessionSummary[] = [];
      for (const file of files) {
        const result = await summarize(file, cache);
        sessions.push(result.summary);
        if (result.cacheDirty) cacheDirty = true;
      }
      if (cacheDirty) writeCache(cache);
      return sessions.sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0) || b.name.localeCompare(a.name));
    },
    async shareSession(name) {
      const file = fileFor(name);
      if (!file.exists) throw new Error('Recording not found');
      if (!await sharing.isAvailableAsync()) throw new Error('Sharing is unavailable on this device');
      await sharing.shareAsync(file.uri, { mimeType: 'application/x-ndjson' });
    },
    deleteSession(name) {
      const file = fileFor(name);
      if (file.exists) file.delete();
    },
  };
}
