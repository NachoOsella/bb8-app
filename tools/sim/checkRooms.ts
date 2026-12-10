import { BaselineMapper } from '../../app/src/brain/map/BaselineMapper';
import { decodeRoomMap, encodeRoomMap, type RoomMap } from '../../app/src/brain/map/roomMap';
import type { Room, TruthData } from '../../app/src/sim/types';
import { WORLDS } from '../../app/src/sim/worlds';
import { computeMetrics } from '../replay/metrics';
import { wallCoverage } from './checkAutonomy';
import { simulateSession } from './session';

// Doc 13 Phase 7 acceptance, in the simulator: two sessions on different days make one coherent map.
const DAY_MS = 86_400_000;
const SESSION_MS = 4 * 60_000;
const ROOMS = [WORLDS['box-center'], WORLDS['l-shape'], WORLDS.cluttered];
// How far off a person might set BB-8 down on day 2. Reported, not gated: the map has no way to notice.
const PLACEMENT_ERROR = { dx: 0.02, dy: -0.02, headingDeg: 2 };
const PRECISION_SLACK = 0.05;

type Score = { coverage: number; precision: number };

export function checkRooms(): void {
  console.log(`Phase 7: save a ${SESSION_MS / 60_000}-minute Explore map (seed 1), load it a day later from home, ` +
    'explore again (seed 2), and score the combined map in day 1\'s frame.');
  console.log('  room           day 1 cov/prec    day 2 alone       combined          coherent   combined, home 2 cm/2° off');
  let coherent = 0;
  for (const room of ROOMS) {
    const firstMapper = new BaselineMapper();
    const { truth } = simulateSession(room, 1, SESSION_MS, false, { behavior: 'explore', mapper: firstMapper });
    const saved = encodeRoomMap(firstMapper.grid, { roomId: 'sim', name: room.name, createdAtMs: 0, savedAtMs: 0 });
    // Through JSON and raw bytes, as the phone stores it.
    const file: RoomMap = { meta: JSON.parse(JSON.stringify(saved.meta)), cells: new Int8Array(saved.cells.slice().buffer) };
    const loaded = () => decodeRoomMap(file, { nowMs: DAY_MS });

    const combinedMapper = new BaselineMapper(undefined, loaded());
    simulateSession(room, 2, SESSION_MS, false, { behavior: 'explore', mapper: combinedMapper });
    const aloneMapper = new BaselineMapper();
    simulateSession(room, 2, SESSION_MS, false, { behavior: 'explore', mapper: aloneMapper });
    const offMapper = new BaselineMapper(undefined, loaded());
    const { dx, dy, headingDeg } = PLACEMENT_ERROR;
    const offRoom: Room = { ...room, home: { x: room.home.x + dx, y: room.home.y + dy, headingDeg: room.home.headingDeg + headingDeg } };
    simulateSession(offRoom, 2, SESSION_MS, false, { behavior: 'explore', mapper: offMapper });

    const day1 = score(firstMapper, truth);
    const alone = score(aloneMapper, truth);
    const combined = score(combinedMapper, truth);
    const off = score(offMapper, truth);
    // Coherent: loading keeps what day 1 knew, and day 2's walls land on day 1's walls.
    const ok = combined.coverage >= day1.coverage &&
      combined.precision >= Math.min(day1.precision, alone.precision) - PRECISION_SLACK;
    if (ok) coherent++;
    console.log(`  ${room.name.padEnd(14)} ${fmt(day1)}   ${fmt(alone)}   ${fmt(combined)}   ${(ok ? 'yes' : 'NO').padEnd(8)}   ${fmt(off)}`);
  }
  console.log(`  Coherent: combined coverage at least day 1's, precision within ${PRECISION_SLACK} of the lower day. ` +
    `Gate ${coherent === ROOMS.length ? 'MET' : 'NOT MET'} (${coherent}/${ROOMS.length}).`);
}

function score(mapper: BaselineMapper, truth: TruthData): Score {
  const { covered, surface } = wallCoverage(truth.grid, mapper);
  const { occupancyPrecision } = computeMetrics(mapper.grid.exportSnapshot(), [], truth);
  return { coverage: covered / surface, precision: occupancyPrecision ?? 0 };
}

function fmt({ coverage, precision }: Score): string {
  return `${(coverage * 100).toFixed(1).padStart(5)}% / ${precision.toFixed(3)}`;
}
