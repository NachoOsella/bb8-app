import { GeometryHints } from '../../../app/src/brain/autonomy/GeometryHints';
import type { Phase10MapCompleterModel } from '../../../app/src/brain/ml/phase10Index';
import type { Phase10Decide } from '../../../app/src/shared/phase10';
import { wrapRad } from '../../../app/src/shared/angles';
import { CHUNK_SIZE } from '../../../app/src/brain/map/ChunkedGrid';
import { LOG_ODDS_SCALE } from '../../../app/src/shared/mapPalette';
import { loadRewardConfig, runEpisode, type EpisodeView, type EpisodeOptions } from '../rl/env';
import { scenario, type Scenario } from './scenarios';

export const REWARD_VERSION = 3;
const reward = loadRewardConfig();
const clip = (x: number) => Math.max(0, Math.min(1, x));

/** Includes mapped obstacles outside the truth raster as errors. Match coverage's one-cell tolerance. */
function mapQuality({ mapper, truth, coverage }: EpisodeView) {
  const { cells, minI, minJ, width, height } = truth;
  let walls = 0;
  let falseWalls = 0;
  mapper.grid.forEachChunk((cx, cy, _rev, data) => {
    for (let k = 0; k < data.length; k++) {
      if (data[k]! <= mapper.params.tauOcc * LOG_ODDS_SCALE) continue;
      walls++;
      const x = cx * CHUNK_SIZE + k % CHUNK_SIZE - minI;
      const y = cy * CHUNK_SIZE + Math.floor(k / CHUNK_SIZE) - minJ;
      let match = false;
      for (let j = Math.max(0, y - 1); j <= Math.min(y + 1, height - 1) && !match; j++) {
        for (let i = Math.max(0, x - 1); i <= Math.min(x + 1, width - 1); i++) {
          if (cells[j * width + i]) { match = true; break; }
        }
      }
      if (!match) falseWalls++;
    }
  });
  const { covered, surface } = coverage.exactCount();
  return { coverage: covered / Math.max(1, surface), precision: walls ? 1 - falseWalls / walls : 0,
    falseWalls, free: coverage.freeCells() / Math.max(1, coverage.truthFree) };
}

export type Frame = {
  features: number[]; mask: number[]; teacher: number; privileged: number[];
  reward: number; dt: number; done: boolean; success: boolean; metrics: Record<string, number>;
};

export function bestCandidate(features: ArrayLike<number>, mask: ArrayLike<number>) {
  let best = -1;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] && (best < 0 || features[16 + i * 24 + 23]! > features[16 + best * 24 + 23]!)) best = i;
  }
  return best;
}

/** Fast privileged teacher: raycast each heading in simulator truth, checking for unmapped surfaces,
 * early obstruction, pose drift and true remaining battery. Used only to label offline actions. */
function teacher(view: EpisodeView, features: Float32Array, mask: Uint8Array, coverage: number,
  passage?: { x: number; y: number; gap: number }) {
  const { simulator, truth, mapper, batteryRuntimeMs } = view;
  const { x, y, theta } = simulator.truePose;
  const lost = Math.hypot(x - mapper.pose.x, y - mapper.pose.y) > .18;
  const urgent = features[6]! < .025 || batteryRuntimeMs * .85 - simulator.nowMs < 15_000 + 10_000 * Math.hypot(x, y);
  let best = -1;
  let value = -Infinity;
  for (let k = 0; k < mask.length; k++) {
    if (!mask[k]) continue;
    const o = 16 + k * 24;
    const angle = theta + Math.atan2(features[o + 11]!, features[o + 12]!);
    let gain = 0;
    let clearM = 3;
    for (let d = truth.res; d < 3; d += truth.res) {
      const i = Math.floor((x + Math.cos(angle) * d) / truth.res);
      const j = Math.floor((y + Math.sin(angle) * d) / truth.res);
      const u = i - truth.minI;
      const v = j - truth.minJ;
      if (u < 0 || v < 0 || u >= truth.width || v >= truth.height) break;
      const l = mapper.grid.get(i, j);
      if (truth.cells[v * truth.width + u]) {
        clearM = d;
        gain += l <= mapper.params.tauOcc ? .45 : -.3;
        break;
      }
      if (Math.abs(l) < .15) gain += .005;
    }
    // Privileged guidance only. Aiming through a known simulator doorway beats a
    // furniture gap, but repeated failed approaches and obstructed rays lose priority.
    const alignment = passage ? Math.cos(angle - Math.atan2(passage.y - y, passage.x + .2 - x)) : 0;
    const doorDistance = passage ? Math.hypot(passage.x + .2 - x, passage.y - y) : 0;
    const reachesDoor = passage && clearM >= Math.min(3, doorDistance)
      && doorDistance * Math.sqrt(Math.max(0, 1 - alignment ** 2)) < passage.gap / 2;
    const towardDoor = passage && x < passage.x + .15
      ? Math.max(0, alignment) ** 4 * (reachesDoor ? (features[o + 1] ? 1.2 : .65) : .15) : 0;
    const reference = features[o + 7] || features[o + 6];
    const score = features[o + 9] ? (urgent || (!passage && coverage >= .9) ? 10 : -10)
      : features[o + 23]! + gain + towardDoor + (lost && reference ? 1.2 : 0)
        - .8 * features[o + 19]! - .35 * features[o + 20]! - .25 * features[o + 17]!;
    if (score > value) { value = score; best = k; }
  }
  return best;
}

