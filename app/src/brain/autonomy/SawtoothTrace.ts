import { wrapRad } from '../../shared/angles';
import { ASSUMED_WALL_PARAMS, assumeWall, sameWall, touchPoint, type Touch } from './assumedWalls';
import { PLANNING_PARAMS, type Waypoint } from '../planning';
import { distance, distanceAlong, roll } from '../behaviors/motion';
import { isScraping } from '../behaviors/safety';
import type { Behavior, BehaviorContext, BehaviorResult, WallFollowSide } from '../behaviors/types';

/**
 * Low-turn sawtooth perimeter-tracing gait per doc 22a E2 & E4 (CEM-informed defaults).
 *
 * Instead of classic WallFollow's reverse -> 95 deg turn -> arc cycle (~2 s and high rotation per bump),
 * SawtoothTrace stays moving forward along the wall:
 *   1. Short away leg at `tangent + awaySign * beta` for `awayM` (no reverse unless concave corner).
 *   2. Approach leg at `tangent - awaySign * alpha` until the next contact (~16-20 cm spacing,
 *      inside MAP_PARAMS.dSeg = 0.25 m so the mapper links continuous wall segments).
 *   3. Convex corner search: if no contact after `approachMaxM`, step inward by `cornerSearchStepRad`
 *      per `cornerStepM` up to `maxSearchTurnRad` (210 deg) so chair legs exit cleanly instead of orbiting.
 *   4. Concave corner: if two contacts occur within `concaveRadiusM` with a large inward turn, back off
 *      briefly (`concaveReverseM`) and turn away cleanly.
 *   5. Closure: exits and sets `closedLoop = true` when heading winding reaches ~330 deg or the robot
 *      returns near the entry point after >= `closureMinM`.
 *
 * Pure, deterministic; every motor output is still capped by AutonomyController's maxSpeed & safety layer.
 */
export const SAWTOOTH_PARAMS = {
  /** Approach angle into the wall from tangent (rad, doc 22a E4 CEM: 25 deg). */
  alphaRad: 25 * Math.PI / 180,
  /** Away angle off the wall from tangent (rad, doc 22a E4 CEM: 19 deg). */
  betaRad: 19 * Math.PI / 180,
  /** Forward away-leg distance before angling back to the wall (m, keeps spacing <= 0.25 m). */
  awayM: 0.085,
  /** Max time spent on a single away leg (ms). */
  awayMaxMs: 900,
  /** Approach-leg travel before stepping inward to search around a convex corner (m). */
  approachMaxM: 0.22,
  /** Distance per convex-corner search step (m). */
  cornerStepM: 0.14,
  /** Angle turned inward per convex-corner search step (rad, doc 22a E4: 30 deg). */
  cornerSearchStepRad: 30 * Math.PI / 180,
  /** Maximum cumulative convex-corner search turn before exiting (rad, prevents leg orbiting). */
  maxSearchTurnRad: 210 * Math.PI / 180,
  /** Maximum no-contact travel distance before exiting (m). */
  maxNoContactM: 0.55,
  /** Concave corner detection radius (m) and brief backoff distance (m). */
  concaveRadiusM: 0.15,
  concaveTurnRad: 45 * Math.PI / 180,
  concaveReverseM: 0.08,
  concaveReverseMs: 500,
  /** Minimum travel before perimeter loop closure can trigger (m). */
  closureMinM: 1.2,
  closureRadiusM: 0.22,
  closureWindingRad: 330 * Math.PI / 180,
  /** Maximum trace bounds for safety and bounded task duration. */
  maxTraceM: 14,
  maxTraceMs: 60_000,
  maxKnownContacts: 4,
  /** Mapping speed on 0-255 scale (capped by ctx.maxSpeed in AutonomyController). */
  speed: PLANNING_PARAMS.vMapping,
} as const;

export type SawtoothOptions = {
  maxTraceM?: number;
  maxTraceMs?: number;
  maxContacts?: number;
  maxKnownContacts?: number;
};

type Phase = 'reverse' | 'away' | 'approach' | 'search';

export class SawtoothTrace implements Behavior {
  readonly name = 'WallFollow' as const;
  private readonly entry: Waypoint;
  private readonly endAt: number;
  private readonly maxTraceM: number;
  private readonly maxContacts: number;
  private readonly maxKnownContacts: number;

  private previousPose: Waypoint;
  private contactPose: Waypoint;
  private lastImpactRad?: number;
  private phase: Phase = 'away';
  private phaseOrigin: Waypoint;
  private phaseDeadline = 0;
  private reverseHeading = 0;
  private tangentHeading = 0;
  private awayHeading = 0;
  private approachHeading = 0;
  private searchHeading = 0;
  private searchTurnRad = 0;
  private noContactM = 0;
  private traceDistM = 0;
  private netWindingRad = 0;
  private contactCount = 1;
  private knownContacts = 0;
  private lastTouch?: Touch;
  private strideM: number = SAWTOOTH_PARAMS.awayM;
  private approachMaxM: number = SAWTOOTH_PARAMS.approachMaxM;
  private closedLoopFlag = false;

