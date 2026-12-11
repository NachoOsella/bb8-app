import { isRoomId, parseRoomMapMeta, type RoomMap } from '../brain/map/roomMap';

export type RoomSummary = Readonly<{
  id: string;
  name: string;
  createdAtMs: number;
  savedAtMs: number;
  widthM: number;
  heightM: number;
}>;

/** Saved room maps (doc 07 §10, ADR-026): `Paths.document/maps/<roomId>/` holds `meta.json` and `grid.bin`. */
export interface RoomStorage {
  listRooms(): Promise<readonly RoomSummary[]>;
  saveRoom(map: RoomMap): Promise<void>;
  loadRoom(roomId: string): Promise<RoomMap>;
  deleteRoom(roomId: string): void;
}

const META = 'meta.json';
const GRID = 'grid.bin';

export function summarizeRoom(map: RoomMap): RoomSummary {
  const { roomId, name, createdAtMs, savedAtMs, width, height, res } = map.meta;
  return { id: roomId, name, createdAtMs, savedAtMs, widthM: width * res, heightM: height * res };
}

export function createRoomStorage(): RoomStorage {
  const { Directory, File, Paths }: typeof import('expo-file-system') = require('expo-file-system');
  const root = new Directory(Paths.document, 'maps');

  function folder(roomId: string) {
    if (!isRoomId(roomId)) throw new Error('Invalid room id');
    return new Directory(root, roomId);
  }

  async function readMeta(dir: InstanceType<typeof Directory>) {
    const file = new File(dir, META);
    if (!file.exists) return null;
    try {
      return parseRoomMapMeta(JSON.parse(await file.text()));
    } catch {
      return null;
    }
  }

  return {
    async listRooms() {
      if (!root.exists) return [];
      const rooms: RoomSummary[] = [];
      for (const entry of root.list()) {
        if (!(entry instanceof Directory) || !isRoomId(entry.name)) continue;
        const meta = await readMeta(entry);
        // A folder without readable metadata is a save that never finished; it is not listed.
        if (meta && meta.roomId === entry.name) rooms.push(summarizeRoom({ meta, cells: new Int8Array(0) }));
      }
      return rooms.sort((a, b) => b.savedAtMs - a.savedAtMs || a.name.localeCompare(b.name));
    },
    async saveRoom({ meta, cells }) {
      const dir = folder(meta.roomId);
      dir.create({ intermediates: true, idempotent: true });
      // Metadata goes last and carries the grid's checksum, so a save cut short is refused on load.
      const grid = new File(dir, GRID);
      if (!grid.exists) grid.create();
      await grid.write(new Uint8Array(cells.buffer, cells.byteOffset, cells.byteLength));
      const metaFile = new File(dir, META);
      if (!metaFile.exists) metaFile.create();
      await metaFile.write(JSON.stringify(meta));
    },
    async loadRoom(roomId) {
      const dir = folder(roomId);
      const meta = await readMeta(dir);
      const grid = new File(dir, GRID);
      if (!meta || !grid.exists) throw new Error('Room not found');
      const bytes = await grid.bytes();
      return { meta, cells: new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    },
    deleteRoom(roomId) {
      const dir = folder(roomId);
      if (dir.exists) dir.delete();
    },
  };
}
