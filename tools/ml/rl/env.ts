// One complete Phase 9B simulator episode (doc 18 §4, ADR-028): a rooms.ts layout with randomized noise,
// the live BaselineMapper and AutonomyController (classic Explore, or RlExplore with a decider), 100 ms
// brain ticks like tools/sim/session.ts, a battery model, the 9A predicted layer and the v1 reward.
// The policy only ever sees the observation built from the mapper; truth feeds the reward and metrics.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AutonomyController, BATTERY_CRITICAL, BATTERY_LOW, batteryObservation, buildPolicyObservation, OBSERVATION, frontierOptions,
  type BehaviorCommand,
} from '../../../app/src/brain/behaviors';
import { BaselineMapper } from '../../../app/src/brain/map/BaselineMapper';
import { CHUNK_SIZE } from '../../../app/src/brain/map/ChunkedGrid';
import { extractMapFeatures, MAP_CROP, MAP_FEATURE_CHANNELS, mapCropOrigin } from '../../../app/src/brain/map/mlFeatures';
import { PredictedLayer, type PredictedOccupancy, type PredictionMeta } from '../../../app/src/brain/map/predicted';
import { contactPoint } from '../../../app/src/brain/map/raster';
import { CorrectedOdometry } from '../../../app/src/brain/localization';
import { createMapCompleter, decodeModelBundle, type MapCompleterModel } from '../../../app/src/brain/ml';
import { CostMap, FrontierTracker, PLANNING_PARAMS } from '../../../app/src/brain/planning';
import type { SensorSample } from '../../../app/src/protocol';
import { wrapRad, yawDegToThetaRad } from '../../../app/src/shared/angles';
import { LOG_ODDS_SCALE } from '../../../app/src/shared/mapPalette';
import { createRng } from '../../../app/src/shared/rng';
import { MPS_PER_SPEED_UNIT } from '../../../app/src/shared/speed';
import { Simulator, type SimEvent } from '../../../app/src/sim/Simulator';
import type { SimNoiseParams, TruthGrid } from '../../../app/src/sim/types';
import type { DriveDynamics } from '../../../app/src/shared/dynamics';
import { generateRoom, mixSeed, randomNoise, type RoomCategory } from '../common/rooms';

export const TICK_MS = 100;
export const PREDICTION_REFRESH_MS = 2_000;
const BATTERY_OK = 2; // doc 04 §4.1
const MAX_SPEED = 255;
const BATTERY_STREAM = 7;
/** Simulated battery: runtime drawn per episode; LOW below 15 % (the controller returns home), CRITICAL at 3 %. */
export const BATTERY_MODEL = { minRuntimeMs: 6 * 60_000, maxRuntimeMs: 15 * 60_000, lowFraction: 0.15, criticalFraction: 0.03 } as const;

const ROOT = resolve(import.meta.dir, '../../..');
export const DEFAULT_REWARD_PATH = resolve(ROOT, 'tools/ml/rl/reward-v1.json');
export const DEFAULT_COMPLETER_DIR = resolve(ROOT, 'tools/ml/artifacts/map-completer');

export type RewardConfig = {
  rewardVersion: number;
  wallCoverage: number;
  freeCoverage: number;
  poseErrorPerMeterSecond: number;
  knownObstacleHit: number;
  stationaryPerSecond: number;
  stationaryWindowMs: number;
  stationaryMinTravelM: number;
  homeBonus: number;
  homeErrorScaleM: number;
  notHome: number;
  timeCapMs: number;
};

