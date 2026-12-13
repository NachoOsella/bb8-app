import type { ArrivalConfidence, Phase10CueKind, Phase10LocalizationInput } from '../autonomy/types';
import type { ChunkedGrid } from '../map/ChunkedGrid';
import type { Pose } from '../map/params';
import type { PredictedOccupancy } from '../map/predicted';
import type { CostMap, Waypoint } from '../planning';

export type AutonomyMode = 'idle' | 'explore' | 'wallFollow' | 'goTo' | 'tour' | 'returnHome' | 'relocalize';
export type BehaviorName =
  | 'Manual'
  | 'Patrol'
  | 'Explore'
  | 'RlExplore'
  | 'Phase10Explore'
  | 'WallFollow'
  | 'GoTo'
  | 'Tour'
  | 'ReturnHome'
  | 'Relocalize';
export type WallFollowSide = 'left' | 'right';

export type BehaviorCommand =
  | { kind: 'roll'; speed: number; headingDeg: number }
  | { kind: 'rotate'; headingDeg: number }
  | { kind: 'stop' }
  | { kind: 'none' };

export type BrainEvent =
  | { kind: 'SoftCollision'; t: number }
  | { kind: 'Lifted'; t: number }
  | { kind: 'FrontierBlacklisted'; x: number; y: number; t: number }
  | { kind: 'BehaviorChanged'; from: BehaviorName; to: BehaviorName; reason: string; t: number }
  | { kind: 'ReanchorRequested'; source: 'returnHome'; arrivalConfidence?: ArrivalConfidence; t: number }
  | { kind: 'Phase10Cue'; cue: Phase10CueKind; t: number }
  /** Bounded loop-closure translation (m) for the localization path to apply (ADR-037; off by default). */
  | { kind: 'PoseCorrection'; source: 'loopClosure'; dx: number; dy: number; t: number };

export type BehaviorContext = {
  pose: Readonly<Pose>;
  confidence: number;
  lost: boolean;
  grid: ChunkedGrid;
  costMap: CostMap;
  nowMs: number;
  collision: boolean;
  softContact?: boolean;
  impactDirRad: number;
  measuredSpeedMps: number;
  commandedSpeedMps: number;
  accel?: { ax: number; ay: number; az: number };
  batteryState: number | null;
  maxSpeed: number;
  newObstacle?: boolean;
  duringAnimation?: boolean;
  /** Phase 9A display layer; read only by RlExplore's observation and ConfirmPredictedWall target. */
  predicted?: PredictedOccupancy;
  /** Position spread (m) when the mapper has one; the baseline mapper has none. */
  spread?: number;
  /** "Better localization & return home" (doc 21): ReturnHome retries instead of giving up. */
  persistentReturnHome?: boolean;
  /**
   * Age (ms) of the newest sensor sample at `nowMs`, measured by the caller on the same clock.
   * Omitted means fresh (the simulators step on every sample). Phase 10's RecoveryLadder halts when stale.
   */
  telemetryAgeMs?: number;
  /** Timestamp of the preceding tick's successfully applied pose correction. */
  poseCorrectionAck?: number;
  /** Optional WallLineCorrector state (doc 21) consumed by Phase 10 autonomy when active. */
  localization?: Phase10LocalizationInput;
};

export type BehaviorResult = {
  command: BehaviorCommand;
  status: 'running' | 'succeeded' | 'failed';
  events?: readonly BrainEvent[];
  plannedRoute?: readonly Waypoint[];
  frontiers?: readonly Waypoint[];
  wallFollowSide?: WallFollowSide;
};

export interface Behavior {
  readonly name: BehaviorName;
  step(ctx: BehaviorContext): BehaviorResult;
}
