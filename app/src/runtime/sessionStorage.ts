import type { SessionWriter } from '../recorder/Recorder';
import type { SessionSummary } from '../recorder/schema';

export interface SessionStorage {
  create(startedAtMs: number): { name: string; writer: SessionWriter };
  listSessions(): Promise<readonly SessionSummary[]>;
  shareSession(name: string): Promise<void>;
  deleteSession(name: string): void;
}

const METADATA_BYTES = 4096;
const SESSION_NAME = /^\d{8}-\d{6}-manual(?:-\d+)?\.ndjson$/;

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

  async function summarize(file: InstanceType<typeof File>): Promise<SessionSummary> {
    const bytes = file.size;
    let header: Record<string, unknown> | null = null;
    let footer: Record<string, unknown> | null = null;
    if (bytes > 0) {
      const handle = file.open(FileMode.ReadOnly);
      try {
        const decoder = new TextDecoder();
        const head = decoder.decode(await handle.readBytes(Math.min(bytes, METADATA_BYTES)));
        header = readObject(head.split('\n', 1)[0]);
        handle.offset = Math.max(0, bytes - METADATA_BYTES);
        const tail = decoder.decode(await handle.readBytes(Math.min(bytes, METADATA_BYTES)));
        footer = readObject(tail.trimEnd().split('\n').at(-1));
      } finally {
        handle.close();
      }
    }
    return {
      name: file.name,
      label: header?.k === 'header' && typeof header.label === 'string' ? header.label : null,
      startedAtMs: typeof header?.startedAtMs === 'number' ? header.startedAtMs : file.creationTime,
      durationMs: footer?.k === 'footer' && typeof footer.t === 'number' ? footer.t : null,
      eventCount: footer?.k === 'footer' && typeof footer.eventCount === 'number' ? footer.eventCount : null,
      bytes,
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
      const sessions: SessionSummary[] = [];
      for (const file of files) sessions.push(await summarize(file));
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