export function loadRewardConfig(path = DEFAULT_REWARD_PATH): RewardConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const keys: (keyof RewardConfig)[] = [
    'rewardVersion', 'wallCoverage', 'freeCoverage', 'poseErrorPerMeterSecond', 'knownObstacleHit', 'stationaryPerSecond',
    'stationaryWindowMs', 'stationaryMinTravelM', 'homeBonus', 'homeErrorScaleM', 'notHome', 'timeCapMs',
  ];
  const config = {} as RewardConfig;
  for (const key of keys) {
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${path}: ${key} must be a finite number`);
    config[key] = value;
  }
  return config;
}

export type Completer = { model: MapCompleterModel; meta: Omit<PredictionMeta, 'atMs'>; untrained: boolean };

/** Loads the 9A artifact for the predicted layer; undefined when it is missing or invalid. */
export function loadCompleter(dir = DEFAULT_COMPLETER_DIR): Completer | undefined {
  try {
    const manifest = JSON.parse(readFileSync(resolve(dir, 'manifest.json'), 'utf8')) as { metadata?: { untrained?: unknown } };
    const weights = new Uint8Array(readFileSync(resolve(dir, 'weights.bin')));
    const bundle = decodeModelBundle(manifest, weights);
    if (!bundle.ok) return undefined;
    const model = createMapCompleter(bundle.value);
    if (!model.ok) return undefined;
    const { modelId, modelVersion, weights: { sha256 } } = bundle.value.manifest;
    return { model: model.value, meta: { modelId, modelVersion, sha256 }, untrained: manifest.metadata?.untrained === true };
  } catch {
    return undefined;
  }
}

export type DecisionInfo = {
  tMs: number;
  /** A hardware contact reached the controller on this tick (used by the behavior-cloning teacher). */
  contact: boolean;
};
export type EpisodeDecider = (observation: Float32Array, info: DecisionInfo) => number;

export type EpisodeView = {
  simulator: Simulator; mapper: BaselineMapper; coverage: CoverageCounter; truth: TruthGrid;
  batteryRuntimeMs: number; exploreContacts: number; knownContacts: number; softContacts: number;
  returning: boolean;
};

export type EpisodeOptions = {
  room?: ReturnType<typeof generateRoom>;
  faults?: { blackoutMs: number; missingEvery: number; changeAtMs: number };
  onTick?: (view: EpisodeView) => void;
  start?: (controller: AutonomyController, view: () => EpisodeView) => void;
  layoutSeed: number;
  episodeSeed: number;
  reward: RewardConfig;
  /** Omit for classic Explore. The observation is borrowed: copy it to keep it. */
  decide?: EpisodeDecider;
  completer?: Completer;
  /** Use the completer even if its manifest says untrained (timing runs only). */
  allowUntrainedCompleter?: boolean;
  maxDurationMs?: number;
  /** Optional fixed virtual battery life for controlled robustness runs. */
  batteryRuntimeMs?: number;
  /** "Better localization & return home" (doc 21): WallLineCorrector odometry and persistent ReturnHome. */
  localization?: boolean;
  /** Overrides on the episode's randomized noise (robustness runs, e.g. impactDirectionNoiseDeg). */
  noise?: Partial<SimNoiseParams>;
  /** Agent D's realistic dynamics (doc 20), e.g. randomDynamicsForSeed(episodeSeed); absent: ideal kinematics. */
  dynamics?: DriveDynamics;
};

/** Doc 21 corrector summary for one episode (localization runs only). */
export type LocalizationMetrics = {
  active: boolean;
  bias: number;
  fittedBias: number;
  /** The episode's true turn bias expressed like the estimate (b / (1 + b)). */
  trueBias: number;
  contacts: number;
  inlierFraction: number | null;
  inlierZ: number | null;
  sigmaDeg: number;
  reanchors: number;
  refits: number;
  historyBins: number;
  /** Corrector CPU over the episode and the slowest single sample (ms, this machine). */
  cpuMs: number;
  maxStepMs: number;
};

export type EndReason = 'home' | 'battery' | 'returnFailed' | 'timeCap';

export type EpisodeMetrics = {
  layoutSeed: number;
  episodeSeed: number;
  category: RoomCategory;
  endReason: EndReason;
  durationMs: number;
  batteryRuntimeMs: number;
  wallCovered: number;
  wallSurface: number;
  wallCoverage: number;
  wallCoveragePerMinute: number;
  /** Hardware contacts while exploring (Explore, RlExplore and WallFollow; docking excluded). */
  exploreContacts: number;
  knownContacts: number;
  softContacts: number;
  dockingContacts: number;
  /** RMS of the true position error of the mapper pose over every tick. */
  ate: number;
  returnedHome: boolean;
  trueHomeError?: number;
  /** When ReturnHome first started (ms), and the true distance from home when the episode ended (m). */
  returnStartMs?: number;
  finalTrueDistance: number;
  localization?: LocalizationMetrics;
  decisions: number;
  fallbacks: number;
  actionCounts: number[];
  predicted: 'model' | 'untrained-model' | 'none';
  predictionRefreshes: number;
  totalReward: number;
  wallSeconds: number;
};

export type EpisodeResult = {
  metrics: EpisodeMetrics;
  /** Per decision: the reward of the transition it started (length T). */
  rewards: number[];
  /** Final next-state observation (685), built like the decision observations. */
  finalObservation: Float32Array;
  terminated: boolean;
};

export function runEpisode(options: EpisodeOptions): EpisodeResult {
  const started = performance.now();
  const { layoutSeed, episodeSeed, reward, decide, completer } = options;
  const maxDurationMs = options.maxDurationMs ?? reward.timeCapMs;
  const room = options.room ?? generateRoom(layoutSeed);
  const noise = { ...randomNoise(episodeSeed), ...options.noise };
  const simulator = new Simulator(room, episodeSeed, noise, options.dynamics);
  const batteryRng = createRng(mixSeed(episodeSeed, BATTERY_STREAM));
  const batteryRuntimeMs = options.batteryRuntimeMs ?? Math.round(BATTERY_MODEL.minRuntimeMs +
    (BATTERY_MODEL.maxRuntimeMs - BATTERY_MODEL.minRuntimeMs) * batteryRng());
  const mapper = new BaselineMapper();
  const controller = new AutonomyController();
  const costMap = new CostMap();
  let truth = simulator.truth().grid;
  let coverage = new CoverageCounter(truth, mapper);
  const predicted = completer && (!completer.untrained || options.allowUntrainedCompleter)
    ? new LazyPrediction(completer, mapper) : undefined;
  const corrected = options.localization ? new CorrectedOdometry() : undefined;
  let localizationMs = 0;
  let localizationMaxMs = 0;
  let returnStartMs: number | undefined;
  let localizationAtEnd: Omit<LocalizationMetrics, 'trueBias' | 'cpuMs' | 'maxStepMs'> | undefined;

  const rewards: number[] = [];
  let pending = 0;
  let lastWall = 0;
  let lastFree = 0;
  let contactThisTick = false;
  let t = 0;
  const decider = decide && ((observation: Float32Array) => {
    settleCoverage();
    // Rewards before the first decision (the discovery roll) stay pending for the first transition.
    if (rewards.length > 0) {
      rewards[rewards.length - 1]! += pending;
      pending = 0;
    }
    const action = decide(observation, { tMs: t, contact: contactThisTick });
    rewards.push(0);
    return action;
  });
  if (options.start) options.start(controller, view);
  else controller.startExplore(decider ? { decide: decider } : undefined);

  // SimAutonomy-equivalent sensor bookkeeping (tools/sim/autonomy.ts).
  let lastSample: SensorSample | undefined;
  let lastSampleAtMs = 0;
  let poseCorrectionAck: number | undefined;
  let lastOdometry: { x: number; y: number; theta: number } | undefined;
  let initialYaw: number | undefined;
  let impactDirRad: number | undefined;
  let commandedSpeedMps = 0;
  let newObstacle = false;
  let lastCollisionMs: number | undefined;
  let lastCollisionDirRad: number | undefined;

  let exploreContacts = 0;
  let knownContacts = 0;
  let softContacts = 0;
  let dockingContacts = 0;
  let squaredError = 0;
  let errorTicks = 0;
  let endReason: EndReason = 'timeCap';
  let returnedHome = false;
  let trueHomeError: number | undefined;
  const window: { t: number; x: number; y: number }[] = [];
  let terminalReward = 0;

  function view(): EpisodeView {
    return { simulator, mapper, coverage, truth, batteryRuntimeMs, exploreContacts, knownContacts, softContacts,
      returning: returnStartMs !== undefined };
  }

  let changed = false;
  let collisionIndex = 0;
  const { faults } = options;
  observe({ t: 0, kind: 'sample', sample: simulator.sample() });
  for (; ;) {
    t = simulator.nowMs;
    if (faults && !changed && t >= faults.changeAtMs && simulator.placeCircle(0, 0.65, 0.14)) {
      changed = true;
      truth = simulator.truth().grid;
      coverage = new CoverageCounter(truth, mapper);
    }
    options.onTick?.(view());
    if (t >= maxDurationMs) break;
    const fraction = Math.max(0, 1 - t / batteryRuntimeMs);
    const batteryState = fraction <= BATTERY_MODEL.criticalFraction ? BATTERY_CRITICAL
      : fraction < BATTERY_MODEL.lowFraction ? BATTERY_LOW : BATTERY_OK;
    if (batteryState === BATTERY_CRITICAL) {
      endReason = 'battery';
      terminalReward -= reward.notHome;
      break;
    }
    if (predicted) predicted.nowMs = t;
    const { vx, vy } = lastSample ?? {};
    contactThisTick = impactDirRad !== undefined;
    const fromWallFollow = controller.wallFollowSide !== undefined;
    const result = controller.step({
      nowMs: t, pose: mapper.pose, grid: mapper.grid, costMap, poseCorrectionAck, telemetryAgeMs: t - lastSampleAtMs,
      confidence: 1, lost: false, collision: impactDirRad !== undefined,
      impactDirRad: impactDirRad ?? mapper.pose.theta,
      measuredSpeedMps: Math.hypot(vx ?? 0, vy ?? 0) / 1000, commandedSpeedMps,
      // The simulator streams no accelerometer, as in session.ts.
      batteryState, maxSpeed: MAX_SPEED, newObstacle,
      ...(predicted && { predicted }),
      ...(corrected && { persistentReturnHome: true, ...(options.start && { localization: corrected.corrector.state }) }),
    });
    if (returnStartMs === undefined && (controller.mode === 'returnHome' || controller.phase10Status?.stage === 'return')) returnStartMs = t;
    impactDirRad = undefined;
    newObstacle = false;
    poseCorrectionAck = undefined;
    for (const event of result.events ?? []) {
      // Bounded loop-closure translation (ADR-037), applied as the runtime does: corrector, then mapper.
      if (event.kind === 'PoseCorrection' && corrected) {
        mapper.setPose(corrected.shift(event.dx, event.dy), t);
        poseCorrectionAck = event.t;
      }
    }
    if (result.events?.some(event => event.kind === 'SoftCollision')) {
      softContacts++;
      mapContact(t, fromWallFollow);
    }
    if (result.events?.some(event => event.kind === 'ReanchorRequested')) {
      const { x, y } = simulator.truePose;
      trueHomeError = Math.hypot(x, y);
      mapper.reanchor(t);
      if (corrected) {
        localizationAtEnd = summarizeLocalization(corrected);
        corrected.reanchor();
      }
      returnedHome = true;
      endReason = 'home';
      terminalReward += reward.homeBonus * Math.max(0, 1 - trueHomeError / reward.homeErrorScaleM);
      break;
    }
    if (controller.mode === 'idle') {
      // ReturnHome failed (or exploration stopped some other way) away from home.
      endReason = 'returnFailed';
      terminalReward -= reward.notHome;
      break;
    }
    const { command } = result;
    if (command.kind !== 'none') commandedSpeedMps = command.kind === 'roll' ? command.speed * MPS_PER_SPEED_UNIT : 0;
    apply(command);
    const mode = controller.mode;
    for (const event of simulator.step(TICK_MS)) {
      if (event.kind === 'collision') {
        if (mode === 'returnHome') dockingContacts++;
        else exploreContacts++;
      }
      if (faults && ((event.kind === 'collision' && ++collisionIndex % faults.missingEvery === 0) ||
          (event.t >= faults.blackoutMs && event.t < faults.blackoutMs + 800))) continue;
      observe(event);
    }

    const truePose = simulator.truePose;
    const error = Math.hypot(mapper.pose.x - truePose.x, mapper.pose.y - truePose.y);
    squaredError += error * error;
    errorTicks++;
    pending -= reward.poseErrorPerMeterSecond * error * TICK_MS / 1000;
    const now = simulator.nowMs;
    window.push({ t: now, x: truePose.x, y: truePose.y });
    while (window.length > 1 && window[1]!.t <= now - reward.stationaryWindowMs) window.shift();
    if ((mode === 'explore' || mode === 'wallFollow') && window[0]!.t <= now - reward.stationaryWindowMs &&
        Math.hypot(truePose.x - window[0]!.x, truePose.y - window[0]!.y) < reward.stationaryMinTravelM) {
      pending -= reward.stationaryPerSecond * TICK_MS / 1000;
    }
  }
  settleCoverage();
  pending += terminalReward;
  const terminated = endReason !== 'timeCap';
  if (rewards.length > 0) rewards[rewards.length - 1]! += pending;
  const totalRewardValue = rewards.length > 0 ? rewards.reduce((sum, value) => sum + value, 0) : pending;

  const finalObservation = new Float32Array(OBSERVATION.size);
  {
    const tracker = new FrontierTracker();
    tracker.sync(mapper.grid);
    costMap.sync(mapper.grid);
    const { nearest, largest } = frontierOptions(tracker.segments, mapper.grid, costMap, mapper.pose, undefined, simulator.nowMs);
    const fraction = Math.max(0, 1 - simulator.nowMs / batteryRuntimeMs);
    const finalBatteryState = fraction <= BATTERY_MODEL.criticalFraction ? BATTERY_CRITICAL
      : fraction < BATTERY_MODEL.lowFraction ? BATTERY_LOW : BATTERY_OK;
    buildPolicyObservation(finalObservation, {
      pose: mapper.pose, grid: mapper.grid, nowMs: simulator.nowMs, batteryFraction: batteryObservation(finalBatteryState), predicted,
      lastCollisionMs, lastCollisionDirRad, nearestFrontier: nearest?.target, largestFrontier: largest?.target,
    });
  }

  const durationMs = simulator.nowMs;
  const { covered, surface } = coverage.exactCount();
  const stats = controller.rlStats;
  const metrics: EpisodeMetrics = {
    layoutSeed, episodeSeed, category: room.category, endReason, durationMs, batteryRuntimeMs,
    wallCovered: covered, wallSurface: surface, wallCoverage: surface ? covered / surface : 0,
    wallCoveragePerMinute: surface && durationMs ? covered / surface / (durationMs / 60_000) : 0,
    exploreContacts, knownContacts, softContacts, dockingContacts,
    ate: errorTicks ? Math.sqrt(squaredError / errorTicks) : 0, returnedHome, trueHomeError,
    returnStartMs, finalTrueDistance: Math.hypot(simulator.truePose.x, simulator.truePose.y),
    ...(corrected && { localization: {
      ...(localizationAtEnd ?? summarizeLocalization(corrected)), trueBias: noise.turnBias / (1 + noise.turnBias),
      cpuMs: localizationMs, maxStepMs: localizationMaxMs,
    } }),
    decisions: stats?.decisions ?? 0, fallbacks: stats?.fallbacks ?? 0, actionCounts: stats ? [...stats.actions] : [],
    predicted: predicted ? (completer?.untrained ? 'untrained-model' : 'model') : 'none',
    predictionRefreshes: predicted?.refreshes ?? 0,
    totalReward: totalRewardValue, wallSeconds: (performance.now() - started) / 1000,
  };
  return { metrics, rewards, finalObservation, terminated };

  function settleCoverage(): void {
    const { covered, surface } = coverage.count();
    const free = coverage.freeCells();
    const wall = surface ? covered / surface : 0;
    const freeFraction = coverage.truthFree ? free / coverage.truthFree : 0;
    pending += reward.wallCoverage * (wall - lastWall) + reward.freeCoverage * (freeFraction - lastFree);
    lastWall = wall;
    lastFree = freeFraction;
  }

  function observe(event: SimEvent): void {
    if (event.kind === 'sample') {
      lastSampleAtMs = event.t;
      const { locatorX, locatorY, yaw } = lastSample = event.sample;
      if (locatorX == null || locatorY == null) return;
      if (yaw != null) initialYaw ??= yaw;
      const previous = lastOdometry;
      const theta = yaw == null ? (previous?.theta ?? mapper.pose.theta) : yawDegToThetaRad(yaw, initialYaw ?? yaw);
      const current = lastOdometry = { x: locatorX / 100, y: locatorY / 100, theta };
      if (corrected) {
        const started = performance.now();
        const input = corrected.next(event.t, current);
        const ms = performance.now() - started;
        localizationMs += ms;
        localizationMaxMs = Math.max(localizationMaxMs, ms);
        if (input.kind === 'set') mapper.setPose(input.pose, event.t);
        else mapper.step({ nowMs: event.t, odometry: input.odometry });
        return;
      }
      mapper.step({ nowMs: event.t, odometry: previous && {
        dx: current.x - previous.x, dy: current.y - previous.y, dTheta: wrapRad(current.theta - previous.theta),
      } });
      return;
    }
    const { ax, ay } = event.collision;
    // The simulator reports the outward normal: +X to the robot's right, +Y forward.
    const relativeImpact = Math.atan2(ax, -ay);
    corrected?.contact(relativeImpact);
    impactDirRad = wrapRad(mapper.pose.theta + relativeImpact);
    lastCollisionDirRad = impactDirRad;
    lastCollisionMs = event.t;
    const { grid, params } = mapper;
    const point = contactPoint(mapper.pose, relativeImpact, params);
    // Count only occupancy that predates this contact.
    if (grid.get(Math.floor(point.x / grid.res), Math.floor(point.y / grid.res)) > params.tauOcc) {
      knownContacts++;
      pending -= reward.knownObstacleHit;
    }
    mapContact(event.t, controller.wallFollowSide !== undefined);
  }

  function mapContact(at: number, fromWallFollow: boolean): void {
    const events = mapper.step({ nowMs: at, collisions: [{ fromWallFollow }] });
    newObstacle ||= events.some(event => event.kind === 'NewObstacle');
  }

  function apply(command: BehaviorCommand): void {
    if (command.kind === 'none') return;
    const heading = 'headingDeg' in command ? Math.round(command.headingDeg) % 360 : 0;
    simulator.roll(command.kind === 'roll' ? command.speed : 0, heading, command.kind !== 'stop');
  }
}

function summarizeLocalization(corrected: CorrectedOdometry): Omit<LocalizationMetrics, 'trueBias' | 'cpuMs' | 'maxStepMs'> {
  const { active, bias, contacts, inlierFraction, inlierZ, sigmaDeg, reanchors, refits, historyBins } = corrected.corrector.state;
  return { active, bias, fittedBias: corrected.corrector.fittedBias, contacts, inlierFraction, inlierZ, sigmaDeg, reanchors, refits, historyBins };
}

/**
 * The 9A layer refreshed on demand: a read finds a prediction at most PREDICTION_REFRESH_MS old (the app
 * refreshes on a fixed 2 s timer). Only decisions read it, so most ticks skip the 64 × 64 forward pass.
 */
class LazyPrediction implements PredictedOccupancy {
  nowMs = 0;
  refreshes = 0;
  private readonly layer = new PredictedLayer(MAP_CROP);
  private readonly features = new Float32Array(MAP_CROP * MAP_CROP * MAP_FEATURE_CHANNELS);
  private readonly probabilities = new Float32Array(MAP_CROP * MAP_CROP);
  private refreshedAt = -Infinity;

  constructor(private readonly completer: Completer, private readonly mapper: BaselineMapper) {}

  get revision(): number {
    return this.layer.revision;
  }

  probabilityAt(i: number, j: number): number | undefined {
    if (this.nowMs - this.refreshedAt >= PREDICTION_REFRESH_MS) {
      this.refreshedAt = this.nowMs;
      this.refreshes++;
      const { i0, j0 } = mapCropOrigin(this.mapper.pose, this.mapper.grid.res);
      extractMapFeatures(this.mapper.grid, i0, j0, this.features);
      this.completer.model.forward(this.features, this.probabilities);
      this.layer.update(i0, j0, this.probabilities, this.features, { ...this.completer.meta, atMs: this.nowMs });
    }
    return this.layer.probabilityAt(i, j);
  }
}

/** Incremental truth coverage: wall surface as in tools/sim/checkAutonomy.ts wallCoverage, free as confirmed free cells. */
export class CoverageCounter {
  readonly surface: Int32Array;
  readonly truthFree: number;
  private readonly covered: Uint8Array;
  private coveredCount = 0;

  constructor(private readonly truth: TruthGrid, private readonly mapper: BaselineMapper) {
    const { cells, width, height } = truth;
    const surface: number[] = [];
    let free = 0;
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        const index = j * width + i;
        if (cells[index] === 0) free++;
        if (cells[index] === 1 && ((i > 0 && cells[index - 1] === 0) || (i + 1 < width && cells[index + 1] === 0) ||
            (j > 0 && cells[index - width] === 0) || (j + 1 < height && cells[index + width] === 0))) surface.push(i, j);
      }
    }
    this.surface = Int32Array.from(surface);
    this.covered = new Uint8Array(surface.length / 2);
    this.truthFree = free;
  }

  /** Covered surface cells for the reward; a cell stays covered once seen, so a reward is never paid twice. */
  count(): { covered: number; surface: number } {
    const { grid, params } = this.mapper;
    const { minI, minJ } = this.truth;
    for (let k = 0; k < this.covered.length; k++) {
      if (this.covered[k]) continue;
      const i = this.surface[2 * k]! + minI;
      const j = this.surface[2 * k + 1]! + minJ;
      search: for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (grid.get(i + di, j + dj) > params.tauOcc) {
            this.covered[k] = 1;
            this.coveredCount++;
            break search;
          }
        }
      }
    }
    return { covered: this.coveredCount, surface: this.covered.length };
  }

  /** Final coverage exactly like checkAutonomy wallCoverage (no latching). */
  exactCount(): { covered: number; surface: number } {
    const { grid, params } = this.mapper;
    const { minI, minJ } = this.truth;
    let covered = 0;
    for (let k = 0; k < this.covered.length; k++) {
      const i = this.surface[2 * k]! + minI;
      const j = this.surface[2 * k + 1]! + minJ;
      search: for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (grid.get(i + di, j + dj) > params.tauOcc) {
            covered++;
            break search;
          }
        }
      }
    }
    return { covered, surface: this.covered.length };
  }

  /** Mapped confirmed-free cells (L < frontierFreeMaxL) that are truly free. */
  freeCells(): number {
    const { cells, width, height, minI, minJ } = this.truth;
    const grid = this.mapper.grid;
    let free = 0;
    grid.forEachChunk((cx, cy, _revision, data) => {
      for (let k = 0; k < data.length; k++) {
        if (data[k]! / LOG_ODDS_SCALE >= PLANNING_PARAMS.frontierFreeMaxL) continue;
        const i = cx * CHUNK_SIZE + (k % CHUNK_SIZE) - minI;
        const j = cy * CHUNK_SIZE + Math.floor(k / CHUNK_SIZE) - minJ;
        if (i >= 0 && j >= 0 && i < width && j < height && cells[j * width + i] === 0) free++;
      }
    });
    return free;
  }
}
