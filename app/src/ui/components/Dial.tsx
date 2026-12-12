import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, useDerivedValue, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { BlurMask, Canvas, Circle, Group, Path, Rect } from 'react-native-skia';
import { wrapDeg } from '../../shared';
import { useRuntime } from '../hooks/useRuntime';
import { colors } from '../theme';
import { Caption } from './Type';

/** Diameter of BB-8 on the dial, as a share of the dial. */
export const BB8 = 0.3;

const TURN = { duration: 250 };

/** Everything on the dial that moves. Dials write it, Skia reads it on the UI thread; React never renders. */
export type DialMotion = Record<
  /** BB-8 from the center, in dp. */
  | 'x' | 'y'
  /** How hard it is being driven, 0 to 1. */
  | 'pull'
  /** Degrees clockwise from the top: BB-8's front, and the ring. Its square is at the top, where pushing up goes; only aiming turns it. */
  | 'front' | 'ring',
  SharedValue<number>
>;

export function useDialMotion(): DialMotion {
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const pull = useSharedValue(0);
  const front = useSharedValue(0);
  const ring = useSharedValue(0);
  return useState({ x, y, pull, front, ring })[0];
}

/** Keeps the dial turned the way BB-8 is, seen from whatever the top of the stick means right now. */
export function useFacing({ front }: DialMotion) {
  const runtime = useRuntime();

  useEffect(() => {
    const facing = () => {
      const { headingDeg, frameDeg } = runtime.getSnapshot();
      return headingDeg - frameDeg;
    };
    let target = facing();
    front.value = target;
    return runtime.subscribe(() => {
      const turn = wrapDeg(facing() - target); // the short way around
      if (turn === 0) return;
      target += turn;
      front.value = withTiming(target, TURN);
    });
  }, [runtime, front]);
}

function polar(radius: number, degrees: number) {
  const angle = degrees * Math.PI / 180;
  return `${(radius * Math.sin(angle)).toFixed(2)} ${(-radius * Math.cos(angle)).toFixed(2)}`;
}

const ticks = (from: number, to: number, step: number) =>
  Array.from({ length: 360 / step }, (_, i) => `M${polar(from, i * step)}L${polar(to, i * step)}`).join('');

const arc = (radius: number, half: number) => `M${polar(radius, -half)}A${radius} ${radius} 0 0 1 ${polar(radius, half)}`;

/**
 * Drawn around its center, in dp, with the top of the dial up. Every mark means something: the
 * twelve ticks turn with the ring while aiming, the square at the top is where pushing up goes, the
 * cream arc, nose and "Front" mark BB-8's front, the blue dot is its back light, and the coral disc
 * grows with the push.
 */
export function DialFace({ size, motion }: { size: number; motion: DialMotion }) {
  const rim = size / 2;
  const bb8 = size * BB8 / 2;
  const { x, y, pull, front, ring } = motion;

  const shape = useMemo(() => ({
    ticks: ticks(rim - 13, rim - 7, 30),
    front: arc(rim - 4, 24),
    // Below the up square, so the two never touch when the front is up.
    nose: `M0 ${-rim + 17}L-7 ${-rim + 29}L7 ${-rim + 29}Z`,
    beak: `M0 ${-bb8 * 1.42}L${-bb8 * 0.26} ${-bb8 * 1.12}L${bb8 * 0.26} ${-bb8 * 1.12}Z`,
  }), [rim, bb8]);

  const turnRing = useDerivedValue(() => [{ rotate: ring.value * Math.PI / 180 }]);
  const turnFront = useDerivedValue(() => [{ rotate: front.value * Math.PI / 180 }]);
  const place = useDerivedValue(() => [
    { translateX: x.value }, { translateY: y.value }, { rotate: front.value * Math.PI / 180 },
  ]);
  const push = useDerivedValue(() => rim * (0.4 + 0.36 * pull.value));
  const heat = useDerivedValue(() => Math.min(1, pull.value * 2));

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Canvas style={{ width: size, height: size }}>
        <Group transform={[{ translateX: rim }, { translateY: rim }]}>
          <Circle cx={0} cy={0} r={rim - 1} color={colors.sunk} />
          <Circle cx={0} cy={0} r={rim - 0.5} style="stroke" strokeWidth={1} color={colors.hairline} />

          {/* The push: a coral disc behind BB-8 that grows with the pull. */}
          <Group opacity={heat}>
            <Circle cx={0} cy={0} r={push} color={colors.coralDeep} />
            <Circle cx={0} cy={0} r={push} style="stroke" strokeWidth={2} color={colors.coral} />
          </Group>

          <Group transform={turnRing}>
            <Path path={shape.ticks} style="stroke" strokeWidth={1.5} color={colors.stroke} />
            <Rect x={-4} y={-rim + 6} width={8} height={8} color={colors.textPrimary} />
            <Rect x={-2.5} y={-rim + 7.5} width={5} height={5} color={colors.sunk} />
          </Group>

          <Group transform={turnFront}>
            <Path path={shape.front} style="stroke" strokeWidth={3} strokeCap="butt" color={colors.cream} />
            <Path path={shape.nose} color={colors.cream} />
            <Circle cx={0} cy={rim - 14} r={9} color={colors.tail} opacity={0.5}><BlurMask blur={8} style="normal" /></Circle>
            <Circle cx={0} cy={rim - 14} r={5} color={colors.tail} />
          </Group>

          <Group transform={place}>
            <Circle cx={0} cy={0} r={bb8 * 1.1} color={colors.sunk} />
            <Path path={shape.beak} color={colors.cream} />
            <Circle cx={0} cy={0} r={bb8} color={colors.ceramic} />
            <Circle cx={0} cy={0} r={bb8 * 0.68} style="stroke" strokeWidth={bb8 * 0.2} color={colors.orange} />
            <Circle cx={0} cy={0} r={bb8 * 0.4} style="stroke" strokeWidth={bb8 * 0.06} color={colors.stroke} />
            {/* The eye leads and the light trails, as on the robot. */}
            <Circle cx={0} cy={-bb8 * 0.6} r={bb8 * 0.29} color={colors.ceramic} />
            <Circle cx={0} cy={-bb8 * 0.6} r={bb8 * 0.23} color={colors.sunk} />
            <Circle cx={bb8 * 0.07} cy={-bb8 * 0.67} r={bb8 * 0.06} color={colors.white} />
            <Circle cx={0} cy={bb8 * 0.84} r={bb8 * 0.26} color={colors.tail} opacity={0.6}><BlurMask blur={6} style="normal" /></Circle>
            <Circle cx={0} cy={bb8 * 0.84} r={bb8 * 0.12} color={colors.tail} />
          </Group>
        </Group>
      </Canvas>
      <FrontLabel front={front} pull={pull} />
    </View>
  );
}

/** Out of BB-8's way while it is dragged; its eye says the same then. */
function FrontLabel({ front, pull }: Pick<DialMotion, 'front' | 'pull'>) {
  const turn = useAnimatedStyle(() => ({
    opacity: Math.max(0, 1 - 3 * pull.value), transform: [{ rotate: `${front.value}deg` }],
  }));
  return (
    <Animated.View style={[StyleSheet.absoluteFill, styles.front, turn]}>
      <Caption maxFontSizeMultiplier={1} color={colors.cream}>Front</Caption>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  front: { alignItems: 'center', paddingTop: 31 },
});
