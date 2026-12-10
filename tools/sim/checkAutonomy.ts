import { BaselineMapper } from '../../app/src/brain/map/BaselineMapper';
import { MAP_PARAMS, type Point } from '../../app/src/brain/map/params';
import { PLANNING_PARAMS } from '../../app/src/brain/planning';
import { wrapDeg } from '../../app/src/shared/angles';
import { LOG_ODDS_SCALE } from '../../app/src/shared/mapPalette';
import { RoomGeometry, roomInMapFrame } from '../../app/src/sim/geometry';
import type { Room, SimNoiseParams, TruthGrid } from '../../app/src/sim/types';
import { WORLDS } from '../../app/src/sim/worlds';
import { replay, snapshotJson } from '../replay/run';
import { simulateSession } from './session';

const EXPLORE_LIMIT_MS = 15 * 60_000;
const EXPLORE_WORLDS = [WORLDS['empty-3x3'], WORLDS['box-center'], WORLDS['l-shape'], WORLDS.corridor, WORLDS.cluttered];
const GOTO_SEEDS = 100;
const CHAIR_LIMIT_MS = 30_000;
const CHAIR_LEG: Room = {
  ...WORLDS['empty-3x3'], name: 'chair-leg', home: { x: 1.5, y: 1.5, headingDeg: 0 },
  obstacles: [{ type: 'circle', x: 1.5, y: 1.8, r: 0.05 }],
};

type Simulation = ReturnType<typeof simulateSession>;
type Contacts = { hardware: number; known: number; soft: number };

export function checkAutonomy(): void {
  console.log('Phase 6: Doc 08 §7 simulator acceptance, baseline mapper and default simulator noise.');
  console.log('Explore: seed 1, 900 s cap, target ≥90% of solid surface cells within one cell of mapped occupancy.');
  const exploreContacts: Contacts = { hardware: 0, known: 0, soft: 0 };
  let coveredRooms = 0;
  for (const room of EXPLORE_WORLDS) {
    const mapper = new BaselineMapper();
    const session = simulateSession(room, 1, EXPLORE_LIMIT_MS, false, { behavior: 'explore', mapper });
    const { t, x, y } = session.truth.trajectory.at(-1)!;
    const { covered, surface } = wallCoverage(session.truth.grid, mapper);
    const fraction = covered / surface;
    if (fraction >= 0.90 && t < EXPLORE_LIMIT_MS) coveredRooms++;
    const returned = session.lines.some(line => line.k === 'reanchor' && line.source === 'returnHome');
    const enteredReturnHome = session.lines.some(line => line.k === 'behavior' && line.name === 'returnHome');
    const dockingHits = countContacts(session.lines, mode => mode === 'returnHome').hardware;
    const peakFrontiers = session.lines.reduce((max, line) => line.k === 'brain' ? Math.max(max, line.frontiers?.length ?? 0) : max, 0);
    let free = 0;
    mapper.grid.forEachChunk((_cx, _cy, _revision, cells) => {
      for (const q of cells) if (q / LOG_ODDS_SCALE < PLANNING_PARAMS.tauFree) free++;
    });
    addContacts(exploreContacts, countContacts(session.lines, mode => mode === 'explore' || mode.startsWith('WallFollow:')));
    console.log(`  ${room.name}: ${covered}/${surface} (${percent(fraction)}) in ${(t / 1000).toFixed(1)} s; ` +
      `ReturnHome ${returned ? 'reanchored' : enteredReturnHome ? 'did not reanchor' : 'not entered'}, ` +
      `${dockingHits} docking hits, true home error ${Math.hypot(x, y).toFixed(3)} m; ` +
      `peak frontiers ${peakFrontiers}, final confirmed free cells ${free}.`);
  }
  console.log(`  Explore coverage gate: ${coveredRooms}/${EXPLORE_WORLDS.length} rooms met both thresholds.`);

  const goTo = checkGoTo();
  console.log(`GoTo: box-center with a pre-mapped box surface, target (2.5, 2.5) m beyond the box, seeds 1–${GOTO_SEEDS}.`);
  console.log(`  ${goTo.arrivals}/${GOTO_SEEDS} (${percent(goTo.arrivals / GOTO_SEEDS)}) stopped within 0.15 m of target in truth ` +
    `(${goTo.controllerSuccesses} reported success); median true error ${goTo.medianError.toFixed(3)} m, maximum ${goTo.maxError.toFixed(3)} m. ` +
    `Gate ${goTo.arrivals >= 95 ? 'MET' : 'NOT MET'}.`);
  console.log(`  Seed 1 true error: ${goTo.seedOneError.toFixed(3)} m vs ${goTo.zeroScaleError.toFixed(3)} m ` +
    'with only locator scale error disabled.');

  const chair = chairLegExit(simulateSession(CHAIR_LEG, 1, CHAIR_LIMIT_MS, false, { behavior: 'explore' }));
  console.log(`WallFollow: 0.05 m chair-leg radius, seed 1. ` +
    (chair ? `Resumed Explore in ${chair.seconds.toFixed(1)} s after ${chair.contacts} additional contacts; ` +
      `final contact-free arc ${chair.odomTravel.toFixed(4)} m odometry (${chair.trueTravel.toFixed(4)} m truth), ` +
      `${chair.turnDeg.toFixed(0)}° commanded turn. Gate ${chair.passed ? 'MET (behavior odometry)' : 'NOT MET'}.`
      : 'Did not complete a measurable WallFollow episode. Gate NOT MET.'));

  console.log('Known obstacles: hardware hits with projected contact in a cell already above tauOcc before mapping; doc 08 gives no numeric cap.');
  console.log(`  Explore (including WallFollow, excluding docking): ${contactSummary(exploreContacts)}.`);
  console.log(`  GoTo: ${contactSummary(goTo.contacts)}.`);
}