export type MissionOptions = {
  map?: Phase10MapCompleterModel;
  classic?: boolean; baseline?: Pick<EpisodeOptions, 'decide' | 'completer'>; choose?: (frame: Frame) => number; lookahead?: boolean;
  impactNoiseDeg?: number; maxDurationMs?: number; localization?: boolean;
  batteryRuntimeMs?: number; falseContactRate?: number;
  /** Measurement only. Not exposed to the policy or reward. */
  coverageSnapshots?: boolean;
};

/** Progress is a potential difference. Repainting/revisiting the same wall cannot accumulate credit.
 * Training uses simulator truth only here. The robot decider receives the feature vector and mask alone. */
export function mission(spec: Scenario, options: MissionOptions = {}) {
  const world = scenario(spec);
  const hints = options.map && new GeometryHints(options.map);
  const config: EpisodeOptions = {
    ...world, ...options.baseline, localization: options.localization ?? true, reward,
    maxDurationMs: options.maxDurationMs, batteryRuntimeMs: options.batteryRuntimeMs,
  };
  if (options.impactNoiseDeg !== undefined || options.falseContactRate !== undefined) config.noise = {
    ...world.noise,
    ...(options.impactNoiseDeg !== undefined && { impactDirectionNoiseDeg: options.impactNoiseDeg }),
    ...(options.falseContactRate !== undefined && { headCollisionRate: options.falseContactRate }),
  };
  let latest!: EpisodeView;
  let lastHeading = Math.PI / 2;
  let turns = 0;
  let errorIntegral = 0;
  let previousMs = 0;
  let previousScore = 0;
  let lastMoved = 0;
  let checkpoint = { x: 0, y: 0 };
  let stuck = 0;
  let recoveries = 0;
  let stalls = 0;
  let stallActive = false;
  let first80 = -1;
  const milestonesS = [30, 60, 90, 120, 180];
  const coverageByTime: Record<string, number> = {};
  let entered = 1;
  let forcedReserve = 0;
  let forcedNoOptions = 0;
  let voluntaryReturn = 0;
  let returnDecisionS = -1;
  let secondZoneS = -1;
  let thirdZoneS = -1;
  let perimeterClosed = false;
  let departed = false;
  let decisions = 0;
  const prefix: number[] = [];

  config.onTick = view => {
    latest = view;
    const { simulator, mapper } = view;
    const { x, y, theta } = simulator.truePose;
    const t = simulator.nowMs;
    if (t > 0) errorIntegral += Math.hypot(mapper.pose.x - x, mapper.pose.y - y) * .1;
    turns += Math.abs(wrapRad(theta - lastHeading));
    lastHeading = theta;
    if (world.zones > 1) {
      entered = Math.max(entered, 1 + Math.floor((x + world.width / 2 - .15) / world.width));
      if (entered >= 2 && secondZoneS < 0) secondZoneS = t / 1000;
      if (entered >= 3 && thirdZoneS < 0) thirdZoneS = t / 1000;
    }
    if (Math.hypot(x - checkpoint.x, y - checkpoint.y) > .12) {
      if (stallActive) recoveries++;
      stallActive = false;
      checkpoint = { x, y };
      lastMoved = t;
    } else if (t - lastMoved >= 5000) {
      if (!stallActive) { stalls++; stallActive = true; }
      stuck += .1;
    }
    if (options.coverageSnapshots && milestonesS.includes(t / 1000)) {
      coverageByTime['coverage' + t / 1000] = mapQuality(view).coverage;
    }
    if (t % 1000 === 0 && first80 < 0) {
      const { covered, surface } = view.coverage.exactCount();
      if (surface && covered >= .8 * surface) first80 = t / 1000;
    }
    if (Math.hypot(x, y) > .75) departed = true;
    if (departed && !view.returning && first80 >= 0 && Math.hypot(x, y) < .2) perimeterClosed = true;
  };

  function frame(view: EpisodeView, done: boolean, returned = false): Frame {
    const { simulator, mapper, batteryRuntimeMs } = view;
    const { x, y } = simulator.truePose;
    const t = simulator.nowMs;
    const home = Math.hypot(x, y);
    const q = mapQuality(view);
    const contacts = simulator.impactCount + view.softContacts;
    const actualHome = returned && home <= .15;
    const zoneFraction = entered / world.zones;
    const progress = clip(q.coverage / .6) * clip(q.precision / .8);
    const allZones = entered === world.zones;
    const zonesAndHome = allZones && actualHome && departed;
    // One-time progress via differences of a running score. Extra credit for reaching
    // the last connected room and bringing that exploration back to the true base.
    const score = 12 * q.coverage + 2 * q.free + 2 * (entered - 1) + Number(perimeterClosed)
      + (entered >= 3 ? 2 : 0) + (world.zones > 1 && zonesAndHome ? 3 * progress : 0)
      - .009 * q.falseWalls - .025 * contacts - .10 * view.knownContacts - .35 * stalls
      - .012 * errorIntegral - .003 * turns - .055 * stuck - .001 * t / 1000
      + (done ? actualHome && departed ? 5 * progress - 2 * (1 - progress) : -3 - 2 * Number(returned) : 0);
    const success = q.coverage >= [.25,.35,.5,.5,.5,.45,.4,.4,.35,.3][spec.stage - 1]!
      && q.precision >= .65 && zoneFraction === 1 && (spec.stage < 9 || actualHome);
    const result = {
      features: Array(304).fill(0), mask: Array(12).fill(0), teacher: -1,
      privileged: [q.coverage, q.precision, q.free, clip(home / 10), clip(1 - t / batteryRuntimeMs),
        clip(Math.hypot(mapper.pose.x - x, mapper.pose.y - y)), zoneFraction, clip(stuck / 30)],
      dt: (t - previousMs) / 1000, reward: score - previousScore, done, success,
      metrics: { ...q, forcedReserve, forcedNoOptions, voluntaryReturn, returnDecisionS, secondZoneS, thirdZoneS,
        departedHome: Number(departed && actualHome), falseHome: Number(returned && !actualHome), allZones: Number(allZones), zonesAndHome: Number(zonesAndHome),
        contacts, turns, stuck, stalls, recoveries, first80, entered, zoneFraction, home,
        actualHome: Number(actualHome), returned: Number(returned), decisions, score, elapsed: t / 1000 },
    };
    previousMs = t;
    previousScore = score;
    return result;
  }

  if (!options.classic && !options.baseline) config.start = (controller, getView) => {
    const decide: Phase10Decide = (state, mask) => {
      const view = getView();
      const features = hints ? hints.apply(state, mask, view.mapper.grid, view.mapper.pose, view.simulator.nowMs) : state;
      if (!features) throw new Error('Phase 10 geometry inference failed');
      const step = frame(view, false);
      step.features = Array.from(features);
      step.mask = Array.from(mask);
      step.teacher = options.lookahead ? lookahead(config, view.simulator.nowMs, prefix, mask, world.width, world.zones)
        : teacher(view, features, mask, step.metrics.coverage!, world.passages[entered - 1]);
      const action = options.choose?.(step) ?? bestCandidate(features, mask);
      if (features[16 + 24 * action + 9]) {
        returnDecisionS = view.simulator.nowMs / 1000;
        if (mask.reduce((sum, bit) => sum + bit, 0) > 1) voluntaryReturn = 1;
        else if (features[6] === 0) forcedReserve = 1;
        else forcedNoOptions = 1;
      }
      decisions++;
      prefix.push(action);
      return action;
    };
    controller.startExplore({ phase10: true, phase10Decide: decide });
  };
  const { metrics } = runEpisode(config);
  const final = frame(latest, true, metrics.returnedHome);
  if (options.coverageSnapshots) {
    for (const seconds of milestonesS) {
      // After termination, no new wall coverage can accumulate at later horizons.
      final.metrics['coverage' + seconds] = coverageByTime['coverage' + seconds] ?? final.metrics.coverage!;
    }
    final.metrics.returnSeconds = metrics.returnStartMs === undefined
      ? -1 : (metrics.durationMs - metrics.returnStartMs) / 1000;
  }
  final.metrics.ate = metrics.ate;
  final.metrics.wallCellsPerContact = metrics.wallCovered / Math.max(1, metrics.exploreContacts);
  final.metrics.coveragePerMinute = metrics.wallCoveragePerMinute;
  return final;
}

