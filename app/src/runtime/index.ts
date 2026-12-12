import type { BleTransport } from '../transport/BleTransport';
import { Runtime, type RuntimeOptions } from './Runtime';
import { createRoomStorage } from './roomStorage';
import type { AudioOutput } from './personality';
import { createSessionStorage } from './sessionStorage';

export { AUTONOMY_NOTICE, Runtime, type RuntimeMode, type RuntimeOptions, type RuntimeSnapshot, type Steering } from './Runtime';
export type {
  ArrivalConfidence, Phase10Action, Phase10Decide, Phase10Stage, Phase10Status, ReturnRouteMode,
} from '../brain/behaviors';
export type {
  Phase10HomeSummary, Phase10HypothesisGeometry, Phase10TopCandidateSummary,
} from '../brain/autonomy';
export type { ExplorePolicy, PredictedWalls } from './ml';
export type { CellInspection, LiveMapDelta, LiveMapperKind, LocalizationEvent, MapCollision, MapSpread } from './liveMap';
export { CHUNK_SIZE, type ChunkKey, type ChunkSnapshot, type MapSnapshot } from '../brain/map/ChunkedGrid';
export type { Pose } from '../brain/map/params';
export type { SessionStorage } from './sessionStorage';
export type { RoomStorage, RoomSummary } from './roomStorage';
export { GESTURE_NAMES, RECIPE_NAMES, type GestureName, type Mood, type RecipeName } from '../expression';
export type { AudioOutput, ExpressionSettings } from './personality';
export type { DiagnosticsSnapshot } from './telemetry';
export type { SessionStats, SessionSummary } from '../recorder/schema';
export { aggregateHistoricalStats, type HistoricalStats } from '../recorder/stats';
export type { DeviceInfo } from '../transport/BleTransport';
export type {
  CollisionEvent, ConnectionState, ControllerError, PacketTrace, PowerEvent, PowerState, Rgb, SampleEvent, SensorSample,
} from '../controller';

export function createRuntime(transport?: BleTransport, options: RuntimeOptions = {}): Runtime {
  if (transport) return new Runtime(transport, undefined, options);

  // Load native modules only for the phone build, not for injected transports in Bun tools.
  const { NativeBleTransport }: typeof import('../transport/NativeBleTransport') = require('../transport/NativeBleTransport');
  const { AppState, Platform }: typeof import('react-native') = require('react-native');
  const appConfig: { expo: { version: string } } = require('../../app.json');
  const phone = Platform.OS === 'android' ? { model: Platform.constants.Model, android: Platform.constants.Release } : undefined;
  // Default selection is experimental in dev only. Production still uses the existing gates.
  const spatialPreview: RuntimeOptions['spatialPreview'] = __DEV__
    ? require('./spatialPreviewModels.generated') : undefined;
  return new Runtime(new NativeBleTransport(), onBackground => {
    const listener = AppState.addEventListener('change', state => {
      if (state === 'background') onBackground();
    });
    return () => listener.remove();
  }, {
    ...options,
    spatialPreview,
    sessionStorage: options.sessionStorage ?? createSessionStorage(),
    roomStorage: options.roomStorage ?? createRoomStorage(),
    audio: options.audio !== undefined ? options.audio : createAudio(),
    appVersion: options.appVersion ?? appConfig.expo.version,
    phone: options.phone ?? phone,
  });
}

/** The phone's Web Audio context (ADR-027). A failure to start it leaves BB-8 silent, never broken. */
function createAudio(): AudioOutput {
  try {
    const { AudioContext }: typeof import('react-native-audio-api') = require('react-native-audio-api');
    return { context: new AudioContext() };
  } catch {
    return null;
  }
}
