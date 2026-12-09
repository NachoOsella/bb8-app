import { useEffect, useImperativeHandle, useMemo, type Ref } from 'react';
import { Animated, PanResponder, StyleSheet, View, type NativeTouchEvent } from 'react-native';
import { colors } from '../theme';

const KNOB = 76;
const HEARTBEAT_MS = 175; // doc 06: 150–200 ms keeps the controller's 500 ms dead man fed
const DEAD_ZONE = 0.1; // doc 06; drawn only, the controller applies it

export type JoystickHandle = { cancel: () => void };

type Props = {
  size: number;
  disabled: boolean;
  /** Both callbacks must be stable: changing one ends the current drag. */
  onVector: (x: number, y: number) => void;
  onRelease: () => void;
  ref?: Ref<JoystickHandle>;
};

export function Joystick({ size, disabled, onVector, onRelease, ref }: Props) {
  const radius = (size - KNOB) / 2;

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
      onStartShouldSetPanResponder: () => !disabled,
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
  }, [radius, disabled, onVector, onRelease]);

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
      accessibilityState={{ disabled }}
      style={[styles.base, { width: size, height: size, borderRadius: size / 2 }, disabled && styles.disabled]}
    >
      {/* Children ignore touches so every event targets the base. */}
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center]}>
        <View style={[styles.travel, { width: radius * 2, height: radius * 2, borderRadius: radius }]} />
        <View style={[styles.crosshair, { width: size * 0.86, height: 1 }]} />
        <View style={[styles.crosshair, { width: 1, height: size * 0.86 }]} />
        <Animated.View
          style={[
            styles.knob, !disabled && styles.knobGlow, { transform: control.thumb.getTranslateTransform() },
          ]}
        />
        <View style={[styles.deadZone, { width: deadZone, height: deadZone, borderRadius: deadZone / 2 }]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  base: { backgroundColor: colors.card, borderWidth: 2, borderColor: colors.border },
  disabled: { opacity: 0.4 },
  center: { alignItems: 'center', justifyContent: 'center' },
  travel: { position: 'absolute', borderWidth: 1, borderColor: colors.border },
  crosshair: { position: 'absolute', backgroundColor: colors.border },
  knob: { width: KNOB, height: KNOB, borderRadius: KNOB / 2, backgroundColor: colors.accent },
  knobGlow: { boxShadow: '0 0 24px rgba(249, 115, 22, 0.45)' },
  deadZone: { position: 'absolute', borderWidth: 1, borderColor: colors.text },
});
