import { expect, test } from 'bun:test';
import {
  buildGetPowerState, buildGetVersions, buildPing, buildRoll,
  buildSetBackLed, buildSetHeading, buildSetInactivityTimeout, buildSetMainLed, buildStop,
} from './commands';
import { ROLL_FORWARD, ROLL_MODE_GO, ROLL_MODE_STOP, SOP2_RESPONSE } from './constants';

test('commands match doc 04 §3.5, including ADR-016 no-response movement', () => {
  const cases = [
    [buildSetMainLed(0, { r: 255, g: 0, b: 0 }), 'FF FF 02 20 00 04 FF 00 00 DA'],
    [buildRoll(1, 128, 90, ROLL_MODE_GO, ROLL_FORWARD, SOP2_RESPONSE), 'FF FF 02 30 01 06 80 00 5A 01 00 EB'],
    [buildRoll(1, 128, 90), 'FF FE 02 30 01 06 80 00 5A 01 00 EB'],
    [buildPing(2), 'FF FF 00 01 02 01 FB'],
    [buildGetVersions(3), 'FF FF 00 02 03 01 F9'],
    [buildGetPowerState(4), 'FF FF 00 20 04 01 DA'],
    [buildSetInactivityTimeout(5, 300), 'FF FF 00 25 05 03 01 2C A5'],
    [buildRoll(3, 0, 90, ROLL_MODE_STOP, ROLL_FORWARD, SOP2_RESPONSE), 'FF FF 02 30 03 06 00 00 5A 00 00 6A'],
    [buildStop(3, 90), 'FF FE 02 30 03 06 00 00 5A 00 00 6A'],
    [buildSetHeading(6, 90), 'FF FF 02 01 06 03 00 5A 99'],
    [buildSetBackLed(7, 255), 'FF FF 02 21 07 02 FF D4'],
  ] as const;
  for (const [result, hex] of cases) {
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value).toEqual(Uint8Array.from(hex.split(' ').map(byte => Number.parseInt(byte, 16))));
  }
});