  constructor(
    readonly side: WallFollowSide,
    ctx: BehaviorContext,
    options: SawtoothOptions = {},
  ) {
    this.entry = { x: ctx.pose.x, y: ctx.pose.y };
    this.previousPose = { ...this.entry };
    this.contactPose = { ...this.entry };
    this.phaseOrigin = { ...this.entry };
    this.endAt = ctx.nowMs + (options.maxTraceMs ?? SAWTOOTH_PARAMS.maxTraceMs);
    this.maxTraceM = options.maxTraceM ?? SAWTOOTH_PARAMS.maxTraceM;
    this.maxContacts = options.maxContacts ?? 80;
    this.maxKnownContacts = options.maxKnownContacts ?? SAWTOOTH_PARAMS.maxKnownContacts;
    if (Number.isFinite(ctx.impactDirRad)) this.lastTouch = touchPoint(ctx.pose, ctx.impactDirRad);
    this.onContact(ctx, true);
  }

  /** Compatible with WallFollow's arcing getter so AutonomyController activates scrape detection on approach/search. */
  get arcing(): boolean {
    return this.phase === 'approach' || this.phase === 'search';
  }

  get closedLoop(): boolean {
    return this.closedLoopFlag;
  }

  get contacts(): number {
    return this.contactCount;
  }

  get traveledM(): number {
    return this.traceDistM;
  }

  get windingRad(): number {
    return this.netWindingRad;
  }

  step(ctx: BehaviorContext): BehaviorResult {
    const stepDist = distance(this.previousPose, ctx.pose);
    this.previousPose = { x: ctx.pose.x, y: ctx.pose.y };
    if (stepDist < 0.5) {
      this.traceDistM += stepDist;
      if (this.phase === 'approach' || this.phase === 'search') this.noContactM += stepDist;
    }

    const side = this.side;
    const touching = ctx.collision && !ctx.duringAnimation;

    if (ctx.nowMs >= this.endAt || this.traceDistM >= this.maxTraceM || this.contactCount >= this.maxContacts) {
      return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
    }

    // Contact during approach or corner search -> advance along wall
    if (touching && (this.phase === 'approach' || this.phase === 'search')) {
      this.contactCount++;
      this.knownContacts = ctx.newObstacle === false ? this.knownContacts + 1 : 0;

      const returnedToEntry = this.traceDistM >= SAWTOOTH_PARAMS.closureMinM &&
        distance(ctx.pose, this.entry) <= SAWTOOTH_PARAMS.closureRadiusM;
      const fullWinding = this.traceDistM >= SAWTOOTH_PARAMS.closureMinM &&
        Math.abs(this.netWindingRad) >= SAWTOOTH_PARAMS.closureWindingRad;
      if (returnedToEntry || fullWinding) {
        this.closedLoopFlag = true;
        return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
      }
      if (ASSUMED_WALL_PARAMS.enabled && Number.isFinite(ctx.impactDirRad)) {
        // Two touches on one straight wall: assume the rest of it and let the planner go elsewhere.
        const touch = touchPoint(ctx.pose, ctx.impactDirRad);
        const prev = this.lastTouch;
        this.lastTouch = touch;
        if (prev && sameWall(prev, touch) && assumeWall(ctx.grid, prev, touch, ctx.nowMs)) {
          return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
        }
      }
      if (this.knownContacts >= this.maxKnownContacts) {
        return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
      }
      this.onContact(ctx, false);
    }

    // Brief concave-corner backoff
    if (this.phase === 'reverse') {
      if (ctx.nowMs < this.phaseDeadline &&
          distanceAlong(this.phaseOrigin, ctx.pose, this.reverseHeading) < SAWTOOTH_PARAMS.concaveReverseM) {
        return { command: roll(SAWTOOTH_PARAMS.speed, this.reverseHeading), status: 'running', wallFollowSide: side };
      }
      this.phase = 'away';
      this.phaseOrigin = { x: ctx.pose.x, y: ctx.pose.y };
      this.phaseDeadline = ctx.nowMs + SAWTOOTH_PARAMS.awayMaxMs;
    }

    // Away leg: move forward slightly away from wall (no full 90 deg stop-and-spin)
    if (this.phase === 'away') {
      const moved = distance(this.phaseOrigin, ctx.pose);
      if (touching && this.strideM > SAWTOOTH_PARAMS.awayM && moved > 0.03) {
        // The wall came closer than assumed while striding: take this touch as the next contact.
        this.contactCount++;
        this.onContact(ctx, false);
        return { command: { kind: 'stop' }, status: 'running', wallFollowSide: side };
      }
      if (moved < this.strideM && ctx.nowMs < this.phaseDeadline) {
        return { command: roll(SAWTOOTH_PARAMS.speed, this.awayHeading), status: 'running', wallFollowSide: side };
      }
      this.phase = 'approach';
      this.phaseOrigin = { x: ctx.pose.x, y: ctx.pose.y };
      this.noContactM = 0;
      this.searchTurnRad = 0;
    }

    // Approach leg: angle gently back into wall to take the next spaced contact
    if (this.phase === 'approach') {
      if (this.noContactM >= this.approachMaxM) {
        this.phase = 'search';
        this.phaseOrigin = { x: ctx.pose.x, y: ctx.pose.y };
        const wallSign = side === 'left' ? 1 : -1;
        this.searchTurnRad = SAWTOOTH_PARAMS.cornerSearchStepRad;
        this.searchHeading = wrapRad(this.approachHeading + wallSign * this.searchTurnRad);
      } else {
        return { command: roll(SAWTOOTH_PARAMS.speed, this.approachHeading), status: 'running', wallFollowSide: side };
      }
    }

    // Convex corner search: step inward without orbiting chair legs
    if (this.noContactM >= SAWTOOTH_PARAMS.maxNoContactM || this.searchTurnRad > SAWTOOTH_PARAMS.maxSearchTurnRad) {
      return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
    }
    if (!isScraping(ctx) && distance(this.phaseOrigin, ctx.pose) >= SAWTOOTH_PARAMS.cornerStepM) {
      this.phaseOrigin = { x: ctx.pose.x, y: ctx.pose.y };
      this.searchTurnRad += SAWTOOTH_PARAMS.cornerSearchStepRad;
      if (this.searchTurnRad > SAWTOOTH_PARAMS.maxSearchTurnRad) {
        return { command: { kind: 'stop' }, status: 'succeeded', wallFollowSide: side };
      }
      const wallSign = side === 'left' ? 1 : -1;
      this.searchHeading = wrapRad(this.approachHeading + wallSign * this.searchTurnRad);
    }
    return { command: roll(SAWTOOTH_PARAMS.speed, this.searchHeading), status: 'running', wallFollowSide: side };
  }

