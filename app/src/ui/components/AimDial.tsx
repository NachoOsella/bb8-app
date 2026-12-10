import { useImperativeHandle, useMemo, type Ref } from 'react';
import { Animated, StyleSheet, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import { norm360 } from '../../shared';
import { colors } from '../theme';
import { CAP, Cap } from './Cap';
import { trackFinger, type DragHandle } from './fingerTracker';

const TICKS = Array.from({ length: 24 }, (_, index) => index * 15);
const STEP_DEG = 15; // one TalkBack adjustment
const DOT = 20;
const HUB = 0.12; // of the well's diameter; this close to the center the angle is noise

type Props = {
  size: number;
  /** Must be stable. Degrees clockwise from the top, whole, 0 to 359. */
  onHeading: (degrees: number) => void;
  ref?: Ref<DragHandle>;
};

/** BB-8 seen from above: the dot is its blue back light, and dragging it around turns the robot. */
export function AimDial({ size, onHeading, ref }: Props) {
  const cap = Math.round(size * CAP);

  const control = useMemo(() => {
    const angle = new Animated.Value(0);
    let sent: number | undefined;

    const turn = (degrees: number) => {
      angle.setValue(degrees);
      const heading = norm360(Math.round(degrees));
      if (heading === sent) return;
      sent = heading;
      onHeading(heading);
    };

    const finger = trackFinger(size, {
      onDrag: (dx, dy) => {
        if (Math.hypot(dx, dy) >= size * HUB) turn(norm360(Math.atan2(dx, -dy) * 180 / Math.PI));
      },
    });

    return {
      rotate: angle.interpolate({ inputRange: [0, 360], outputRange: ['0deg', '360deg'] }),
      gesture: finger.gesture,
      step: (degrees: number) => turn(norm360((sent ?? 0) + degrees)),
      // After STOP, even the same heading must be sent again.
      cancel: () => {
        finger.release();
        sent = undefined;
      },
    };
  }, [size, onHeading]);

  useImperativeHandle(ref, () => ({ cancel: control.cancel }), [control]);

  const gesture = usePanGesture(control.gesture);
  const dotTop = size * 0.1;
  const needleTop = dotTop + DOT / 2;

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
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center]}>
          {TICKS.map(degrees => (
            <View key={degrees} style={[StyleSheet.absoluteFill, styles.arm, { transform: [{ rotate: `${degrees}deg` }] }]}>
              <View style={[styles.tick, degrees % 90 === 0 && styles.tickMajor]} />
            </View>
          ))}
          <Animated.View style={[StyleSheet.absoluteFill, styles.arm, { transform: [{ rotate: control.rotate }] }]}>
            <View style={[styles.needle, { top: needleTop, height: (size - cap) / 2 - needleTop }]} />
            <View style={[styles.dot, { top: dotTop }]} />
          </Animated.View>
          <Cap size={cap} />
        </View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  well: { backgroundColor: colors.ink },
  center: { alignItems: 'center', justifyContent: 'center' },
  arm: { alignItems: 'center' },
  tick: { marginTop: 6, width: 1, height: 6, backgroundColor: colors.faint },
  tickMajor: { width: 2, height: 10, backgroundColor: colors.bone },
  needle: { position: 'absolute', width: 2, backgroundColor: colors.backLight },
  dot: {
    position: 'absolute', width: DOT, height: DOT, borderRadius: DOT / 2,
    backgroundColor: colors.backLight, boxShadow: '0 0 14px rgba(59, 130, 255, 0.8)',
  },
});
