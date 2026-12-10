import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, useDerivedValue, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import { BlurMask, Canvas, Circle, Group, Line, Path, RadialGradient, Rect, vec } from 'react-native-skia';
import { wrapDeg } from '../../shared';
import { useRuntime } from '../hooks/useRuntime';
import { colors } from '../theme';
import { Label } from './Type';

/** Diameter of BB-8 on the dial, as a share of the dial. */
export const BB8 = 0.3;

const TURN = { duration: 250 };

/** Everything on the dial that moves. Dials write it, Skia reads it on the UI thread; React never renders. */
export type DialMotion = Record<
  /** BB-8 from the center, in dp. */
  | 'x' | 'y'
  /** How hard it is being driven, 0 to 1. */
  | 'pull'
  /** Degrees clockwise from the top: BB-8's front, and the ring that marks its first heading. */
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
export function useFacing({ front, ring }: DialMotion) {
  const runtime = useRuntime();

  useEffect(() => {
    const turner = (value: SharedValue<number>, first: number) => {
      let target = first;
      value.value = first;
      return (degrees: number) => {
        const turn = wrapDeg(degrees - target); // the short way around
        if (turn === 0) return;
        target += turn;
        value.value = withTiming(target, TURN);
      };
    };
    const { headingDeg, frameDeg } = runtime.getSnapshot();
    const turnFront = turner(front, headingDeg - frameDeg);
    const turnRing = turner(ring, -frameDeg);
    return runtime.subscribe(() => {
      const now = runtime.getSnapshot();
      turnFront(now.headingDeg - now.frameDeg);
      turnRing(-now.frameDeg);
    });
  }, [runtime, front, ring]);
}

function polar(radius: number, degrees: number) {
  const angle = degrees * Math.PI / 180;
  return `${(radius * Math.sin(angle)).toFixed(2)} ${(-radius * Math.cos(angle)).toFixed(2)}`;
}

export function hexPath(radius: number) {
  return `M${[0, 60, 120, 180, 240, 300].map(degrees => polar(radius, degrees)).join('L')}Z`;
}

const ticks = (from: number, to: number, step: number) =>
  Array.from({ length: 360 / step }, (_, i) => `M${polar(from, i * step)}L${polar(to, i * step)}`).join('');

const arc = (radius: number, half: number) => `M${polar(radius, -half)}A${radius} ${radius} 0 0 1 ${polar(radius, half)}`;

/** Drawn around its center, in dp, with the top of the dial up. */
export function DialFace({ size, motion }: { size: number; motion: DialMotion }) {
  const rim = size / 2;
  const bb8 = size * BB8 / 2;
  const { x, y, pull, front, ring } = motion;

  const shape = useMemo(() => ({
    minor: ticks(rim - 12, rim - 7, 5),
    major: ticks(rim - 15, rim - 7, 30),
    front: arc(rim - 4, 24),
    nose: `M0 ${-rim + 10}L-8 ${-rim + 24}L8 ${-rim + 24}Z`,
    outer: hexPath(rim * 0.76),
    middle: hexPath(rim * 0.58),
    inner: hexPath(rim * 0.4),
    beak: `M0 ${-bb8 * 1.42}L${-bb8 * 0.26} ${-bb8 * 1.12}L${bb8 * 0.26} ${-bb8 * 1.12}Z`,
  }), [rim, bb8]);

  const turnRing = useDerivedValue(() => [{ rotate: ring.value * Math.PI / 180 }]);
  const turnFront = useDerivedValue(() => [{ rotate: front.value * Math.PI / 180 }]);
  const place = useDerivedValue(() => [
    { translateX: x.value }, { translateY: y.value }, { rotate: front.value * Math.PI / 180 },
  ]);
  const power = useDerivedValue(() => [{ scale: 0.4 + 0.36 * pull.value }]);
  const heat = useDerivedValue(() => Math.min(1, pull.value * 2));

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Canvas style={{ width: size, height: size }}>
        <Group transform={[{ translateX: rim }, { translateY: rim }]}>
          <Circle cx={0} cy={0} r={rim - 1}>
            <RadialGradient c={vec(0, 0)} r={rim} colors={[colors.panel, colors.well]} />
          </Circle>
          <Circle cx={0} cy={0} r={rim - 1} style="stroke" strokeWidth={1.5} color={colors.line} />

          <Group transform={turnRing}>
            <Path path={shape.minor} style="stroke" strokeWidth={1} color={colors.lineDim} />
            <Path path={shape.major} style="stroke" strokeWidth={1.5} color={colors.line} />
            <Rect x={-4} y={-rim + 6} width={8} height={8} color={colors.white} />
            <Rect x={-2.5} y={-rim + 7.5} width={5} height={5} color={colors.well} />
          </Group>

          <Group transform={turnFront}>
            <Path path={shape.outer} style="stroke" strokeWidth={1} color={colors.lineDim} />
            <Group transform={power} opacity={heat}>
              <Path path={hexPath(rim)} color={colors.coralDeep} />
              <Path path={hexPath(rim)} style="stroke" strokeWidth={3} color={colors.coral} />
            </Group>
            <Path path={shape.middle} style="stroke" strokeWidth={1.5} color={colors.line} />
            <Path path={shape.inner} style="stroke" strokeWidth={1} color={colors.lineDim} />
            <Line p1={vec(0, -rim * 0.4)} p2={vec(0, -rim + 26)} style="stroke" strokeWidth={1.5} color={colors.line} />
            <Path path={shape.front} style="stroke" strokeWidth={4} strokeCap="butt" color={colors.cream} />
            <Path path={shape.nose} color={colors.cream} />
            <Circle cx={0} cy={rim - 14} r={9} color={colors.tail} opacity={0.5}><BlurMask blur={8} style="normal" /></Circle>
            <Circle cx={0} cy={rim - 14} r={5} color={colors.tail} />
          </Group>

          <Group transform={place}>
            <Circle cx={0} cy={0} r={bb8 * 1.1} color={colors.well} />
            <Path path={shape.beak} color={colors.cream} />
            <Circle cx={0} cy={0} r={bb8} color={colors.ceramic} />
            <Circle cx={0} cy={0} r={bb8 * 0.68} style="stroke" strokeWidth={bb8 * 0.2} color={colors.orange} />
            <Circle cx={0} cy={0} r={bb8 * 0.4} style="stroke" strokeWidth={bb8 * 0.06} color={colors.line} />
            {/* The eye leads and the light trails, as on the robot. */}
            <Circle cx={0} cy={-bb8 * 0.6} r={bb8 * 0.29} color={colors.ceramic} />
            <Circle cx={0} cy={-bb8 * 0.6} r={bb8 * 0.23} color={colors.well} />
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
      <Label maxFontSizeMultiplier={1} color={colors.cream} style={styles.frontText}>Front</Label>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  front: { alignItems: 'center', paddingTop: 25 },
  frontText: { fontSize: 10, lineHeight: 14, letterSpacing: 2, paddingHorizontal: 5, backgroundColor: colors.well },
});
