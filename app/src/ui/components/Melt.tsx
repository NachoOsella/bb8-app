import { useEffect, useState } from 'react';
import { Animated, Easing, StyleSheet } from 'react-native';
import { prefersReducedMotion } from '../hooks/reducedMotion';

type Props = { size: number; color: string; endScale?: number };

/**
 * The disc that sat here on the previous screen, melting into the control that replaced it.
 * Decoration only: it never takes touches, so STOP and the joystick work from the first frame.
 */
export function Melt({ size, color, endScale = 1 }: Props) {
  const [amount] = useState(() => new Animated.Value(prefersReducedMotion() ? 0 : 1));

  useEffect(() => {
    const animation = Animated.timing(amount, {
      toValue: 0, duration: 320, easing: Easing.out(Easing.cubic), useNativeDriver: true,
    });
    animation.start();
    return () => animation.stop();
  }, [amount]);

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        {
          borderRadius: size / 2,
          backgroundColor: color,
          opacity: amount,
          transform: [{ scale: amount.interpolate({ inputRange: [0, 1], outputRange: [endScale, 1] }) }],
        },
      ]}
    />
  );
}
