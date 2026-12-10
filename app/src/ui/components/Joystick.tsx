import { useEffect, useImperativeHandle, useMemo, type Ref } from 'react';
import { Animated, StyleSheet, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import { colors } from '../theme';
import { CAP, Cap } from './Cap';
import { trackFinger, type DragHandle } from './fingerTracker';

const HEARTBEAT_MS = 175; // doc 06: 150–200 ms keeps the controller's 500 ms dead man fed
const DEAD_ZONE = 0.1; // doc 06; drawn only, the controller applies it

type Props = {
  size: number;
  /** Both callbacks must be stable: changing one ends the current drag. */
  onVector: (x: number, y: number) => void;
  onRelease: () => void;
  ref?: Ref<DragHandle>;
};

export function Joystick({ size, onVector, onRelease, ref }: Props) {
  const cap = Math.round(size * CAP);
  const radius = (size - cap) / 2 - 2;

  const control = useMemo(() => {
    const thumb = new Animated.ValueXY();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let x = 0;
    let y = 0;

    const emit = () => onVector(x, y);

    const stop = () => {
      clearInterval(heartbeat);
      heartbeat = undefined;
      finger.release();
      onRelease();
      Animated.spring(thumb, { toValue: { x: 0, y: 0 }, bounciness: 0, speed: 24, useNativeDriver: true }).start();
    };

    const finger = trackFinger(size, {
      onDrag: (dx, dy) => {
        const reach = Math.max(radius, Math.hypot(dx, dy));
        x = dx / reach;
        y = -dy / reach; // screen y grows downward
        thumb.setValue({ x: x * radius, y: -y * radius });
        emit();
        heartbeat ??= setInterval(emit, HEARTBEAT_MS);
      },
      onEnd: stop,
    });

    return { thumb, stop, gesture: finger.gesture };
  }, [size, radius, onVector, onRelease]);

  // Unmounting, losing the connection, or resizing ends the drag and stops the robot.
  useEffect(() => control.stop, [control]);
  useImperativeHandle(ref, () => ({ cancel: control.stop }), [control]);

  const gesture = usePanGesture(control.gesture);
  const deadZone = 2 * radius * DEAD_ZONE;

  return (
    <GestureDetector gesture={gesture}>
      <View
        accessible
        accessibilityLabel="Drive joystick"
        accessibilityHint="Touch or drag to drive BB-8. Lift your finger to stop."
        style={[styles.well, { width: size, height: size, borderRadius: size / 2 }]}
      >
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center]}>
          <View style={[styles.travel, { width: radius * 2, height: radius * 2, borderRadius: radius }]} />
          <View style={[styles.deadZone, { width: deadZone, height: deadZone, borderRadius: deadZone / 2 }]} />
          <Animated.View style={{ transform: control.thumb.getTranslateTransform() }}>
            <Cap size={cap} />
          </Animated.View>
        </View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  well: { backgroundColor: colors.ink },
  center: { alignItems: 'center', justifyContent: 'center' },
  travel: { position: 'absolute', borderWidth: 1, borderColor: colors.inkLine },
  deadZone: { position: 'absolute', borderWidth: 1, borderColor: colors.faint },
});