export function checkAutonomySmoke(): void {
  const exploreMapper = new BaselineMapper();
  const explore = simulateSession(CHAIR_LEG, 1, 10_000, true, { behavior: 'explore', mapper: exploreMapper });
  const exploreDecoded = replay(explore.lines, { mapper: 'baseline' });
  const exploreRx = replay(explore.lines, { mapper: 'baseline', fromRx: true });
  if (!chairLegExit(explore)?.passed ||
      !exploreDecoded.frames.some(line => line.k === 'frame' && (line.frontiers?.length || line.plannedRoute?.length)) ||
      exploreRx.rxErrors || JSON.stringify(exploreDecoded.frames) !== JSON.stringify(exploreRx.frames) ||
      snapshotJson(exploreDecoded.snapshot) !== snapshotJson(exploreMapper.grid.exportSnapshot())) {
    throw new Error('Autonomy explore smoke check failed (chair-leg exit, overlays, or decoded/RX replay)');
  }

  const goToMapper = new BaselineMapper();
  const goTo = simulateSession(WORLDS['empty-3x3'], 1, 15_000, true, {
    behavior: 'goto', target: { x: 0.6, y: 0.6 }, mapper: goToMapper,
  });
  const goToDecoded = replay(goTo.lines, { mapper: 'baseline' });
  const goToRx = replay(goTo.lines, { mapper: 'baseline', fromRx: true });
  const lastFrame = goToDecoded.frames.at(-1);
  if (!goToDecoded.frames.some(line => line.k === 'frame' && line.mode === 'goTo' && line.plannedRoute?.length) ||
      lastFrame?.k !== 'frame' || lastFrame.mode !== 'manual' || lastFrame.plannedRoute || lastFrame.frontiers ||
      goToRx.rxErrors || JSON.stringify(goToDecoded.frames) !== JSON.stringify(goToRx.frames) ||
      snapshotJson(goToDecoded.snapshot) !== snapshotJson(goToMapper.grid.exportSnapshot())) {
    throw new Error('Autonomy GoTo smoke check failed (route overlays, arrival cleanup, or decoded/RX replay)');
  }
  console.log('Passed Phase 6 autonomy smoke check (chair-leg exit, GoTo arrival, navigation frames, decoded/RX parity).');
}

function checkGoTo() {
  const room = WORLDS['box-center'];
  const frame = roomInMapFrame(room);
  const solid = new RoomGeometry(frame).rasterize(MAP_PARAMS.res);
  const empty = new RoomGeometry({ ...frame, obstacles: [] }).rasterize(MAP_PARAMS.res);
  const box = surfaceCells(solid).filter(([i, j]) => empty.cells[j * empty.width + i] === 0);
  const target = { x: 2.5, y: 2.5 };
  const contacts: Contacts = { hardware: 0, known: 0, soft: 0 };
  const errors: number[] = [];
  let controllerSuccesses = 0;
  for (let seed = 1; seed <= GOTO_SEEDS; seed++) {
    const { session, error } = run(seed);
    errors.push(error);
    if (session.lines.some(line => line.k === 'brain' && line.events.some(event =>
      event.kind === 'BehaviorChanged' && event.from === 'GoTo' && event.reason === 'succeeded'))) controllerSuccesses++;
    addContacts(contacts, countContacts(session.lines, mode => mode === 'goTo'));
  }
  const seedOneError = errors[0]!;
  errors.sort((a, b) => a - b);
  return {
    arrivals: errors.filter(error => error < PLANNING_PARAMS.arrivalRadiusM).length, controllerSuccesses, contacts,
    medianError: (errors[GOTO_SEEDS / 2 - 1]! + errors[GOTO_SEEDS / 2]!) / 2, maxError: errors.at(-1)!,
    seedOneError, zeroScaleError: run(1, { scaleError: 0 }).error,
  };

  function run(seed: number, noise?: Partial<SimNoiseParams>) {
    // Only the fixture's obstacle surface is known in advance, not the room's free space.
    const mapper = new BaselineMapper();
    for (const [i, j] of box) mapper.grid.add(i + solid.minI, j + solid.minJ, MAP_PARAMS.lMax);
    const session = simulateSession(room, seed, 30_000, false, { behavior: 'goto', target, mapper, noise });
    const { x, y } = session.truth.trajectory.at(-1)!;
    return { session, error: Math.hypot(target.x - x, target.y - y) };
  }
}