/** Counterfactual teacher. Reconstruct the same state from the seed and exact prefix, branch on
 * each legal action, then follow the heuristic for 30 simulated seconds. No mutable state is shared. */
function lookahead(config: EpisodeOptions, t: number, prefix: number[], mask: Uint8Array, width: number, zones: number) {
  let best = -1;
  let bestScore = -Infinity;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    let index = 0;
    let reached = 1;
    const { metrics: m } = runEpisode({ ...config, maxDurationMs: t + 30_000,
      onTick: ({ simulator }) => {
        if (zones > 1) reached = Math.max(reached, 1 + Math.floor((simulator.truePose.x + width / 2 - .15) / width));
      },
      start: controller => controller.startExplore({ phase10: true, phase10Decide: (features: Float32Array, legal: Uint8Array) => {
        const k = index++;
        return k < prefix.length ? prefix[k]! : k === prefix.length ? i : bestCandidate(features, legal);
      } }) });
    const score = 12 * m.wallCoverage + 2 * (reached - 1) + (reached >= 3 ? 2 : 0) - .025 * m.exploreContacts - .10 * m.knownContacts - m.ate
      + (m.returnedHome && m.finalTrueDistance <= .15 && m.wallCoverage >= .5 ? 3 : m.endReason === 'timeCap' ? 0 : -2);
    if (score > bestScore) { bestScore = score; best = i; }
  }
  return best;
}
