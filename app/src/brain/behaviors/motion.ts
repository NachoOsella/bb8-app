import { norm360, thetaRadToHeading, wrapRad } from '../../shared/angles';
import { PLANNING_PARAMS, type Waypoint } from '../planning';
import type { BehaviorCommand } from './types';

export function distance(a: Waypoint, b: Waypoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function distanceAlong(from: Waypoint, to: Waypoint, theta: number): number {
  return (to.x - from.x) * Math.cos(theta) + (to.y - from.y) * Math.sin(theta);
}

export function direction(from: Waypoint, to: Waypoint): number {
  return Math.atan2(to.y - from.y, to.x - from.x);
}

export function roll(speed: number, theta: number): BehaviorCommand {
  return { kind: 'roll', speed, headingDeg: norm360(Math.round(thetaRadToHeading(theta))) };
}

export function rotate(theta: number): BehaviorCommand {
  return { kind: 'rotate', headingDeg: norm360(Math.round(thetaRadToHeading(theta))) };
}

export function driveToward(speed: number, theta: number, currentTheta: number): BehaviorCommand {
  return Math.abs(wrapRad(theta - currentTheta)) < PLANNING_PARAMS.turnExitRad
    ? roll(speed, theta)
    : rotate(theta);
}
