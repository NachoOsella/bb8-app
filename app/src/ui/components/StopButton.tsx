import { useCallback, useMemo } from 'react';
import { StyleSheet, Text, Vibration, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { Canvas, Path } from 'react-native-skia';
import { prefersReducedMotion } from '../hooks/reducedMotion';
import { colors, maxFontSize, motion, type } from '../theme';
import { Contact } from './Contact';

type Props = {
  /** 96 dp, 88 on a short window. Never smaller, never disabled. */
  size: number;
  /** Must be stable. Called the moment a finger lands, and on TalkBack's activate. */
  onStop: () => void;
};

/**
 * STOP: the one red-filled thing and the only octagon in the app. It fires on touch-down through
 * Contact, so it works while another finger drives, and buzzes briefly so the driver feels it
 * without looking. TalkBack's double tap arrives as "activate".
 */
export function StopButton({ size, onStop }: Props) {
  const scale = useSharedValue(1);
  const pressed = useSharedValue(0);
  const path = useMemo(() => octagon(size), [size]);

  const land = useCallback(() => {
    Vibration.vibrate(motion.stopVibrate);
    onStop();
    const duration = prefersReducedMotion() ? 0 : motion.press;
    scale.value = withTiming(motion.stopPressScale, { duration });
    pressed.value = 1;
  }, [onStop, scale, pressed]);

  const lift = useCallback(() => {
    scale.value = withTiming(1, { duration: prefersReducedMotion() ? 0 : motion.press });
    pressed.value = 0;
  }, [scale, pressed]);

  const face = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));

  return (
    <Contact onContact={land} onLift={lift}>
      <View
        accessible
        accessibilityRole="button"
        accessibilityLabel="Stop BB-8"
        accessibilityActions={[{ name: 'activate' }]}
        onAccessibilityAction={() => {
          Vibration.vibrate(motion.stopVibrate);
          onStop();
        }}
        style={{ width: size, height: size }}
      >
        <Animated.View pointerEvents="none" style={[styles.face, face]}>
          <Canvas style={StyleSheet.absoluteFill}>
            <Path path={path} color={colors.stop} />
            <Path path={path} color={colors.stopPressed} opacity={pressed} />
          </Canvas>
          <Text maxFontSizeMultiplier={maxFontSize.stop} style={styles.label}>STOP</Text>
        </Animated.View>
      </View>
    </Contact>
  );
}

/** A regular octagon with a flat top, filling a `size` square. */
function octagon(size: number) {
  const side = size / (1 + Math.SQRT2);
  const a = (size - side) / 2;
  const b = a + side;
  const points: [number, number][] = [[a, 0], [b, 0], [size, a], [size, b], [b, size], [a, size], [0, b], [0, a]];
  return `M${points.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join('L')}Z`;
}

const styles = StyleSheet.create({
  face: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  label: { ...type.stop, color: '#FFFFFF' },
});
