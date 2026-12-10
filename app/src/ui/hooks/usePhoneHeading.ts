import { DeviceMotion } from 'expo-sensors';
import { useEffect } from 'react';
import { useRuntime, useRuntimeSnapshot } from './useRuntime';

/** How often the phone reports its rotation while Steer from Me follows it. */
const UPDATE_MS = 100;
/** Weight of each new reading; lower is steadier, higher follows a turn faster. */
const SMOOTHING = 0.3;
/**
 * expo-sensors on Android computes `rotation.alpha = -azimuth` in radians from
 * SensorManager.getOrientation (DeviceMotionModule.kt), and azimuth turns clockwise from north.
 * So the phone's clockwise heading is −alpha, the same way round as BB-8's roll heading.
 */
const PHONE_HEADING_SIGN = -1;

/**
 * Feeds the phone's compass heading to the runtime while Steer from Me follows the phone (ADR-025).
 * The runtime only uses the change since Aim, so a compass that is off by a fixed amount
 * does no harm; a slow drift does, and Re-aim clears it.
 */
export function usePhoneHeading() {
  const runtime = useRuntime();
  const following = useRuntimeSnapshot(({ steering, followPhone }) => steering === 'room' && followPhone);

  useEffect(() => {
    if (!following) return undefined;
    let cancelled = false;
    let subscription: { remove(): void } | null = null;
    let sin: number | null = null;
    let cos = 0;

    void DeviceMotion.isAvailableAsync().then(available => {
      if (cancelled || !available) return;
      DeviceMotion.setUpdateInterval(UPDATE_MS);
      subscription = DeviceMotion.addListener(({ rotation }) => {
        if (!rotation || !Number.isFinite(rotation.alpha)) return;
        const rad = PHONE_HEADING_SIGN * rotation.alpha;
        // Averaged as a direction, so 359° and 1° average to 0°, not 180°.
        if (sin === null) {
          sin = Math.sin(rad);
          cos = Math.cos(rad);
        } else {
          sin += SMOOTHING * (Math.sin(rad) - sin);
          cos += SMOOTHING * (Math.cos(rad) - cos);
        }
        runtime.setPhoneHeading((Math.atan2(sin, cos) * 180) / Math.PI);
      });
    }).catch(() => undefined);

    return () => {
      cancelled = true;
      subscription?.remove();
      runtime.setPhoneHeading(null);
    };
  }, [runtime, following]);
}
