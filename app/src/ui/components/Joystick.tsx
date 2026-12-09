import { useEffect, useImperativeHandle, useMemo, type Ref } from 'react';
import { Animated, PanResponder, StyleSheet, View, type NativeTouchEvent } from 'react-native';
import { colors } from '../theme';
import { Melt } from './Melt';

const CAP = 0.39; // of the well's diameter
const HEARTBEAT_MS = 175; // doc 06: 150–200 ms keeps the controller's 500 ms dead man fed
const DEAD_ZONE = 0.1; // doc 06; drawn only, the controller applies it

export type JoystickHandle = { cancel: () => void };

type Props = {
  size: number;
  /** Both callbacks must be stable: changing one ends the current drag. */
  onVector: (x: number, y: number) => void;
  onRelease: () => void;
  ref?: Ref<JoystickHandle>;
};

export function Joystick({ size, onVector, onRelease, ref }: Props) {
  const cap = Math.round(size * CAP);
  const radius = (size - cap) / 2 - 2;

  const control = useMemo(() => {
    const thumb = new Animated.ValueXY();
    let start: NativeTouchEvent | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let x = 0;
    let y = 0;

    const emit = () => onVector(x, y);

    const stop = () => {
      clearInterval(heartbeat);
      start = undefined;
      onRelease();
      Animated.spring(thumb, { toValue: { x: 0, y: 0 }, bounciness: 0, speed: 24, useNativeDriver: true }).start();
    };

    const responder = PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => false,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: ({ nativeEvent }) => {
        start = nativeEvent.changedTouches[0] ?? nativeEvent;
        x = y = 0;
        thumb.setValue({ x: 0, y: 0 });
        emit();
        clearInterval(heartbeat);
        heartbeat = setInterval(emit, HEARTBEAT_MS);
      },
      // Follow only the finger that began the drag: gestureState averages every finger on the screen.
      onPanResponderMove: ({ nativeEvent }) => {
        const origin = start;
        const touch = origin && nativeEvent.touches.find(({ identifier }) => identifier === origin.identifier);
        if (!origin || !touch) return;
        x = (touch.pageX - origin.pageX) / radius;
        y = (origin.pageY - touch.pageY) / radius; // screen y grows downward
        const length = Math.hypot(x, y);
        if (length > 1) {
          x /= length;
          y /= length;
        }
        thumb.setValue({ x: x * radius, y: -y * radius });
        emit();
      },
      onPanResponderEnd: ({ nativeEvent }) => {
        if (nativeEvent.changedTouches.some(({ identifier }) => identifier === start?.identifier)) stop();
      },
      onPanResponderRelease: () => { if (start) stop(); },
      onPanResponderTerminate: stop,
    });

    return { thumb, stop, panHandlers: responder.panHandlers };
  }, [radius, onVector, onRelease]);

  // Unmounting, losing the connection, or resizing ends the drag and stops the robot.
  useEffect(() => control.stop, [control]);
  useImperativeHandle(ref, () => ({ cancel: control.stop }), [control]);

  const deadZone = 2 * radius * DEAD_ZONE;

  return (
    <View
      {...control.panHandlers}
      accessible
      accessibilityLabel="Drive joystick"
      accessibilityHint="Drag to drive BB-8. Lift your finger to stop."
      style={[styles.well, { width: size, height: size, borderRadius: size / 2 }]}
    >
      {/* Children ignore touches so every event targets the well. */}
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center]}>
        <View style={[styles.travel, { width: radius * 2, height: radius * 2, borderRadius: radius }]} />
        <View style={[styles.deadZone, { width: deadZone, height: deadZone, borderRadius: deadZone / 2 }]} />
        <Animated.View
          style={[
            styles.cap,
            { width: cap, height: cap, borderRadius: cap / 2, transform: control.thumb.getTranslateTransform() },
          ]}
        >
          <View style={[styles.ring, { width: cap * 0.7, height: cap * 0.7, borderRadius: cap * 0.35 }]} />
        </Animated.View>
      </View>
      <Melt size={size} color={colors.orange} endScale={CAP * 0.7} />
    </View>
  );
}

const styles = StyleSheet.create({
  well: { backgroundColor: colors.ink },
  center: { alignItems: 'center', justifyContent: 'center' },
  travel: { position: 'absolute', borderWidth: 1, borderColor: colors.inkLine },
  deadZone: { position: 'absolute', borderWidth: 1, borderColor: colors.faint },
  cap: {
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.bone, boxShadow: '0 8px 16px rgba(0, 0, 0, 0.5)',
  },
  ring: { borderWidth: 6, borderColor: colors.orange },
});