  private onContact(ctx: BehaviorContext, initial: boolean): void {
    const impact = Number.isFinite(ctx.impactDirRad) ? ctx.impactDirRad : ctx.pose.theta;
    // Left wall-following keeps the wall on the robot's left (impact ≈ tangent + pi/2),
    // so awaySign = -1 turns right (away from the wall), tangent = impact - pi/2.
    const awaySign = this.side === 'left' ? -1 : 1;
    const prevImpact = this.lastImpactRad;
    const turn = prevImpact === undefined ? 0 : wrapRad(impact - prevImpact);
    if (!initial) this.netWindingRad += turn;

    const concave = !initial &&
      turn * awaySign > SAWTOOTH_PARAMS.concaveTurnRad &&
      distance(ctx.pose, this.contactPose) < SAWTOOTH_PARAMS.concaveRadiusM;

    this.contactPose = { x: ctx.pose.x, y: ctx.pose.y };
    this.lastImpactRad = impact;
    this.tangentHeading = wrapRad(impact + awaySign * (Math.PI / 2));
    this.approachHeading = wrapRad(this.tangentHeading - awaySign * SAWTOOTH_PARAMS.alphaRad);
    this.noContactM = 0;
    this.searchTurnRad = 0;

    // With assumed walls every touch either starts a new wall (a long step to the second touch)
    // or ends the trace, so the robot never touches one wall every 10 to 20 cm.
    this.strideM = ASSUMED_WALL_PARAMS.enabled && !concave ? ASSUMED_WALL_PARAMS.firstStrideM : SAWTOOTH_PARAMS.awayM;
    const striding = this.strideM > SAWTOOTH_PARAMS.awayM;
    const beta = striding ? ASSUMED_WALL_PARAMS.strideBetaRad : SAWTOOTH_PARAMS.betaRad;
    this.awayHeading = wrapRad(this.tangentHeading + awaySign * beta);
    const offsetM = this.strideM * Math.sin(beta);
    this.approachMaxM = striding
      ? Math.max(SAWTOOTH_PARAMS.approachMaxM, offsetM / Math.sin(SAWTOOTH_PARAMS.alphaRad) + 0.15)
      : SAWTOOTH_PARAMS.approachMaxM;
    const awayMs = SAWTOOTH_PARAMS.awayMaxMs * Math.max(1, this.strideM / SAWTOOTH_PARAMS.awayM);

    if (concave) {
      this.reverseHeading = wrapRad(impact + Math.PI - turn / 2);
      this.phase = 'reverse';
      this.phaseOrigin = { x: ctx.pose.x, y: ctx.pose.y };
      this.phaseDeadline = ctx.nowMs + SAWTOOTH_PARAMS.concaveReverseMs;
    } else {
      this.phase = 'away';
      this.phaseOrigin = { x: ctx.pose.x, y: ctx.pose.y };
      this.phaseDeadline = ctx.nowMs + awayMs;
    }
  }
}
