import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { StyleSheet, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import { norm360, wrapDeg } from '../../shared';
import { useRuntime } from '../hooks/useRuntime';
import { DialFace, useDialMotion } from './Dial';
import { trackFinger, type DragHandle } from './fingerTracker';

const STEP_DEG = 15; // one TalkBack adjustment
const HUB = 0.15; // of the dial's diameter; this close to the center the angle is noise

type Props = {
  size: number;
  /** Must be stable. Degrees clockwise, whole, 0 to 359. */
  onHeading: (degrees: number) => void;
  ref?: Ref<DragHandle>;
};

/**
 * Turns BB-8 on the spot, by as much as the finger goes around: touching it turns nothing yet. Only
 * the ring turns. BB-8 is drawn as it should end up, its back to the driver: which way it really
 * faces from where they stand is what the app does not know yet.
 */
export function AimDial({ size, onHeading, ref }: Props) {
  const runtime = useRuntime();
  const [startedAt] = useState(() => runtime.getSnapshot().headingDeg);
  const motion = useDialMotion();
  // Read by the gesture at every touch, so a new size never rebuilds it (see Joystick).
  const geometry = useRef({ size, resized: false });
  useLayoutEffect(() => {
    if (geometry.current.size !== size) geometry.current = { size, resized: true };
  }, [size]);

  const control = useMemo(() => {
    let turned = 0;
    let held: number | undefined; // the angle under the finger at its last move
    let sent: number | undefined;

    const turn = (degrees: number) => {
      turned += degrees;
      motion.ring.value = turned;
      const heading = norm360(Math.round(startedAt + turned));
      if (heading === sent) return;
      sent = heading;
      onHeading(heading);
    };

    const finger = trackFinger(() => geometry.current.size, {
      onDrag: (dx, dy) => {
        // Its center moved under the finger: an angle from before would count as a turn.
        if (geometry.current.resized) held = undefined;
        geometry.current.resized = false;
        if (Math.hypot(dx, dy) < geometry.current.size * HUB) {
          held = undefined; // crossing the hub must not count as half a turn
          return;
        }
        const angle = Math.atan2(dx, -dy) * 180 / Math.PI;
        if (held !== undefined) turn(wrapDeg(angle - held));
        held = angle;
      },
      onEnd: () => { held = undefined; },
    });

    return {
      gesture: finger.gesture,
      step: turn,
      // After STOP, even the same heading must be sent again.
      cancel: () => {
        finger.release();
        held = undefined;
        sent = undefined;
      },
    };
  }, [onHeading, startedAt, motion]);

  useEffect(() => control.cancel, [control]);
  useImperativeHandle(ref, () => ({ cancel: control.cancel }), [control]);

  const gesture = usePanGesture(control.gesture);

  return (
    <GestureDetector gesture={gesture}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Aim dial"
        accessibilityHint="Drag around the dial to turn BB-8."
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) => {
          control.step(nativeEvent.actionName === 'increment' ? STEP_DEG : -STEP_DEG);
        }}
        style={[styles.well, { width: size, height: size, borderRadius: size / 2 }]}
      >
        <DialFace size={size} motion={motion} />
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  well: { overflow: 'hidden' },
});