function surfaceCells({ cells, width, height }: TruthGrid): [number, number][] {
  const surface: [number, number][] = [];
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const index = j * width + i;
      if (cells[index] === 1 && ((i > 0 && cells[index - 1] === 0) || (i + 1 < width && cells[index + 1] === 0) ||
          (j > 0 && cells[index - width] === 0) || (j + 1 < height && cells[index + width] === 0))) surface.push([i, j]);
    }
  }
  return surface;
}

export function wallCoverage(truth: TruthGrid, { grid, params }: BaselineMapper) {
  const surface = surfaceCells(truth);
  const covered = surface.filter(([i, j]) => {
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        if (grid.get(i + truth.minI + di, j + truth.minJ + dj) > params.tauOcc) return true;
      }
    }
    return false;
  });
  return { covered: covered.length, surface: surface.length };
}

function countContacts(lines: Simulation['lines'], include: (mode: string) => boolean): Contacts {
  const contacts: Contacts = { hardware: 0, known: 0, soft: 0 };
  let mode = 'manual';
  for (const line of lines) {
    if (line.k === 'behavior') mode = line.name;
    if (line.k !== 'brain' || !include(mode)) continue;
    for (const event of line.events) {
      if (event.kind === 'SimContact') {
        contacts.hardware++;
        if (event.known) contacts.known++;
      }
      if (event.kind === 'SoftCollision') contacts.soft++;
    }
  }
  return contacts;
}

function addContacts(total: Contacts, contacts: Contacts): void {
  total.hardware += contacts.hardware;
  total.known += contacts.known;
  total.soft += contacts.soft;
}

function contactSummary({ hardware, known, soft }: Contacts): string {
  return `${known}/${hardware} hardware hits on known cells (${soft} additional soft contacts)`;
}

function chairLegExit({ lines, truth }: Simulation) {
  const entered = lines.find(line => line.k === 'behavior' && line.name.startsWith('WallFollow:'));
  const resumed = entered && lines.find(line => line.t > entered.t && line.k === 'behavior' && line.name === 'explore');
  if (!entered || !resumed || !lines.some(line => line.k === 'collision' && line.t <= entered.t)) return;
  const episode = lines.filter(line => line.t >= entered.t && line.t <= resumed.t);
  const contacts = episode.filter(line => (line.k === 'collision' && line.t > entered.t) ||
    (line.k === 'brain' && line.t > entered.t && line.softCollision));
  const lastContact = contacts.at(-1)?.t ?? entered.t;
  // A rotate after the last touch is the away-turn; the next moving command starts the arc.
  const awayTurn = episode.findLast(line => line.k === 'cmd' && line.kind === 'rotate' && line.t >= lastContact);
  const arc = awayTurn && episode.flatMap(line =>
    line.k === 'cmd' && line.kind === 'roll' && line.t > awayTurn.t && line.t < resumed.t ? [line] : []);
  const arcStart = arc?.[0]?.t;
  if (!arc || arcStart === undefined) return;
  let turnDeg = 0;
  for (let i = 1; i < arc.length; i++) turnDeg += Math.abs(wrapDeg((arc[i]?.heading ?? 0) - (arc[i - 1]?.heading ?? 0)));
  const odometry = episode.flatMap(line => line.k === 'sample' && line.t >= arcStart && line.x != null && line.y != null
    ? [{ x: line.x / 100, y: line.y / 100 }] : []);
  const odomTravel = travel(odometry);
  const trueTravel = travel(truth.trajectory.filter(pose => pose.t >= arcStart && pose.t <= resumed.t));
  const elapsedMs = resumed.t - entered.t;
  return {
    seconds: elapsedMs / 1000, odomTravel, trueTravel, turnDeg, contacts: contacts.length,
    passed: elapsedMs < CHAIR_LIMIT_MS && (odomTravel > 0.40 || turnDeg > 210),
  };
}

function travel(points: readonly Point[]): number {
  let distance = 0;
  for (let i = 1; i < points.length; i++) distance += Math.hypot(points[i]!.x - points[i - 1]!.x, points[i]!.y - points[i - 1]!.y);
  return distance;
}

function percent(fraction: number): string {
  return `${(100 * fraction).toFixed(2)}%`;
}
