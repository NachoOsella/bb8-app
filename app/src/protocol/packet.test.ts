import { expect, test } from 'bun:test';
import {
  buildConfigureCollision, buildConfigureLocator, buildEnablePowerNotifications, buildSetDataStreaming,
  buildGetPowerState, buildGetVersions, buildPing, buildRoll,
  buildSetBackLed, buildSetHeading, buildSetInactivityTimeout, buildSetMainLed, buildStop,
  buildGetPersistentOptions, buildSetMotionTimeout, buildSetPersistentOptions, buildSetTemporaryOptions,
  buildSetRotationRate,
} from './commands';
import { DEFAULT_COLLISION, DEFAULT_STREAMING, ROLL_FORWARD, ROLL_MODE_GO, ROLL_MODE_STOP, SOP2_RESPONSE } from './constants';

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
    [buildEnablePowerNotifications(8, true), 'FF FF 00 21 08 02 01 D3'],
    [buildSetDataStreaming(9, DEFAULT_STREAMING), 'FF FF 02 11 09 0E 00 28 00 01 00 01 E0 00 00 0D 80 00 00 3E'],
    [buildConfigureCollision(10, DEFAULT_COLLISION), 'FF FF 02 12 0A 07 01 32 46 32 46 1E CB'],
    [buildConfigureLocator(11, { flags: 0, x: -2, y: 300, yawTare: -90 }), 'FF FF 02 13 0B 08 00 FF FE 01 2C FF A6 08'],
    [buildSetMotionTimeout(12, 1500), 'FF FF 02 34 0C 03 05 DC D9'],
    [buildGetPersistentOptions(13), 'FF FF 02 36 0D 01 B9'],
    [buildSetPersistentOptions(14, 0x10), 'FF FF 02 35 0E 05 00 00 00 10 A5'],
    [buildSetTemporaryOptions(15, 0x01), 'FF FF 02 37 0F 05 00 00 00 01 B1'],
    [buildSetRotationRate(16, 0xff), 'FF FF 02 03 10 02 FF E9'],
  ] as const;
  for (const [result, hex] of cases) {
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value).toEqual(Uint8Array.from(hex.split(' ').map(byte => Number.parseInt(byte, 16))));
  }
});
