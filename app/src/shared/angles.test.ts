import { expect, test } from 'bun:test';
import { headingToThetaRad, norm360, thetaRadToHeading, wrapDeg, wrapRad } from './angles';

test('wraps signed angles across zero and the half turn', () => {
  expect(norm360(-1)).toBe(359);
  expect(norm360(361)).toBe(1);
  expect(norm360(-360)).toBe(0);
  expect(wrapDeg(-180)).toBe(180);
  expect(wrapDeg(181)).toBe(-179);
  expect(wrapRad(-Math.PI)).toBe(Math.PI);
  expect(wrapRad(3 * Math.PI / 2)).toBeCloseTo(-Math.PI / 2);
  expect(wrapRad(-3 * Math.PI / 2)).toBeCloseTo(Math.PI / 2);
});

test('converts headings and theta in their respective coordinate frames', () => {
  expect(headingToThetaRad(0)).toBeCloseTo(Math.PI / 2);
  expect(headingToThetaRad(90)).toBe(0);
  expect(headingToThetaRad(-1)).toBeCloseTo(91 * Math.PI / 180);
  expect(headingToThetaRad(361)).toBeCloseTo(89 * Math.PI / 180);
  expect(thetaRadToHeading(-Math.PI / 2)).toBe(180);
  expect(thetaRadToHeading(Math.PI / 2)).toBe(0);
  expect(thetaRadToHeading(headingToThetaRad(-1))).toBeCloseTo(359);
  expect(thetaRadToHeading(headingToThetaRad(361))).toBeCloseTo(1);
});
