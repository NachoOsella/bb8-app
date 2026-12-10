import { useEffect, useImperativeHandle, useMemo, type Ref } from 'react';
import { StyleSheet, View } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import { withTiming } from 'react-native-reanimated';
import { BB8, DialFace, useDialMotion, useFacing } from './Dial';
import { trackFinger, type DragHandle } from './fingerTracker';

const HEARTBEAT_MS = 175; // doc 06: 150–200 ms keeps the controller's 500 ms dead man fed
const CENTER = { duration: 160 };

type Props = {
  size: number;
  /** Both callbacks must be stable: changing one ends the current drag. */
  onVector: (x: number, y: number) => void;
  onRelease: () => void;
  ref?: Ref<DragHandle>;
};

/**
 * BB-8 seen from above: drag it the way it should go. Wherever the finger lands is the center, so a
 * thumb that lands off-center, with the eyes on BB-8, moves nothing until it drags.
 */
export function Joystick({ size, onVector, onRelease, ref }: Props) {
  const radius = size * (1 - BB8) / 2 - 8;
  const motion = useDialMotion();
  useFacing(motion);

  const control = useMemo(() => {
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let origin: { x: number; y: number } | undefined; // where the finger landed
    let x = 0;
    let y = 0;

    const emit = () => onVector(x, y);

    const stop = () => {
      clearInterval(heartbeat);
      heartbeat = undefined;
      origin = undefined;
      finger.release();
      onRelease();
      motion.x.value = withTiming(0, CENTER);
      motion.y.value = withTiming(0, CENTER);
      motion.pull.value = withTiming(0, CENTER);
    };

    const finger = trackFinger(size, {
      onDrag: (fingerX, fingerY) => {
        origin ??= { x: fingerX, y: fingerY };
        const dx = fingerX - origin.x;
        const dy = fingerY - origin.y;
        const reach = Math.max(radius, Math.hypot(dx, dy));
        x = dx / reach;
        y = -dy / reach; // screen y grows downward
        motion.x.value = x * radius;
        motion.y.value = -y * radius;
        motion.pull.value = Math.hypot(x, y);
        emit();
        heartbeat ??= setInterval(emit, HEARTBEAT_MS);
      },
      onEnd: stop,
    });

    return { stop, gesture: finger.gesture };
  }, [size, radius, motion, onVector, onRelease]);

  // Unmounting, losing the connection, or resizing ends the drag and stops the robot.
  useEffect(() => control.stop, [control]);
  useImperativeHandle(ref, () => ({ cancel: control.stop }), [control]);

  const gesture = usePanGesture(control.gesture);

  return (
    <GestureDetector gesture={gesture}>
      <View
        accessible
        accessibilityLabel="Drive joystick"
        accessibilityHint="Touch anywhere on it and drag to drive BB-8. Lift your finger to stop."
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
